//! Armil macOS 原生应用内自更新器（参考 Magpie `internal/update` 工程实践）。
//!
//! 核心防坑不变量：
//! 1. 零固定总时长超时：使用 `curl --speed-limit 1 --speed-time 60` 无数据停滞定时器 + 自动注入 `scutil --proxy` 系统代理 + 断点续传（`--continue-at -`）；
//! 2. 防篡改双重门禁：校验 `SHA-256`（及可选 `SHA256SUMS` Ed25519 签名）+ `codesign --verify --deep --strict` + `sameSigner`（`TeamIdentifier` 一致）+ 内嵌 Core 文件完整性；
//! 3. 防 Spotlight / LaunchServices 幽灵重复应用：解压后立即将 `Armil.app` 重命名为无 `.app` 后缀的 `payload`，并调用 `lsregister -u` 注销临时路径；
//! 4. APFS 单步原子换包（`renamex_np(..., RENAME_SWAP)`）：目标路径零毫秒空窗；跨卷或不支持时回落两步重命名并带失败回滚；
//! 5. 绝不当场删除运行中旧包：macOS 13+ 删除运行中进程对应的磁盘程序会导致内核阻止其派生子进程；旧包移入 `.armil-update-retired/<pid>/bundle`，待下次启动确认旧 PID 已退出后再清理；
//! 6. 只读卷（直接从挂载的 `.dmg` 运行）与 `AppTranslocation` 显式拦截提示；非写权限目录（如 root 属主 `/Applications`）按需调用系统原生管理员授权；
//! 7. 退避重启守护：退出前优雅关闭内嵌 `CoreSupervisor` 释放单核心锁，独立守护脚本等待旧 PID 退出后按 `0.5s..4s` 退避重试 `open`，锁屏拒绝时直拉可执行文件兜底并记录 `~/.agent-os/relaunch.log`。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::ffi::CString;
use std::fs::{self, File};
use std::io::Read;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const DEFAULT_GITHUB_REPO: &str = "ll7224/Armil";
const DEFAULT_FEED_URL: &str = "https://github.com/ll7224/Armil/releases/latest/download/latest.json";
const DEFAULT_API_LATEST_URL: &str = "https://api.github.com/repos/ll7224/Armil/releases/latest";
const STALL_TIMEOUT_SECS: &str = "60";
const CONNECT_TIMEOUT_SECS: &str = "15";
const STAGED_PAYLOAD_NAME: &str = "payload";
const LSREGISTER_PATH: &str = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
/// 可选内置 Ed25519 发布公钥（SPKI DER Base64，由 `tsx scripts/ops/release.ts keygen` 生成）；为空时走 SHA-256 + sameSigner 校验
const EMBEDDED_SIGNING_PUBKEY_SPKI_B64: &str = "";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AppUpdatePhase {
    Idle,
    Checking,
    UpToDate,
    Available,
    Downloading,
    Verifying,
    ReadyToInstall,
    Installing,
    Error,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateStatus {
    pub current_version: String,
    pub phase: AppUpdatePhase,
    pub latest_version: Option<String>,
    pub release_url: Option<String>,
    pub notes: Option<String>,
    pub pub_date: Option<String>,
    pub can_update_in_app: bool,
    pub blocked_reason: Option<String>,
    pub asset_name: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub checked_at_ms: Option<u64>,
    pub staged_version: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug)]
struct ResolvedReleaseAsset {
    name: String,
    url: String,
    size: Option<u64>,
    sha256: Option<String>,
}

#[derive(Clone, Debug)]
struct ResolvedRelease {
    version: String,
    release_url: String,
    notes: String,
    pub_date: Option<String>,
    assets: HashMap<String, ResolvedReleaseAsset>,
    signed_sums: Option<String>,
    signed_sig: Option<String>,
}

struct UpdaterInner {
    status: AppUpdateStatus,
    latest_release: Option<ResolvedRelease>,
    staged_payload_path: Option<PathBuf>,
    staged_for_bundle: Option<PathBuf>,
    cancel_flag: Option<Arc<AtomicBool>>,
    active_download_pid: Option<u32>,
    cleaned_retired_once: bool,
}

#[derive(Clone)]
pub struct AppUpdater {
    inner: Arc<Mutex<UpdaterInner>>,
    current_version: String,
    bundle_override: Option<PathBuf>,
}

impl AppUpdater {
    pub fn new() -> Self {
        Self::with_options(env!("CARGO_PKG_VERSION").to_string(), None)
    }

    pub fn with_options(current_version: String, bundle_override: Option<PathBuf>) -> Self {
        let initial = AppUpdateStatus {
            current_version: current_version.clone(),
            phase: AppUpdatePhase::Idle,
            latest_version: None,
            release_url: None,
            notes: None,
            pub_date: None,
            can_update_in_app: false,
            blocked_reason: None,
            asset_name: None,
            downloaded_bytes: 0,
            total_bytes: None,
            checked_at_ms: None,
            staged_version: None,
            error: None,
        };
        Self {
            inner: Arc::new(Mutex::new(UpdaterInner {
                status: initial,
                latest_release: None,
                staged_payload_path: None,
                staged_for_bundle: None,
                cancel_flag: None,
                active_download_pid: None,
                cleaned_retired_once: false,
            })),
            current_version,
            bundle_override,
        }
    }

    fn resolve_bundle_path(&self) -> Option<PathBuf> {
        if let Some(ref b) = self.bundle_override {
            return Some(b.clone());
        }
        current_app_bundle_path()
    }

    pub fn status(&self) -> AppUpdateStatus {
        let maybe_cleanup_bundle = {
            let mut guard = self.inner.lock().unwrap();
            if !guard.cleaned_retired_once {
                guard.cleaned_retired_once = true;
                self.resolve_bundle_path()
            } else {
                None
            }
        };
        if let Some(bundle) = maybe_cleanup_bundle {
            thread::spawn(move || {
                cleanup_dead_retired_bundles(&bundle);
            });
        }
        self.inner.lock().unwrap().status.clone()
    }

    pub fn check_for_update(&self, force: bool) -> Result<AppUpdateStatus, String> {
        {
            let mut guard = self.inner.lock().unwrap();
            if matches!(
                guard.status.phase,
                AppUpdatePhase::Downloading | AppUpdatePhase::Verifying | AppUpdatePhase::Installing
            ) {
                return Ok(guard.status.clone());
            }
            if !force {
                if let Some(checked_at) = guard.status.checked_at_ms {
                    let age = now_ms().saturating_sub(checked_at);
                    if age < 60_000 && !matches!(guard.status.phase, AppUpdatePhase::Idle | AppUpdatePhase::Error) {
                        return Ok(guard.status.clone());
                    }
                }
            }
            guard.status.phase = AppUpdatePhase::Checking;
            guard.status.error = None;
        }

        let fetched = fetch_latest_release();
        let mut guard = self.inner.lock().unwrap();
        let now = now_ms();
        guard.status.checked_at_ms = Some(now);

        let release = match fetched {
            Ok(rel) => rel,
            Err(err) => {
                guard.status.phase = AppUpdatePhase::Error;
                guard.status.error = Some(err.clone());
                return Err(err);
            }
        };

        if let Err(sig_err) = verify_release_manifest_signature(&release) {
            guard.status.phase = AppUpdatePhase::Error;
            guard.status.error = Some(sig_err.clone());
            return Err(sig_err);
        }

        let is_newer = compare_semver(&self.current_version, &release.version)
            .map(|ord| ord < 0)
            .unwrap_or(false);

        let wanted_asset = expected_app_asset_name();
        let matched_asset = release.assets.get(&wanted_asset).cloned();
        let bundle_opt = self.resolve_bundle_path();
        let (eligible_bundle, bundle_block_reason) = inspect_bundle_updatability(bundle_opt.as_deref());

        let (can_update_in_app, blocked_reason) = if !eligible_bundle {
            (false, bundle_block_reason)
        } else if let Some(ref asset) = matched_asset {
            if asset.sha256.as_deref().map(|s| s.len() == 64).unwrap_or(false) {
                (true, None)
            } else {
                (
                    false,
                    Some("最新发布缺少安装包 SHA-256 校验摘要，请前往发布页手动下载".to_string()),
                )
            }
        } else {
            (
                false,
                Some("该版本未附带应用内热更归档，请前往 GitHub Release 下载 DMG 更新".to_string()),
            )
        };

        guard.status.latest_version = Some(release.version.clone());
        guard.status.release_url = Some(release.release_url.clone());
        guard.status.notes = if release.notes.trim().is_empty() {
            None
        } else {
            Some(release.notes.clone())
        };
        guard.status.pub_date = release.pub_date.clone();
        guard.status.can_update_in_app = can_update_in_app;
        guard.status.blocked_reason = blocked_reason;
        guard.status.asset_name = matched_asset.as_ref().map(|a| a.name.clone());
        guard.status.total_bytes = matched_asset.as_ref().and_then(|a| a.size);
        guard.status.error = None;

        if !is_newer {
            guard.status.phase = AppUpdatePhase::UpToDate;
            guard.status.downloaded_bytes = 0;
        } else if guard.staged_version_matches(&release.version) {
            guard.status.phase = AppUpdatePhase::ReadyToInstall;
        } else {
            guard.status.phase = AppUpdatePhase::Available;
            guard.status.downloaded_bytes = 0;
        }

        guard.latest_release = Some(release);
        Ok(guard.status.clone())
    }

    pub fn start_download_and_stage(&self) -> Result<AppUpdateStatus, String> {
        let (mut maybe_release, asset, bundle, cancel_flag) = {
            let guard = self.inner.lock().unwrap();
            if matches!(
                guard.status.phase,
                AppUpdatePhase::Downloading | AppUpdatePhase::Verifying | AppUpdatePhase::Installing
            ) {
                return Ok(guard.status.clone());
            }
            (
                guard.latest_release.clone(),
                guard.status.asset_name.clone(),
                self.resolve_bundle_path(),
                Arc::new(AtomicBool::new(false)),
            )
        };

        let release = match maybe_release.take() {
            Some(r) => r,
            None => {
                self.check_for_update(true)?;
                let guard = self.inner.lock().unwrap();
                guard
                    .latest_release
                    .clone()
                    .ok_or_else(|| "未能获取最新版本信息".to_string())?
            }
        };

        let is_newer = compare_semver(&self.current_version, &release.version)
            .map(|o| o < 0)
            .unwrap_or(false);
        if !is_newer {
            return Err(format!("当前已是最新版本（v{}）", self.current_version));
        }

        let bundle = bundle.ok_or_else(|| {
            "DEV_NOT_BUNDLED: 当前为开发态运行（非 .app 包），不支持原地替换应用包".to_string()
        })?;
        let (ok_bundle, block_msg) = inspect_bundle_updatability(Some(&bundle));
        if !ok_bundle {
            return Err(block_msg.unwrap_or_else(|| "当前应用所在位置不支持原地更新".to_string()));
        }

        let wanted_name = asset.unwrap_or_else(expected_app_asset_name);
        let target_asset = release
            .assets
            .get(&wanted_name)
            .cloned()
            .ok_or_else(|| format!("发布 v{} 中未找到自更新包 {}", release.version, wanted_name))?;
        let expected_sha = target_asset
            .sha256
            .clone()
            .filter(|s| s.len() == 64)
            .ok_or_else(|| "更新包缺少有效的 SHA-256 校验值，已拒绝下载".to_string())?;

        {
            let mut guard = self.inner.lock().unwrap();
            if guard.staged_version_matches(&release.version) {
                guard.status.phase = AppUpdatePhase::ReadyToInstall;
                return Ok(guard.status.clone());
            }
            guard.cancel_flag = Some(cancel_flag.clone());
            guard.active_download_pid = None;
            guard.status.phase = AppUpdatePhase::Downloading;
            guard.status.downloaded_bytes = 0;
            guard.status.total_bytes = target_asset.size;
            guard.status.error = None;
        }

        let inner_ref = self.inner.clone();
        thread::spawn(move || {
            let outcome = download_verify_and_stage_worker(
                &inner_ref,
                &release,
                &target_asset,
                &expected_sha,
                &bundle,
                &cancel_flag,
            );
            let mut guard = inner_ref.lock().unwrap();
            guard.cancel_flag = None;
            guard.active_download_pid = None;
            match outcome {
                Ok(payload_path) => {
                    if let Some(total) = guard.status.total_bytes {
                        guard.status.downloaded_bytes = total;
                    }
                    guard.staged_payload_path = Some(payload_path);
                    guard.staged_for_bundle = Some(bundle);
                    guard.status.staged_version = Some(release.version.clone());
                    guard.status.phase = AppUpdatePhase::ReadyToInstall;
                    guard.status.error = None;
                }
                Err(err) => {
                    if cancel_flag.load(Ordering::SeqCst) {
                        guard.status.phase = AppUpdatePhase::Available;
                        guard.status.error = None;
                    } else {
                        guard.status.phase = AppUpdatePhase::Error;
                        guard.status.error = Some(err);
                    }
                }
            }
        });

        Ok(self.inner.lock().unwrap().status.clone())
    }

    pub fn cancel_download(&self) -> AppUpdateStatus {
        let pid_to_kill = {
            let mut guard = self.inner.lock().unwrap();
            if let Some(ref flag) = guard.cancel_flag {
                flag.store(true, Ordering::SeqCst);
            }
            let pid = guard.active_download_pid.take();
            if matches!(guard.status.phase, AppUpdatePhase::Downloading | AppUpdatePhase::Verifying) {
                guard.status.phase = AppUpdatePhase::Available;
                guard.status.error = None;
            }
            pid
        };
        if let Some(pid) = pid_to_kill {
            unsafe {
                let _ = libc::kill(pid as i32, libc::SIGTERM);
            }
        }
        self.inner.lock().unwrap().status.clone()
    }

    pub fn apply_staged_and_prepare_relaunch(&self) -> Result<PathBuf, String> {
        let (payload, bundle, target_ver) = {
            let mut guard = self.inner.lock().unwrap();
            let ver = guard
                .status
                .staged_version
                .clone()
                .ok_or_else(|| "尚未准备好待安装的更新包，请先下载更新".to_string())?;
            let p = guard
                .staged_payload_path
                .clone()
                .filter(|path| path.is_dir())
                .ok_or_else(|| "暂存的更新包不存在或已被清理，请重新点击更新".to_string())?;
            let b = guard
                .staged_for_bundle
                .clone()
                .or_else(|| self.resolve_bundle_path())
                .ok_or_else(|| "无法定位当前运行中的 Armil.app 路径".to_string())?;
            guard.status.phase = AppUpdatePhase::Installing;
            guard.status.error = None;
            (p, b, ver)
        };

        if let Err(err) = install_staged_bundle(&payload, &bundle) {
            let mut guard = self.inner.lock().unwrap();
            guard.status.phase = AppUpdatePhase::Error;
            guard.status.error = Some(err.clone());
            return Err(err);
        }

        let _ = clear_quarantine_best_effort(&bundle);

        let mut guard = self.inner.lock().unwrap();
        guard.staged_payload_path = None;
        let _ = target_ver;
        Ok(bundle)
    }
}

impl UpdaterInner {
    fn staged_version_matches(&self, version: &str) -> bool {
        self.status.staged_version.as_deref() == Some(version)
            && self
                .staged_payload_path
                .as_ref()
                .map(|p| p.is_dir())
                .unwrap_or(false)
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 识别当前运行程序所属的 `.app` 包根目录（如 `/Applications/Armil.app`）
pub fn current_app_bundle_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let resolved = fs::canonicalize(&exe).unwrap_or(exe);
    bundle_root_from_executable(&resolved)
}

pub fn bundle_root_from_executable(exe: &Path) -> Option<PathBuf> {
    let macos_dir = exe.parent()?;
    if macos_dir.file_name().and_then(|s| s.to_str()) != Some("MacOS") {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name().and_then(|s| s.to_str()) != Some("Contents") {
        return None;
    }
    let app_dir = contents_dir.parent()?;
    let ext = app_dir.extension().and_then(|s| s.to_str())?;
    if !ext.eq_ignore_ascii_case("app") {
        return None;
    }
    Some(app_dir.to_path_buf())
}

/// 检测目标路径是否位于只读文件系统（如挂载中的 `.dmg` 卷）
#[cfg(target_os = "macos")]
pub fn is_read_only_volume(path: &Path) -> bool {
    let Ok(c_path) = CString::new(path.to_string_lossy().as_bytes()) else {
        return false;
    };
    unsafe {
        let mut st: libc::statfs = std::mem::zeroed();
        if libc::statfs(c_path.as_ptr(), &mut st) == 0 {
            return (st.f_flags & (libc::MNT_RDONLY as u32)) != 0;
        }
    }
    false
}

#[cfg(not(target_os = "macos"))]
pub fn is_read_only_volume(_path: &Path) -> bool {
    false
}

fn inspect_bundle_updatability(bundle: Option<&Path>) -> (bool, Option<String>) {
    let Some(app) = bundle else {
        return (
            false,
            Some("当前为开发态运行（非打包 .app），请通过开发构建更新".to_string()),
        );
    };
    let s = app.to_string_lossy();
    if s.contains("/AppTranslocation/") {
        return (
            false,
            Some("当前处于 macOS 临时隔离运行路径（AppTranslocation），请先将 Armil 移入「应用程序」文件夹后重新打开再更新".to_string()),
        );
    }
    if !app.is_dir() {
        return (false, Some(format!("找不到当前应用目录：{}", app.display())));
    }
    if is_read_only_volume(app) {
        return (
            false,
            Some("当前正从只读磁盘映像（DMG）运行，请先将 Armil 拖入「应用程序」文件夹后再更新".to_string()),
        );
    }
    (true, None)
}

/// Apple Silicon 或 Rosetta 转译下统一升级到原生 `arm64` 包（同 Magpie `arch()`）
fn target_darwin_arch() -> &'static str {
    if cfg!(target_arch = "aarch64") || is_running_under_rosetta() {
        "arm64"
    } else {
        "x86_64"
    }
}

#[cfg(target_os = "macos")]
fn is_running_under_rosetta() -> bool {
    let Ok(name) = CString::new("sysctl.proc_translated") else {
        return false;
    };
    let mut ret: libc::c_int = 0;
    let mut size = std::mem::size_of::<libc::c_int>();
    let rc = unsafe {
        libc::sysctlbyname(
            name.as_ptr(),
            &mut ret as *mut _ as *mut libc::c_void,
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    rc == 0 && ret == 1
}

#[cfg(not(target_os = "macos"))]
fn is_running_under_rosetta() -> bool {
    false
}

pub fn expected_app_asset_name() -> String {
    format!("Armil-darwin-{}.zip", target_darwin_arch())
}

fn is_dir_writable(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let probe = dir.join(format!(".armil-write-probe-{}-{}", std::process::id(), now_ms()));
    match File::create(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn choose_stage_dir(bundle: &Path) -> Result<PathBuf, String> {
    if let Some(parent) = bundle.parent() {
        if is_dir_writable(parent) {
            return Ok(parent.join(".armil-update"));
        }
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "无法读取 HOME 目录以创建更新缓存".to_string())?;
    Ok(home
        .join("Library")
        .join("Caches")
        .join("local.agent-os.desktop")
        .join("update"))
}

fn retired_root_beside(bundle: &Path) -> PathBuf {
    let parent = bundle.parent().unwrap_or_else(|| Path::new("/tmp"));
    parent.join(".armil-update-retired")
}

fn is_pid_alive(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    let rc = unsafe { libc::kill(pid, 0) };
    if rc == 0 {
        return true;
    }
    let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
    err == libc::EPERM
}

/// 清理已退出的旧版本退休日录（绝不清理仍存活的进程目录）
pub fn cleanup_dead_retired_bundles(bundle: &Path) {
    let root = retired_root_beside(bundle);
    let Ok(entries) = fs::read_dir(&root) else {
        return;
    };
    let my_pid = std::process::id() as i32;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if let Ok(pid) = name.parse::<i32>() {
            if pid != my_pid && !is_pid_alive(pid) {
                let _ = fs::remove_dir_all(&path);
            }
        }
    }
    if fs::read_dir(&root).map(|mut it| it.next().is_none()).unwrap_or(false) {
        let _ = fs::remove_dir(&root);
    }
}

/// 读取 macOS `scutil --proxy` 系统代理并构造 curl 子进程环境（若父环境已显式配置代理则原样尊重）
fn build_curl_env_with_system_proxy() -> Vec<(String, String)> {
    let explicit_keys = [
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
    ];
    if explicit_keys.iter().any(|k| std::env::var_os(k).is_some()) {
        return Vec::new();
    }
    let Ok(out) = Command::new("/usr/sbin/scutil").arg("--proxy").output() else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    parse_scutil_proxy_to_env(&String::from_utf8_lossy(&out.stdout))
}

fn parse_scutil_proxy_to_env(raw: &str) -> Vec<(String, String)> {
    let mut map: HashMap<String, String> = HashMap::new();
    let mut in_exceptions = false;
    let mut exceptions = vec![
        "localhost".to_string(),
        "127.0.0.1".to_string(),
        "::1".to_string(),
        ".local".to_string(),
    ];
    for line in raw.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        if t.starts_with("ExceptionsList") && t.contains('{') {
            in_exceptions = true;
            continue;
        }
        if in_exceptions {
            if t == "}" {
                in_exceptions = false;
                continue;
            }
            if let Some((_, val)) = t.split_once(':') {
                let clean = val.trim().trim_start_matches('*');
                if !clean.is_empty() && clean != "<local>" && !exceptions.iter().any(|e| e == clean) {
                    exceptions.push(clean.to_string());
                }
            }
            continue;
        }
        if let Some((k, v)) = t.split_once(':') {
            map.insert(k.trim().to_string(), v.trim().to_string());
        }
    }

    let mut http_proxy = None;
    if map.get("HTTPEnable").map(|s| s.as_str()) == Some("1") {
        if let (Some(h), Some(p)) = (map.get("HTTPProxy"), map.get("HTTPPort")) {
            if !h.is_empty() && !p.is_empty() {
                http_proxy = Some(format!("http://{h}:{p}"));
            }
        }
    }
    let mut https_proxy = None;
    if map.get("HTTPSEnable").map(|s| s.as_str()) == Some("1") {
        if let (Some(h), Some(p)) = (map.get("HTTPSProxy"), map.get("HTTPSPort")) {
            if !h.is_empty() && !p.is_empty() {
                https_proxy = Some(format!("http://{h}:{p}"));
            }
        }
    }
    let mut all_proxy = None;
    if map.get("SOCKSEnable").map(|s| s.as_str()) == Some("1") {
        if let (Some(h), Some(p)) = (map.get("SOCKSProxy"), map.get("SOCKSPort")) {
            if !h.is_empty() && !p.is_empty() {
                all_proxy = Some(format!("socks5://{h}:{p}"));
            }
        }
    }
    if https_proxy.is_none() {
        https_proxy = http_proxy.clone();
    }
    if http_proxy.is_none() {
        http_proxy = https_proxy.clone();
    }

    let mut envs = Vec::new();
    if let Some(hp) = http_proxy {
        envs.push(("HTTP_PROXY".to_string(), hp.clone()));
        envs.push(("http_proxy".to_string(), hp));
    }
    if let Some(sp) = https_proxy {
        envs.push(("HTTPS_PROXY".to_string(), sp.clone()));
        envs.push(("https_proxy".to_string(), sp));
    }
    if let Some(ap) = all_proxy {
        envs.push(("ALL_PROXY".to_string(), ap.clone()));
        envs.push(("all_proxy".to_string(), ap));
    }
    if !envs.is_empty() {
        let no_proxy = exceptions.join(",");
        envs.push(("NO_PROXY".to_string(), no_proxy.clone()));
        envs.push(("no_proxy".to_string(), no_proxy));
    }
    envs
}

fn curl_fetch_text(url: &str, max_time_secs: u32) -> Result<String, String> {
    let mut cmd = Command::new("/usr/bin/curl");
    cmd.args([
        "--disable",
        "--fail",
        "--location",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--silent",
        "--show-error",
        "--connect-timeout",
        CONNECT_TIMEOUT_SECS,
        "--max-time",
        &max_time_secs.to_string(),
        "--header",
        "Accept: application/json",
        "--user-agent",
        &format!("Armil/{}", env!("CARGO_PKG_VERSION")),
        url,
    ]);
    for (k, v) in build_curl_env_with_system_proxy() {
        cmd.env(k, v);
    }
    let out = cmd
        .output()
        .map_err(|e| format!("调用 curl 请求更新源失败：{e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("请求更新源失败（{}）", out.status)
        } else {
            format!("请求更新源失败：{stderr}")
        });
    }
    String::from_utf8(out.stdout).map_err(|e| format!("更新源响应不是有效 UTF-8：{e}"))
}

fn fetch_latest_release() -> Result<ResolvedRelease, String> {
    match curl_fetch_text(DEFAULT_FEED_URL, 20) {
        Ok(body) => parse_latest_manifest_json(&body),
        Err(primary_err) => {
            // 兼容尚未附带 latest.json 的历史 GitHub Release（如 v1.0.0）
            match curl_fetch_text(DEFAULT_API_LATEST_URL, 20) {
                Ok(api_body) => parse_github_release_api_json(&api_body),
                Err(_) => Err(primary_err),
            }
        }
    }
}

fn parse_sums_text(sums: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in sums.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() >= 2 {
            let hash = parts[0].trim().to_ascii_lowercase();
            let name = parts[1].trim().trim_start_matches('*').to_string();
            if hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit()) && !name.is_empty() {
                map.insert(name, hash);
            }
        }
    }
    map
}

fn parse_latest_manifest_json(raw: &str) -> Result<ResolvedRelease, String> {
    let val: Value = serde_json::from_str(raw).map_err(|e| format!("解析 latest.json 失败：{e}"))?;
    let version = val
        .get("version")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().trim_start_matches('v').to_string())
        .filter(|s| parse_semver(s).is_some())
        .ok_or_else(|| "latest.json 缺少合法的 version 字段".to_string())?;
    let release_url = val
        .get("url")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/tag/v{version}"));
    let notes = val
        .get("notes")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let pub_date = val
        .get("pubDate")
        .or_else(|| val.get("pub_date"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let signed_sums = val
        .get("signed")
        .and_then(|s| s.get("sums"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let signed_sig = val
        .get("signed")
        .and_then(|s| s.get("sig"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let sums_lookup = signed_sums.as_deref().map(parse_sums_text).unwrap_or_default();

    let mut assets = HashMap::new();
    if let Some(obj) = val.get("assets").and_then(|v| v.as_object()) {
        for (name, item) in obj {
            let Some(url) = item.get("url").and_then(|v| v.as_str()).map(|s| s.trim().to_string()) else {
                continue;
            };
            if url.is_empty() {
                continue;
            }
            let size = item.get("size").and_then(|v| v.as_u64());
            let item_sha = item
                .get("sha256")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit()));
            let signed_sha = sums_lookup.get(name).cloned();
            if let (Some(ref a), Some(ref b)) = (&item_sha, &signed_sha) {
                if a != b {
                    return Err(format!("latest.json 中资产 {name} 的 sha256 与签名清单不一致"));
                }
            }
            assets.insert(
                name.clone(),
                ResolvedReleaseAsset {
                    name: name.clone(),
                    url,
                    size,
                    sha256: signed_sha.or(item_sha),
                },
            );
        }
    }

    Ok(ResolvedRelease {
        version,
        release_url,
        notes,
        pub_date,
        assets,
        signed_sums,
        signed_sig,
    })
}

fn parse_github_release_api_json(raw: &str) -> Result<ResolvedRelease, String> {
    let val: Value = serde_json::from_str(raw).map_err(|e| format!("解析 GitHub Release 响应失败：{e}"))?;
    let tag = val
        .get("tag_name")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "GitHub Release 缺少 tag_name".to_string())?;
    let version = tag.trim().trim_start_matches('v').to_string();
    if parse_semver(&version).is_none() {
        return Err(format!("GitHub Release 版本号格式无法解析：{tag}"));
    }
    let release_url = val
        .get("html_url")
        .and_then(|v| v.as_str())
        .unwrap_or(&format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/tag/{tag}"))
        .to_string();
    let notes = val
        .get("body")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let pub_date = val
        .get("published_at")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let mut assets = HashMap::new();
    if let Some(arr) = val.get("assets").and_then(|v| v.as_array()) {
        for item in arr {
            let Some(name) = item.get("name").and_then(|v| v.as_str()) else {
                continue;
            };
            let Some(url) = item.get("browser_download_url").and_then(|v| v.as_str()) else {
                continue;
            };
            let size = item.get("size").and_then(|v| v.as_u64());
            let sha256 = item
                .get("digest")
                .and_then(|v| v.as_str())
                .and_then(|d| d.strip_prefix("sha256:"))
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit()));
            assets.insert(
                name.to_string(),
                ResolvedReleaseAsset {
                    name: name.to_string(),
                    url: url.to_string(),
                    size,
                    sha256,
                },
            );
        }
    }

    Ok(ResolvedRelease {
        version,
        release_url,
        notes,
        pub_date,
        assets,
        signed_sums: None,
        signed_sig: None,
    })
}

fn active_signing_pubkey_spki_b64() -> Option<String> {
    let embedded = EMBEDDED_SIGNING_PUBKEY_SPKI_B64.trim();
    if embedded.is_empty() {
        None
    } else {
        Some(embedded.to_string())
    }
}

fn find_node_for_crypto_verify() -> Option<PathBuf> {
    if let Some(bundle) = current_app_bundle_path() {
        let bundled = bundle
            .join("Contents")
            .join("Resources")
            .join("core")
            .join("bin")
            .join("node");
        if bundled.is_file() {
            return Some(bundled);
        }
    }
    for candidate in ["/opt/homebrew/bin/node", "/usr/local/bin/node"] {
        let p = Path::new(candidate);
        if p.is_file() {
            return Some(p.to_path_buf());
        }
    }
    Some(PathBuf::from("node"))
}

fn verify_release_manifest_signature(release: &ResolvedRelease) -> Result<(), String> {
    let Some(pubkey_b64) = active_signing_pubkey_spki_b64() else {
        return Ok(());
    };
    let sums = release
        .signed_sums
        .as_deref()
        .ok_or_else(|| format!("发布 v{} 缺少签名清单，已拒绝加载", release.version))?;
    let sig = release
        .signed_sig
        .as_deref()
        .ok_or_else(|| format!("发布 v{} 缺少 Ed25519 数字签名，已拒绝加载", release.version))?;
    let node_bin = find_node_for_crypto_verify()
        .ok_or_else(|| "找不到用于校验 Ed25519 签名的 Node 运行时".to_string())?;

    let script = r#"
      const crypto = require('node:crypto');
      const [pubB64, ver, sums, sigB64] = process.argv.slice(1);
      const pubKey = crypto.createPublicKey({ key: Buffer.from(pubB64, 'base64'), format: 'der', type: 'spki' });
      const msg = Buffer.from(`armil release ${ver}\n${sums}`, 'utf8');
      const ok = crypto.verify(null, msg, pubKey, Buffer.from(sigB64, 'base64'));
      process.exit(ok ? 0 : 2);
    "#;
    let out = Command::new(node_bin)
        .args(["-e", script, &pubkey_b64, &release.version, sums, sig])
        .output()
        .map_err(|e| format!("执行发布签名校验失败：{e}"))?;
    if !out.status.success() {
        return Err(format!("发布 v{} 的 Ed25519 签名校验未通过，已拒绝更新", release.version));
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
struct ParsedSemver {
    nums: [u64; 3],
    pre: Vec<String>,
}

fn parse_semver(raw: &str) -> Option<ParsedSemver> {
    let cleaned = raw.trim().trim_start_matches('v').split('+').next()?.trim();
    if cleaned.is_empty() {
        return None;
    }
    let (core, pre_opt) = match cleaned.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (cleaned, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() != 3 {
        return None;
    }
    let major = parts[0].parse::<u64>().ok()?;
    let minor = parts[1].parse::<u64>().ok()?;
    let patch = parts[2].parse::<u64>().ok()?;
    let pre = pre_opt
        .map(|p| {
            p.split('.')
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Some(ParsedSemver {
        nums: [major, minor, patch],
        pre,
    })
}

/// 遵循 SemVer 2.0 比较版本（<0 表示 a 较旧，0 一致，>0 表示 a 较新）
pub fn compare_semver(a: &str, b: &str) -> Option<i32> {
    let pa = parse_semver(a)?;
    let pb = parse_semver(b)?;
    for i in 0..3 {
        if pa.nums[i] != pb.nums[i] {
            return Some(if pa.nums[i] < pb.nums[i] { -1 } else { 1 });
        }
    }
    match (pa.pre.is_empty(), pb.pre.is_empty()) {
        (true, true) => return Some(0),
        (true, false) => return Some(1),
        (false, true) => return Some(-1),
        (false, false) => {}
    }
    let len = pa.pre.len().max(pb.pre.len());
    for i in 0..len {
        let Some(sa) = pa.pre.get(i) else { return Some(-1) };
        let Some(sb) = pb.pre.get(i) else { return Some(1) };
        if sa == sb {
            continue;
        }
        match (sa.parse::<u64>(), sb.parse::<u64>()) {
            (Ok(na), Ok(nb)) => return Some(if na < nb { -1 } else { 1 }),
            (Ok(_), Err(_)) => return Some(-1),
            (Err(_), Ok(_)) => return Some(1),
            (Err(_), Err(_)) => return Some(if sa < sb { -1 } else { 1 }),
        }
    }
    Some(0)
}

pub fn sha256_file_hex(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("读取下载包失败（{}）：{e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("校验下载包读取失败：{e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn unregister_from_launch_services(path: &Path) {
    let tool = Path::new(LSREGISTER_PATH);
    if !tool.is_file() {
        return;
    }
    let _ = Command::new(tool)
        .arg("-u")
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn read_codesign_team_identifier(bundle: &Path) -> Option<String> {
    let out = Command::new("/usr/bin/codesign")
        .arg("-dv")
        .arg(bundle)
        .output()
        .ok()?;
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    for line in combined.lines() {
        if let Some(team) = line.trim().strip_prefix("TeamIdentifier=") {
            let clean = team.trim();
            if clean == "not set" || clean.is_empty() {
                return Some(String::new());
            }
            return Some(clean.to_string());
        }
    }
    Some(String::new())
}

fn verify_staged_bundle_integrity_and_signer(current_bundle: &Path, staged_payload: &Path) -> Result<(), String> {
    let required_rel = [
        "Contents/Info.plist",
        "Contents/MacOS/agent-os-desktop",
        "Contents/Resources/core/bin/node",
        "Contents/Resources/core/dist/task-center/main.js",
    ];
    for rel in required_rel {
        if !staged_payload.join(rel).is_file() {
            return Err(format!("下载的更新包结构不完整（缺少 {rel}），已中止替换"));
        }
    }

    let verify_out = Command::new("/usr/bin/codesign")
        .args(["--verify", "--deep", "--strict"])
        .arg(staged_payload)
        .output()
        .map_err(|e| format!("无法调用 codesign 校验更新包：{e}"))?;
    if !verify_out.status.success() {
        let stderr = String::from_utf8_lossy(&verify_out.stderr).trim().to_string();
        return Err(format!("更新包代码签名校验未通过：{stderr}"));
    }

    let want_team = read_codesign_team_identifier(current_bundle).unwrap_or_default();
    let got_team = read_codesign_team_identifier(staged_payload).unwrap_or_default();
    if want_team != got_team {
        return Err(format!(
            "更新包签名主体（{}）与当前已安装版本（{}）不一致，为保护钥匙串与安全边界已拒绝替换",
            if got_team.is_empty() { "ad-hoc" } else { &got_team },
            if want_team.is_empty() { "ad-hoc" } else { &want_team },
        ));
    }
    Ok(())
}

fn download_verify_and_stage_worker(
    inner: &Arc<Mutex<UpdaterInner>>,
    release: &ResolvedRelease,
    asset: &ResolvedReleaseAsset,
    expected_sha256: &str,
    current_bundle: &Path,
    cancel_flag: &Arc<AtomicBool>,
) -> Result<PathBuf, String> {
    let stage_dir = choose_stage_dir(current_bundle)?;
    fs::create_dir_all(&stage_dir)
        .map_err(|e| format!("创建更新暂存目录失败（{}）：{e}", stage_dir.display()))?;

    let version_marker = stage_dir.join("version.txt");
    let part_path = stage_dir.join(format!("{}.part", asset.name));
    let zip_path = stage_dir.join(&asset.name);
    let unzip_dir = stage_dir.join("unzip");
    let payload_path = stage_dir.join(STAGED_PAYLOAD_NAME);

    // 若暂存目录里是旧版本的残留，先清理干净；若是同一版本的 .part，保留供 --continue-at - 断点续传
    let prev_ver = fs::read_to_string(&version_marker).unwrap_or_default();
    if prev_ver.trim() != release.version {
        let _ = fs::remove_file(&part_path);
        let _ = fs::remove_file(&zip_path);
        let _ = fs::remove_dir_all(&unzip_dir);
        let _ = fs::remove_dir_all(&payload_path);
        let _ = fs::write(&version_marker, &release.version);
    } else {
        let _ = fs::remove_dir_all(&unzip_dir);
        let _ = fs::remove_dir_all(&payload_path);
    }

    if !zip_path.is_file() {
        #[cfg(test)]
        let copied_local_test_zip = if let Some(source_file) = asset.url.strip_prefix("file://") {
            fs::copy(source_file, &part_path)
                .map_err(|e| format!("复制本地测试更新包失败：{e}"))?;
            true
        } else {
            false
        };
        #[cfg(not(test))]
        let copied_local_test_zip = false;

        if !copied_local_test_zip {
            if !asset.url.starts_with("https://github.com/ll7224/Armil/releases/download/") {
                return Err(format!("拒绝从非官方发布地址下载更新包：{}", asset.url));
            }
            let mut cmd = Command::new("/usr/bin/curl");
            cmd.args([
                "--disable",
                "--fail",
                "--location",
                "--proto",
                "=https",
                "--proto-redir",
                "=https",
                "--silent",
                "--show-error",
                "--connect-timeout",
                CONNECT_TIMEOUT_SECS,
                "--speed-limit",
                "1",
                "--speed-time",
                STALL_TIMEOUT_SECS,
                "--user-agent",
                &format!("Armil/{}", env!("CARGO_PKG_VERSION")),
            ]);
            if part_path.is_file() {
                cmd.args(["--continue-at", "-"]);
            }
            cmd.arg("--output").arg(&part_path).arg(&asset.url);
            cmd.stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped());
            for (k, v) in build_curl_env_with_system_proxy() {
                cmd.env(k, v);
            }

            let mut child: Child = cmd
                .spawn()
                .map_err(|e| format!("启动更新下载进程失败：{e}"))?;
            {
                let mut guard = inner.lock().unwrap();
                guard.active_download_pid = Some(child.id());
            }

            loop {
                if cancel_flag.load(Ordering::SeqCst) {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("已取消下载".to_string());
                }
                if let Ok(meta) = fs::metadata(&part_path) {
                    let mut guard = inner.lock().unwrap();
                    guard.status.downloaded_bytes = meta.len();
                }
                match child.try_wait() {
                    Ok(Some(status)) => {
                        if !status.success() {
                            let mut err_buf = String::new();
                            if let Some(mut se) = child.stderr.take() {
                                let _ = se.read_to_string(&mut err_buf);
                            }
                            let detail = err_buf.trim();
                            // HTTP 416（Range 不满足，例如旧 .part 损坏变大）时删掉 .part 提示重试
                            if detail.contains("416") {
                                let _ = fs::remove_file(&part_path);
                            }
                            return Err(if detail.is_empty() {
                                format!("下载更新包中断（{}），可点击重试继续断点续传", status)
                            } else {
                                format!("下载更新包失败：{detail}")
                            });
                        }
                        break;
                    }
                    Ok(None) => thread::sleep(Duration::from_millis(150)),
                    Err(e) => return Err(format!("监控更新下载状态失败：{e}")),
                }
            }
        }
        fs::rename(&part_path, &zip_path)
            .map_err(|e| format!("落盘更新归档失败：{e}"))?;
    }

    if cancel_flag.load(Ordering::SeqCst) {
        return Err("已取消更新".to_string());
    }

    {
        let mut guard = inner.lock().unwrap();
        if let Ok(meta) = fs::metadata(&zip_path) {
            guard.status.downloaded_bytes = meta.len();
            if guard.status.total_bytes.is_none() {
                guard.status.total_bytes = Some(meta.len());
            }
        }
        guard.status.phase = AppUpdatePhase::Verifying;
    }

    let actual_sha = sha256_file_hex(&zip_path)?;
    if !actual_sha.eq_ignore_ascii_case(expected_sha256) {
        let _ = fs::remove_file(&zip_path);
        let _ = fs::remove_file(&part_path);
        return Err(format!(
            "更新包 SHA-256 校验不一致（期望 {}…，实际 {}…），已自动丢弃损坏文件",
            &expected_sha256[..12.min(expected_sha256.len())],
            &actual_sha[..12.min(actual_sha.len())]
        ));
    }

    fs::create_dir_all(&unzip_dir)
        .map_err(|e| format!("创建解压目录失败：{e}"))?;
    let ditto_out = Command::new("/usr/bin/ditto")
        .args(["-x", "-k"])
        .arg(&zip_path)
        .arg(&unzip_dir)
        .output()
        .map_err(|e| format!("调用 ditto 解压更新包失败：{e}"))?;
    if !ditto_out.status.success() {
        let _ = fs::remove_dir_all(&unzip_dir);
        let _ = fs::remove_file(&zip_path);
        return Err(format!(
            "解压更新包失败：{}",
            String::from_utf8_lossy(&ditto_out.stderr).trim()
        ));
    }

    // 定位解压出的 *.app 并立即改名为无 `.app` 后缀的 `payload`（防 LaunchServices / Spotlight 登记第二个 Armil）
    let unpacked_app = find_app_bundle_in_dir(&unzip_dir).ok_or_else(|| {
        let _ = fs::remove_dir_all(&unzip_dir);
        "更新归档内未找到 Armil.app".to_string()
    })?;
    fs::rename(&unpacked_app, &payload_path).map_err(|e| {
        let _ = fs::remove_dir_all(&unzip_dir);
        format!("暂存新应用包失败：{e}")
    })?;
    let _ = fs::remove_dir_all(&unzip_dir);
    unregister_from_launch_services(&unpacked_app);

    if let Err(err) = verify_staged_bundle_integrity_and_signer(current_bundle, &payload_path) {
        let _ = fs::remove_dir_all(&payload_path);
        let _ = fs::remove_file(&zip_path);
        return Err(err);
    }

    // 校验通过后即可删掉 .zip 节省空间，仅保留已就绪的 `payload`
    let _ = fs::remove_file(&zip_path);
    Ok(payload_path)
}

fn find_app_bundle_in_dir(dir: &Path) -> Option<PathBuf> {
    let direct = dir.join("Armil.app");
    if direct.is_dir() {
        return Some(direct);
    }
    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir()
            && path
                .extension()
                .and_then(|s| s.to_str())
                .map(|e| e.eq_ignore_ascii_case("app"))
                .unwrap_or(false)
        {
            return Some(path);
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn atomic_swap_paths(a: &Path, b: &Path) -> std::io::Result<()> {
    let ca = CString::new(a.to_string_lossy().as_bytes())
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    let cb = CString::new(b.to_string_lossy().as_bytes())
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    let rc = unsafe { libc::renamex_np(ca.as_ptr(), cb.as_ptr(), libc::RENAME_SWAP) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(target_os = "macos"))]
fn atomic_swap_paths(_a: &Path, _b: &Path) -> std::io::Result<()> {
    Err(std::io::Error::from_raw_os_error(libc::ENOSYS))
}

fn shell_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// 将已校验的 `staged_payload` 原地换入 `bundle`（旧运行副本仅移入 retired 绝不当场删除，遵守 macOS 13+ 派生进程约束）
pub fn install_staged_bundle(staged_payload: &Path, bundle: &Path) -> Result<(), String> {
    if !staged_payload.is_dir() {
        return Err(format!("待替换的新版本目录不存在：{}", staged_payload.display()));
    }
    if !bundle.is_dir() {
        return Err(format!("目标应用目录不存在：{}", bundle.display()));
    }

    cleanup_dead_retired_bundles(bundle);
    let parent = bundle
        .parent()
        .ok_or_else(|| format!("目标应用路径缺少父目录：{}", bundle.display()))?;

    let my_pid = std::process::id();
    let retired_slot_dir = retired_root_beside(bundle).join(my_pid.to_string());
    let retired_bundle = retired_slot_dir.join("bundle");

    if is_dir_writable(parent) {
        fs::create_dir_all(&retired_slot_dir)
            .map_err(|e| format!("创建旧版本暂存槽位失败：{e}"))?;
        let _ = fs::remove_dir_all(&retired_bundle);

        // 同卷优先使用 APFS `renamex_np(RENAME_SWAP)` 单步原子对调（0 毫秒空窗）
        match atomic_swap_paths(staged_payload, bundle) {
            Ok(()) => {
                // 对调后 staged_payload 指向正在运行的旧版本，将其移入 retired/<pid>/bundle 保持存活至进程退出
                if let Err(e) = fs::rename(staged_payload, &retired_bundle) {
                    eprintln!("[app-updater] 移动旧版本至 retired 失败（保留在原暂存位）：{e}");
                } else if let Some(stage_dir) = staged_payload.parent() {
                    let _ = fs::remove_dir_all(stage_dir);
                }
                return Ok(());
            }
            Err(_) => {
                // 跨卷或文件系统不支持 RENAME_SWAP：回落同卷两步替换（含回滚）
                let same_vol_stage = parent.join(format!(".armil-stage-swap-{my_pid}"));
                let _ = fs::remove_dir_all(&same_vol_stage);
                let copy_st = Command::new("/usr/bin/ditto")
                    .arg(staged_payload)
                    .arg(&same_vol_stage)
                    .status()
                    .map_err(|e| format!("复制更新包到目标卷失败：{e}"))?;
                if !copy_st.success() {
                    let _ = fs::remove_dir_all(&same_vol_stage);
                    return Err("复制更新包到目标目录失败".to_string());
                }
                if let Ok(()) = atomic_swap_paths(&same_vol_stage, bundle) {
                    let _ = fs::rename(&same_vol_stage, &retired_bundle);
                    if let Some(stage_dir) = staged_payload.parent() {
                        let _ = fs::remove_dir_all(stage_dir);
                    }
                    return Ok(());
                }
                fs::rename(bundle, &retired_bundle).map_err(|e| {
                    let _ = fs::remove_dir_all(&same_vol_stage);
                    format!("移开旧版应用失败：{e}")
                })?;
                if let Err(e) = fs::rename(&same_vol_stage, bundle) {
                    let _ = fs::rename(&retired_bundle, bundle);
                    let _ = fs::remove_dir_all(&same_vol_stage);
                    return Err(format!("写入新版应用失败（已自动回滚旧版）：{e}"));
                }
                if let Some(stage_dir) = staged_payload.parent() {
                    let _ = fs::remove_dir_all(stage_dir);
                }
                return Ok(());
            }
        }
    }

    // 目标目录（如系统 /Applications）当前用户无写权限：请求 macOS 原生管理员授权完成同卷替换
    install_staged_bundle_as_admin(staged_payload, bundle, &retired_slot_dir, &retired_bundle)
}

fn install_staged_bundle_as_admin(
    staged_payload: &Path,
    bundle: &Path,
    retired_slot_dir: &Path,
    retired_bundle: &Path,
) -> Result<(), String> {
    let parent = bundle
        .parent()
        .ok_or_else(|| "目标应用路径缺少父目录".to_string())?;
    let temp_on_vol = parent.join(format!(".armil-admin-stage-{}", std::process::id()));
    let q_staged = shell_single_quote(&staged_payload.to_string_lossy());
    let q_temp = shell_single_quote(&temp_on_vol.to_string_lossy());
    let q_bundle = shell_single_quote(&bundle.to_string_lossy());
    let q_ret_dir = shell_single_quote(&retired_slot_dir.to_string_lossy());
    let q_ret = shell_single_quote(&retired_bundle.to_string_lossy());

    let shell_cmd = format!(
        "set -e; rm -rf {q_temp} {q_ret}; mkdir -p {q_ret_dir}; /usr/bin/ditto {q_staged} {q_temp}; mv {q_bundle} {q_ret}; mv {q_temp} {q_bundle} || (mv {q_ret} {q_bundle}; exit 1); /usr/bin/xattr -dr com.apple.quarantine {q_bundle} 2>/dev/null || true"
    );
    let escaped_for_applescript = shell_cmd.replace('\\', "\\\\").replace('"', "\\\"");
    let osa_expr = format!("do shell script \"{escaped_for_applescript}\" with administrator privileges");

    let out = Command::new("/usr/bin/osascript")
        .args(["-e", &osa_expr])
        .output()
        .map_err(|e| format!("调用 macOS 管理员授权失败：{e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        if stderr.contains("-128") || stderr.to_ascii_lowercase().contains("canceled") {
            return Err("已取消管理员授权，应用未替换".to_string());
        }
        return Err(format!("管理员权限替换应用失败：{stderr}"));
    }
    if let Some(stage_dir) = staged_payload.parent() {
        let _ = fs::remove_dir_all(stage_dir);
    }
    Ok(())
}

fn clear_quarantine_best_effort(bundle: &Path) -> Result<(), ()> {
    let _ = Command::new("/usr/bin/xattr")
        .args(["-dr", "com.apple.quarantine"])
        .arg(bundle)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    Ok(())
}

fn prepare_relaunch_log_path() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from)?;
    let dir = home.join(".agent-os");
    let _ = fs::create_dir_all(&dir);
    let log_path = dir.join("relaunch.log");
    if let Ok(meta) = fs::metadata(&log_path) {
        if meta.len() > 64 * 1024 {
            let _ = fs::rename(&log_path, dir.join("relaunch.log.old"));
        }
    }
    Some(log_path)
}

pub fn build_relaunch_shell_script(old_pid: u32, bundle: &Path, log_path: Option<&Path>) -> String {
    let q_bundle = shell_single_quote(&bundle.to_string_lossy());
    let exe_path = bundle.join("Contents").join("MacOS").join("agent-os-desktop");
    let q_exe = shell_single_quote(&exe_path.to_string_lossy());
    let log_redirect = match log_path {
        Some(p) => format!(">> {} 2>&1", shell_single_quote(&p.to_string_lossy())),
        None => ">/dev/null 2>&1".to_string(),
    };
    // 等待当前进程退出 -> 按 0.5/1/1/2/2/3/4s 退避重试 open（规避 LaunchServices -600 竞态）-> 锁屏兜底直拉二进制
    format!(
        "( \
          i=0; while [ \"$i\" -lt 60 ] && kill -0 {old_pid} 2>/dev/null; do sleep 0.25; i=$((i+1)); done; \
          for w in 0.5 1 1 2 2 3 4; do \
            sleep \"$w\"; \
            if /usr/bin/open {q_bundle} {log_redirect}; then exit 0; fi; \
          done; \
          nohup {q_exe} {log_redirect} & \
        ) >/dev/null 2>&1 &"
    )
}

pub fn spawn_detached_relauncher(bundle: &Path) -> Result<(), String> {
    let log_path = prepare_relaunch_log_path();
    let script = build_relaunch_shell_script(std::process::id(), bundle, log_path.as_deref());
    let mut cmd = Command::new("/bin/sh");
    cmd.args(["-c", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd.process_group(0);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动更新后自动重启守护失败：{e}"))?;
    let _ = Instant::now();
    let _ = child.wait();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique_temp_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "{prefix}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn create_fake_armil_bundle(dir: &Path, name: &str, marker: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let bundle = dir.join(name);
        let macos = bundle.join("Contents").join("MacOS");
        let core_bin = bundle.join("Contents").join("Resources").join("core").join("bin");
        let core_dist = bundle
            .join("Contents")
            .join("Resources")
            .join("core")
            .join("dist")
            .join("task-center");
        fs::create_dir_all(&macos).unwrap();
        fs::create_dir_all(&core_bin).unwrap();
        fs::create_dir_all(&core_dist).unwrap();
        let plist = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict><key>CFBundleIdentifier</key><string>local.agent-os.desktop</string><key>CFBundleName</key><string>Armil</string><key>CFBundleExecutable</key><string>agent-os-desktop</string><key>CFBundleVersion</key><string>{marker}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>\n"
        );
        fs::write(bundle.join("Contents").join("Info.plist"), plist).unwrap();
        let main_bin = macos.join("agent-os-desktop");
        fs::write(&main_bin, format!("#!/bin/sh\necho {marker}\n")).unwrap();
        fs::set_permissions(&main_bin, fs::Permissions::from_mode(0o755)).unwrap();
        let node_bin = core_bin.join("node");
        fs::write(&node_bin, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&node_bin, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(core_dist.join("main.js"), format!("// {marker}\n")).unwrap();
        bundle
    }

    #[test]
    fn compare_semver_handles_releases_and_prereleases() {
        assert_eq!(compare_semver("1.0.0", "1.0.0"), Some(0));
        assert_eq!(compare_semver("v1.0.0", "1.0.1"), Some(-1));
        assert_eq!(compare_semver("1.2.0", "1.1.9"), Some(1));
        assert_eq!(compare_semver("1.0.1-rc.1", "1.0.1"), Some(-1));
        assert_eq!(compare_semver("1.0.1-rc.2", "1.0.1-rc.10"), Some(-1));
        assert_eq!(compare_semver("invalid", "1.0.0"), None);
    }

    #[test]
    fn bundle_root_from_executable_identifies_macos_app_layout() {
        let exe = Path::new("/Applications/Armil.app/Contents/MacOS/agent-os-desktop");
        assert_eq!(
            bundle_root_from_executable(exe),
            Some(PathBuf::from("/Applications/Armil.app"))
        );
        assert_eq!(
            bundle_root_from_executable(Path::new("/usr/local/bin/agent-os-desktop")),
            None
        );
    }

    #[test]
    fn parse_latest_manifest_validates_signed_sums_consistency() {
        let zip_sha = "a".repeat(64);
        let good_json = serde_json::json!({
            "version": "1.0.1",
            "url": "https://github.com/ll7224/Armil/releases/tag/v1.0.1",
            "notes": "- Support 1-click update",
            "pubDate": "2026-12-20T14:00:00Z",
            "assets": {
                "Armil-darwin-arm64.zip": {
                    "url": "https://github.com/ll7224/Armil/releases/download/v1.0.1/Armil-darwin-arm64.zip",
                    "size": 12345,
                    "sha256": zip_sha,
                }
            },
            "signed": {
                "sums": format!("{zip_sha}  Armil-darwin-arm64.zip\n")
            }
        });
        let parsed = parse_latest_manifest_json(&good_json.to_string()).unwrap();
        assert_eq!(parsed.version, "1.0.1");
        assert_eq!(
            parsed.assets.get("Armil-darwin-arm64.zip").unwrap().sha256.as_deref(),
            Some(zip_sha.as_str())
        );

        let mismatched = serde_json::json!({
            "version": "1.0.1",
            "assets": {
                "Armil-darwin-arm64.zip": {
                    "url": "https://example.com/a.zip",
                    "sha256": "b".repeat(64),
                }
            },
            "signed": {
                "sums": format!("{zip_sha}  Armil-darwin-arm64.zip\n")
            }
        });
        assert!(parse_latest_manifest_json(&mismatched.to_string()).is_err());
    }

    #[test]
    fn atomic_swap_and_stage_replace_bundle_and_keep_running_copy_in_retired() {
        let root = unique_temp_dir("armil-updater-swap");
        let installed = create_fake_armil_bundle(&root, "Armil.app", "v1.0.0");
        let stage_src_dir = root.join("build-src");
        let built_new = create_fake_armil_bundle(&stage_src_dir, "Armil.app", "v1.0.1");

        // 打成真实 ditto zip
        let zip_file = root.join(expected_app_asset_name());
        let st = Command::new("/usr/bin/ditto")
            .args(["-c", "-k", "--sequesterRsrc", "--keepParent"])
            .arg(&built_new)
            .arg(&zip_file)
            .status()
            .unwrap();
        assert!(st.success());
        let zip_sha = sha256_file_hex(&zip_file).unwrap();
        let zip_size = fs::metadata(&zip_file).unwrap().len();

        // 对两个假包做 ad-hoc 签名以通过真实 codesign + sameSigner 门禁
        for b in [&installed, &built_new] {
            let _ = b;
        }
        let sign_old = Command::new("/usr/bin/codesign")
            .args(["--force", "--deep", "--sign", "-"])
            .arg(&installed)
            .status()
            .unwrap();
        assert!(sign_old.success());

        // 重新用已签名的 built_new 打 zip
        let sign_new = Command::new("/usr/bin/codesign")
            .args(["--force", "--deep", "--sign", "-"])
            .arg(&built_new)
            .status()
            .unwrap();
        assert!(sign_new.success());
        fs::remove_file(&zip_file).unwrap();
        let st2 = Command::new("/usr/bin/ditto")
            .args(["-c", "-k", "--sequesterRsrc", "--keepParent"])
            .arg(&built_new)
            .arg(&zip_file)
            .status()
            .unwrap();
        assert!(st2.success());
        let zip_sha = sha256_file_hex(&zip_file).unwrap();

        let asset_name = expected_app_asset_name();
        let mut assets = HashMap::new();
        assets.insert(
            asset_name.clone(),
            ResolvedReleaseAsset {
                name: asset_name.clone(),
                url: format!("file://{}", zip_file.display()),
                size: Some(zip_size),
                sha256: Some(zip_sha.clone()),
            },
        );
        let rel = ResolvedRelease {
            version: "1.0.1".to_string(),
            release_url: "https://github.com/ll7224/Armil/releases/tag/v1.0.1".to_string(),
            notes: "test".to_string(),
            pub_date: None,
            assets,
            signed_sums: None,
            signed_sig: None,
        };

        let updater = AppUpdater::with_options("1.0.0".to_string(), Some(installed.clone()));
        let cancel = Arc::new(AtomicBool::new(false));
        let staged_payload = download_verify_and_stage_worker(
            &updater.inner,
            &rel,
            rel.assets.get(&asset_name).unwrap(),
            &zip_sha,
            &installed,
            &cancel,
        )
        .unwrap();

        // 暂存目录名必须是 `payload`（不带 `.app` 后缀，避免 Spotlight 索引）
        assert_eq!(staged_payload.file_name().unwrap().to_str(), Some("payload"));

        // 执行原子换包
        install_staged_bundle(&staged_payload, &installed).unwrap();

        // 目标 Armil.app 已替换为 v1.0.1
        let main_js = fs::read_to_string(
            installed
                .join("Contents/Resources/core/dist/task-center/main.js"),
        )
        .unwrap();
        assert!(main_js.contains("v1.0.1"), "expected v1.0.1, got: {main_js}");

        // 旧运行副本被保存在 retired/<pid>/bundle 而非当场删除（遵守 macOS 13+ 约束）
        let retired_copy = retired_root_beside(&installed)
            .join(std::process::id().to_string())
            .join("bundle")
            .join("Contents/Resources/core/dist/task-center/main.js");
        assert!(retired_copy.is_file(), "old running bundle must be retired, not unlinked");
        let old_js = fs::read_to_string(&retired_copy).unwrap();
        assert!(old_js.contains("v1.0.0"));

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn verify_staged_bundle_enforces_codesign_strictly_without_env_bypass() {
        let root = unique_temp_dir("armil-updater-codesign-guard");
        let installed = create_fake_armil_bundle(&root, "Installed.app", "v1.0.0");
        let unsigned_staged = create_fake_armil_bundle(&root, "Unsigned.app", "v1.0.1");

        let sign_old = Command::new("/usr/bin/codesign")
            .args(["--force", "--deep", "--sign", "-"])
            .arg(&installed)
            .status()
            .unwrap();
        assert!(sign_old.success());

        // 即使环境变量设置了 ARMIL_UPDATER_SKIP_CODESIGN=1，未签名包也必须被拒绝（无运行时安全旁路）
        std::env::set_var("ARMIL_UPDATER_SKIP_CODESIGN", "1");
        let unsigned_err = verify_staged_bundle_integrity_and_signer(&installed, &unsigned_staged)
            .expect_err("unsigned bundle must always be rejected");
        std::env::remove_var("ARMIL_UPDATER_SKIP_CODESIGN");
        assert!(
            unsigned_err.contains("代码签名校验未通过"),
            "unexpected error: {unsigned_err}"
        );

        // 签名后篡改主二进制，--strict --deep 必须拦截
        let tampered = create_fake_armil_bundle(&root, "Tampered.app", "v1.0.1");
        let sign_tampered = Command::new("/usr/bin/codesign")
            .args(["--force", "--deep", "--sign", "-"])
            .arg(&tampered)
            .status()
            .unwrap();
        assert!(sign_tampered.success());
        fs::write(
            tampered.join("Contents/MacOS/agent-os-desktop"),
            "#!/bin/sh\necho tampered\n",
        )
        .unwrap();
        let tamper_err = verify_staged_bundle_integrity_and_signer(&installed, &tampered)
            .expect_err("tampered signed bundle must be rejected");
        assert!(
            tamper_err.contains("代码签名校验未通过"),
            "unexpected error: {tamper_err}"
        );

        let _ = fs::remove_dir_all(root);
    }
}
