//! 内置托管核心生命周期管理器（CR-05 · Managed Sidecar Core）。
//!
//! 安全与生命周期不变量：
//! 1. **全生命周期不可伪造归属（P0-02）**：首次启动与 watcher 重拉统一走 `spawn_and_verify_core()`：
//!    生成 128-bit 随机 `ARMIL_SIDECAR_INSTANCE_NONCE`，清除继承的旧引导变量，仅在收到 `0600` 握手文件
//!    并核验 `nonce / pid / port / dataDir` + `lsof` 内核级端口监听归属 + `/health.pid` 后才进入 `Ready`；
//!    在每次发出 `/auth/whoami` Bearer 前（含钥匙串等待与 CLI 轮换之后）再次实时核验 OS 进程与端口监听归属；
//! 2. **独立钥匙串命名空间（P1-01）**：固定使用 `sidecar:default`（绝不接受前端传参，与外部核心隔离）；
//! 3. **残留实例严格验证与受控替换（P1-03 / P1-04）**：子进程 spawn 后即持久化 `0600` `sidecar-state.json`
//!    （写入失败不静默吞掉），同时兼容旧版 `sidecar.pid`（须经 `lsof` 确认打开同一 `task-center.db` 且为 Core 进程），
//!    验证通过后优雅停机并由当前 Supervisor 拉起受监控新子进程；
//! 4. **显式状态机与无孤儿并发控制（P1-05）**：`Stopped / Starting / Ready / Backoff / Stopping` 配合统一
//!    `lifecycle_lock` 与无锁 `cancel_epoch`；子进程退出立即清除 PID，停机前二次核对 `lstart` 与进程名防 PID 复用，
//!    `ensure_admin_token()` 失败立即回滚停机；
//! 5. **严格 401-only 自愈（P1-07）**：仅在钥匙串明确 `NoEntry` 或已核验归属 Core 明确返回 `401 INVALID_TOKEN`
//!    时轮换管理员令牌；空条目、非 admin 200、`DEVICE_TOKEN_REVOKED`、权限拒绝、超时与 5xx 均绝不吊销原令牌。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::VecDeque;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const SIDECAR_KEYCHAIN_ACCOUNT: &str = "sidecar:default";
const DEFAULT_PORT: u16 = 7420;
const FALLBACK_PORT_START: u16 = 17420;
const FALLBACK_PORT_END: u16 = 17460;
const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;
// 就绪文件与首次 /health 共用一次冷启动预算；普通状态查询和凭据验证不延长。
const STARTUP_WAIT_TIMEOUT: Duration = Duration::from_secs(40);
const SHUTDOWN_WAIT_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_RAPID_CRASHES: usize = 5;
const RAPID_CRASH_WINDOW: Duration = Duration::from_secs(60);

static ENRICHED_PATH_CACHE: OnceLock<String> = OnceLock::new();

#[derive(Clone, Debug)]
pub struct BundledCorePaths {
    pub root: PathBuf,
    pub node_bin: PathBuf,
    pub main_js: PathBuf,
    pub token_cli_js: PathBuf,
    pub version: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarStatus {
    pub available: bool,
    pub running: bool,
    pub base_url: Option<String>,
    pub port: Option<u16>,
    pub pid: Option<u32>,
    pub core_version: Option<String>,
    pub data_dir: Option<String>,
    pub log_path: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarReady {
    pub base_url: String,
    pub token: String,
    pub keychain_account: String,
    pub host_id: Option<String>,
    pub host_name: Option<String>,
    pub port: u16,
    pub pid: u32,
    pub core_version: Option<String>,
    pub data_dir: String,
    pub recovered_token: bool,
    pub keychain_saved: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSidecarState {
    pid: u32,
    port: u16,
    start_time: String,
    data_dir: String,
    core_version: String,
    nonce: String,
    #[serde(default)]
    supervisor_pid: Option<u32>,
    #[serde(default)]
    supervisor_start_time: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
enum ResidualCheckOutcome {
    Absent,
    Reclaimed(Option<u16>),
    Busy(String),
    Unverified(String),
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadyHandshake {
    nonce: String,
    pid: u32,
    port: u16,
    data_dir: String,
    host_id: Option<String>,
    host_name: Option<String>,
    core_version: Option<String>,
    bootstrap_token: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SupervisorPhase {
    Stopped,
    Starting,
    Ready,
    Backoff,
    Stopping,
}

impl Default for SupervisorPhase {
    fn default() -> Self {
        Self::Stopped
    }
}

#[derive(Default)]
struct RuntimeState {
    phase: SupervisorPhase,
    desired_running: bool,
    generation: u64,
    port: Option<u16>,
    pid: Option<u32>,
    start_time: Option<String>,
    base_url: Option<String>,
    active_token: Option<String>,
    data_root: Option<PathBuf>,
    data_dir: Option<PathBuf>,
    log_path: Option<PathBuf>,
    last_error: Option<String>,
    /// 按 data_root 持有的跨进程排他文件锁（flock LOCK_EX | LOCK_NB），覆盖清理、残留核验、启动、Ready 与 watcher 退避全周期（P1-04）
    host_lock: Option<(PathBuf, File)>,
}

struct SupervisorInner {
    resource_dir: Mutex<Option<PathBuf>>,
    lifecycle_lock: Mutex<()>,
    cancel_epoch: AtomicU64,
    terminated: AtomicBool,
    state: Mutex<RuntimeState>,
}

#[derive(Clone)]
pub struct CoreSupervisor {
    inner: Arc<SupervisorInner>,
}

struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

#[derive(Debug)]
struct HealthSnapshot {
    ok: bool,
    host_id: Option<String>,
    core_version: Option<String>,
    pid: Option<u32>,
    managed_by: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
struct WhoAmISnapshot {
    kind: Option<String>,
    host_id: Option<String>,
    host_name: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
enum KeychainReadResult {
    Found(String),
    CorruptEmpty,
    NotFound,
    Error(String),
}

#[derive(Debug, PartialEq, Eq)]
enum WhoAmIResult {
    ValidAdmin(WhoAmISnapshot),
    UnexpectedIdentity(String),
    InvalidAdminToken,
    TransientError(String),
}

#[derive(Debug, PartialEq, Eq)]
enum TokenRecoveryDecision {
    UseExisting(WhoAmISnapshot),
    Rotate,
    FailPreserveToken(String),
}

struct VerifiedSpawn {
    child: Child,
    pid: u32,
    start_time: String,
    handshake: ReadyHandshake,
    health: HealthSnapshot,
}

impl CoreSupervisor {
    pub fn new(resource_dir: Option<PathBuf>) -> Self {
        Self {
            inner: Arc::new(SupervisorInner {
                resource_dir: Mutex::new(resource_dir),
                lifecycle_lock: Mutex::new(()),
                cancel_epoch: AtomicU64::new(0),
                terminated: AtomicBool::new(false),
                state: Mutex::new(RuntimeState::default()),
            }),
        }
    }

    pub fn set_resource_dir(&self, dir: Option<PathBuf>) {
        if let Ok(mut guard) = self.inner.resource_dir.lock() {
            *guard = dir;
        }
    }

    fn resource_dir(&self) -> Option<PathBuf> {
        self.inner.resource_dir.lock().ok().and_then(|g| g.clone())
    }

    pub fn status(&self) -> SidecarStatus {
        let bundled = locate_bundled_core(self.resource_dir().as_deref());
        let snapshot = self.inner.state.lock().ok().map(|s| {
            (
                s.phase,
                s.desired_running,
                s.pid,
                s.port,
                s.start_time.clone(),
                s.base_url.clone(),
                s.data_dir.clone(),
                s.log_path.clone(),
                s.last_error.clone(),
            )
        });
        let (running, base_url, port, pid, data_dir, log_path, last_error) = match snapshot {
            Some((
                phase,
                desired_running,
                pid,
                port,
                start_time,
                base_url,
                data_dir,
                log_path,
                last_error,
            )) => {
                let alive = phase == SupervisorPhase::Ready
                    && verify_owned_running_process(
                        desired_running,
                        pid,
                        port,
                        start_time.as_deref(),
                    )
                    .is_some();
                (
                    alive,
                    if alive { base_url } else { None },
                    if alive { port } else { None },
                    if alive { pid } else { None },
                    data_dir.as_ref().map(|p| p.to_string_lossy().into_owned()),
                    log_path.as_ref().map(|p| p.to_string_lossy().into_owned()),
                    last_error,
                )
            }
            None => (false, None, None, None, None, None, None),
        };
        SidecarStatus {
            available: bundled.is_some(),
            running,
            base_url,
            port,
            pid,
            core_version: bundled.map(|b| b.version),
            data_dir,
            log_path,
            last_error,
        }
    }

    /// 确保内置托管核心已启动并就绪，返回受核验的连接地址与 `sidecar:default` 管理员令牌。
    pub fn ensure_running(&self) -> Result<SidecarReady, String> {
        // P1-05：在进入 lifecycle_lock 排队前先捕获操作代次与退出态，确保排队期间发生 shutdown 后不会误拉起新进程
        if self.inner.terminated.load(Ordering::SeqCst) {
            return Err("SIDECAR_TERMINATED: 应用正在退出，拒绝启动内置核心".to_string());
        }
        let my_cancel_epoch = self.inner.cancel_epoch.load(Ordering::SeqCst);

        let _guard = self
            .inner
            .lifecycle_lock
            .lock()
            .map_err(|_| "内置核心状态锁异常".to_string())?;
        if self.inner.terminated.load(Ordering::SeqCst)
            || self.inner.cancel_epoch.load(Ordering::SeqCst) != my_cancel_epoch
        {
            return Err("SIDECAR_CANCELLED: 内置核心启动已取消".to_string());
        }

        let bundled = locate_bundled_core(self.resource_dir().as_deref())
            .ok_or_else(|| "SIDECAR_UNAVAILABLE: 当前安装包未包含内置核心运行时".to_string())?;
        let data_root = resolve_data_root()?;
        // P1-04：按 data_root 获取跨进程排他锁，覆盖临时文件清理、残留核验、启动、Ready 及 watcher 退避重拉全周期
        self.ensure_host_lock_held(&data_root)?;
        cleanup_stale_ephemeral_files(&data_root);
        let (config_path, preferred_port) = match ensure_sidecar_config(&data_root) {
            Ok(cfg) => cfg,
            Err(err) => {
                self.release_host_lock_if_stopped();
                return Err(err);
            }
        };
        let data_dir = canonical_or_original(&data_root.join("data"));
        let log_path = data_root.join("logs").join("core.log");

        // 1. 仅在处于 Ready 且 PID + lstart + lsof 端口归属 + /health.pid 全数吻合时直接复用
        let existing_owned = {
            let st = self
                .inner
                .state
                .lock()
                .map_err(|_| "内置核心状态锁异常".to_string())?;
            if st.phase == SupervisorPhase::Ready {
                verify_owned_running_process(
                    st.desired_running,
                    st.pid,
                    st.port,
                    st.start_time.as_deref(),
                )
                .map(|health| {
                    (
                        st.port.unwrap_or(0),
                        st.pid.unwrap_or(0),
                        st.start_time.clone().unwrap_or_default(),
                        health,
                    )
                })
            } else {
                None
            }
        };
        if let Some((active_port, active_pid, active_start, health)) = existing_owned {
            let base_url = format!("http://127.0.0.1:{active_port}");
            let (token, who, recovered, keychain_saved) = ensure_admin_token(
                &bundled,
                &data_root,
                &config_path,
                active_port,
                active_pid,
                &active_start,
                None,
            )?;
            // P1-05：Ready 复用返回前复核 terminated、cancel_epoch、desired_running 与当前 PID，防止返回已取消的启动结果
            let still_valid = {
                let mut st = self
                    .inner
                    .state
                    .lock()
                    .map_err(|_| "内置核心状态锁异常".to_string())?;
                let ok = is_ready_reuse_still_valid(
                    self.inner.terminated.load(Ordering::SeqCst),
                    self.inner.cancel_epoch.load(Ordering::SeqCst),
                    my_cancel_epoch,
                    st.phase,
                    st.desired_running,
                    st.pid,
                    active_pid,
                );
                if ok {
                    st.active_token = Some(token.clone());
                }
                ok
            };
            if !still_valid {
                return Err("SIDECAR_CANCELLED: 内置核心启动已取消".to_string());
            }
            return Ok(SidecarReady {
                base_url,
                token,
                keychain_account: SIDECAR_KEYCHAIN_ACCOUNT.to_string(),
                host_id: who.host_id.or(health.host_id),
                host_name: who.host_name,
                port: active_port,
                pid: active_pid,
                core_version: health.core_version.or(Some(bundled.version)),
                data_dir: data_dir.to_string_lossy().into_owned(),
                recovered_token: recovered,
                keychain_saved,
            });
        }

        // 若本实例已有未就绪的残留 PID，先安全停机避免与下一次启动竞争 core_lock（同时保持跨进程宿主锁不中断，P1-04/P1-05）
        self.stop_owned_process_locked(false);

        // 2. 核验并优雅替换同 data_dir 的外部残留 Sidecar（严格区分 Absent/Reclaimed/Busy/Unverified，绝不覆盖活跃宿主或未确认残留状态，P0-02/P1-03/P1-04）
        let reclaimed_port = match reclaim_residual_sidecar(&data_root, &data_dir) {
            ResidualCheckOutcome::Absent => None,
            ResidualCheckOutcome::Reclaimed(p) => p,
            ResidualCheckOutcome::Busy(msg) | ResidualCheckOutcome::Unverified(msg) => {
                self.release_host_lock_if_stopped();
                return Err(msg);
            }
        };

        // 3. 标记 Starting 代次并与 watcher 共用含端口竞争重试的受验证启动流程（P0-02/P1-05）
        let generation = {
            let mut st = self
                .inner
                .state
                .lock()
                .map_err(|_| "内置核心状态锁异常".to_string())?;
            st.generation = st.generation.wrapping_add(1);
            st.phase = SupervisorPhase::Starting;
            st.desired_running = true;
            st.port = None;
            st.pid = None;
            st.start_time = None;
            st.base_url = None;
            st.active_token = None;
            st.data_root = Some(data_root.clone());
            st.data_dir = Some(data_dir.clone());
            st.log_path = Some(log_path.clone());
            st.last_error = None;
            st.generation
        };

        let (port, mut verified) = match spawn_and_verify_with_port_retry(
            &bundled,
            &data_root,
            &data_dir,
            &config_path,
            &log_path,
            preferred_port,
            reclaimed_port,
            generation,
            &self.inner.cancel_epoch,
            &self.inner.terminated,
            my_cancel_epoch,
        ) {
            Ok(res) => res,
            Err(err) => {
                self.clear_failed_state(generation, Some(err.clone()));
                return Err(err);
            }
        };

        let base_url = format!("http://127.0.0.1:{port}");
        // 鉴权必须在拉起 watcher 前完成；若鉴权失败立即停止子进程，绝不留下无人托管占用端口的 Core（P1-05/P1-06）
        let auth_outcome = ensure_admin_token(
            &bundled,
            &data_root,
            &config_path,
            port,
            verified.pid,
            &verified.start_time,
            verified.handshake.bootstrap_token.take(),
        );
        let (token, who, recovered, keychain_saved) = match auth_outcome {
            Ok(res) => res,
            Err(err) => {
                let exited = terminate_verified_pid(
                    verified.pid,
                    Some(&verified.start_time),
                    SHUTDOWN_WAIT_TIMEOUT,
                );
                let _ = verified.child.wait();
                if exited || !is_pid_alive(verified.pid) {
                    remove_persisted_state_if_pid(&data_root, verified.pid);
                }
                self.clear_failed_state(generation, Some(err.clone()));
                return Err(err);
            }
        };

        if let Ok(mut st) = self.inner.state.lock() {
            if st.generation != generation
                || !st.desired_running
                || self.inner.terminated.load(Ordering::SeqCst)
                || self.inner.cancel_epoch.load(Ordering::SeqCst) != my_cancel_epoch
            {
                drop(st);
                let exited = terminate_verified_pid(
                    verified.pid,
                    Some(&verified.start_time),
                    SHUTDOWN_WAIT_TIMEOUT,
                );
                let _ = verified.child.wait();
                if exited || !is_pid_alive(verified.pid) {
                    remove_persisted_state_if_pid(&data_root, verified.pid);
                }
                if let Ok(mut st2) = self.inner.state.lock() {
                    if st2.generation == generation || (!st2.desired_running && st2.pid.is_none()) {
                        st2.host_lock = None;
                    }
                }
                return Err("SIDECAR_CANCELLED: 内置核心启动已取消".to_string());
            }
            st.phase = SupervisorPhase::Ready;
            st.port = Some(port);
            st.pid = Some(verified.pid);
            st.start_time = Some(verified.start_time.clone());
            st.base_url = Some(base_url.clone());
            st.active_token = Some(token.clone());
            st.last_error = None;
        }

        spawn_watcher_thread(
            Arc::clone(&self.inner),
            verified.child,
            bundled.clone(),
            data_root.clone(),
            data_dir.clone(),
            config_path.clone(),
            log_path.clone(),
            port,
            generation,
        );

        Ok(SidecarReady {
            base_url,
            token,
            keychain_account: SIDECAR_KEYCHAIN_ACCOUNT.to_string(),
            host_id: who
                .host_id
                .or(verified.handshake.host_id)
                .or(verified.health.host_id),
            host_name: who.host_name.or(verified.handshake.host_name),
            port,
            pid: verified.pid,
            core_version: verified
                .handshake
                .core_version
                .or(verified.health.core_version)
                .or(Some(bundled.version)),
            data_dir: data_dir.to_string_lossy().into_owned(),
            recovered_token: recovered,
            keychain_saved,
        })
    }

    fn ensure_host_lock_held(&self, data_root: &Path) -> Result<(), String> {
        let mut st = self
            .inner
            .state
            .lock()
            .map_err(|_| "内置核心状态锁异常".to_string())?;
        if let Some((locked_root, _)) = st.host_lock.as_ref() {
            if locked_root == data_root {
                return Ok(());
            }
        }
        st.host_lock = None;
        let lock_file = try_acquire_host_lock(data_root)?;
        st.host_lock = Some((data_root.to_path_buf(), lock_file));
        Ok(())
    }

    fn release_host_lock_if_stopped(&self) {
        if let Ok(mut st) = self.inner.state.lock() {
            if st.phase == SupervisorPhase::Stopped && st.pid.is_none() {
                st.host_lock = None;
            }
        }
    }

    fn stop_owned_process_locked(&self, release_host_lock: bool) {
        let (pid, start_time, data_root) = {
            let Ok(mut st) = self.inner.state.lock() else {
                return;
            };
            // P1-04：原地替换或停机前在同一状态锁内立即推进 generation，使旧 watcher 收到退出信号后绝不能误释放当前宿主锁
            st.generation = st.generation.wrapping_add(1);
            st.phase = SupervisorPhase::Stopping;
            st.desired_running = false;
            st.port = None;
            st.base_url = None;
            st.active_token = None;
            let pid = st.pid.take();
            let start = st.start_time.take();
            let root = st.data_root.clone();
            (pid, start, root)
        };

        if let Some(pid) = pid {
            // P1-04：仅在确认进程已退出后才删除持久化状态，避免停机失败时遗失残留进程恢复依据
            let exited = terminate_verified_pid(pid, start_time.as_deref(), SHUTDOWN_WAIT_TIMEOUT);
            if exited || !is_pid_alive(pid) {
                if let Some(root) = data_root {
                    remove_persisted_state_if_pid(&root, pid);
                }
            }
        }

        if let Ok(mut st) = self.inner.state.lock() {
            st.phase = SupervisorPhase::Stopped;
            if release_host_lock && st.pid.is_none() {
                st.host_lock = None;
            }
        }
    }

    fn clear_failed_state(&self, generation: u64, err: Option<String>) {
        if let Ok(mut st) = self.inner.state.lock() {
            if st.generation == generation {
                st.phase = SupervisorPhase::Stopped;
                st.desired_running = false;
                st.pid = None;
                st.start_time = None;
                st.port = None;
                st.base_url = None;
                st.active_token = None;
                st.last_error = err;
                st.host_lock = None;
            }
        }
    }

    /// 将当前已验证运行中的内置核心内存令牌重试写入专属 `sidecar:default` 钥匙串槽（P1-07）：
    /// 持有 lifecycle_lock 并在写入前实时复核当前 PID/lstart/127.0.0.1 监听归属与 `/auth/whoami`，绝不写入过期令牌。
    pub fn retry_save_keychain_token(&self) -> Result<(), String> {
        let _guard = self
            .inner
            .lifecycle_lock
            .lock()
            .map_err(|_| "内置核心状态锁异常".to_string())?;
        let (pid, port, start_time, token) = {
            let st = self
                .inner
                .state
                .lock()
                .map_err(|_| "内置核心状态锁异常".to_string())?;
            if st.phase != SupervisorPhase::Ready {
                return Err("内置核心当前未处于就绪状态，请先启动内置核心".to_string());
            }
            let pid = st.pid.ok_or_else(|| "内置核心缺少进程标识".to_string())?;
            let port = st.port.ok_or_else(|| "内置核心缺少监听端口".to_string())?;
            let start_time = st
                .start_time
                .clone()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "内置核心缺少启动身份".to_string())?;
            let token = st
                .active_token
                .clone()
                .filter(|t| !t.trim().is_empty())
                .ok_or_else(|| "当前没有可保存的已核验内存令牌，请重新启用内置核心".to_string())?;
            (pid, port, start_time, token)
        };
        assert_verified_sidecar_owner(pid, port, &start_time)?;
        match verified_probe_whoami(port, pid, &start_time, &token) {
            WhoAmIResult::ValidAdmin(_) => save_keychain_token(SIDECAR_KEYCHAIN_ACCOUNT, &token),
            WhoAmIResult::InvalidAdminToken => {
                if let Ok(mut st) = self.inner.state.lock() {
                    if st.pid == Some(pid) {
                        st.active_token = None;
                    }
                }
                Err("当前内存令牌已过期，已中止写入钥匙串，请重新启用内置核心".to_string())
            }
            WhoAmIResult::UnexpectedIdentity(msg) | WhoAmIResult::TransientError(msg) => Err(msg),
        }
    }

    /// 专用受控清理接口（P1-01/P1-07）：仅由用户显式断开或移除内置主机触发，先停机再删除 `sidecar:default`
    pub fn clear_keychain_token(&self) -> Result<(), String> {
        self.shutdown();
        delete_keychain_token(SIDECAR_KEYCHAIN_ACCOUNT)
    }

    /// 优雅停止内置核心（App 退出或切离至外部/远端核心时调用；保留 detached relay.cjs）
    pub fn shutdown(&self) {
        // 先无锁通知在途及排队启动/重拉立即取消，再获取统一 lifecycle_lock 彻底串行化停机（P1-05）
        self.inner.cancel_epoch.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut st) = self.inner.state.lock() {
            st.desired_running = false;
            st.generation = st.generation.wrapping_add(1);
            if st.phase != SupervisorPhase::Stopped {
                st.phase = SupervisorPhase::Stopping;
            }
        }

        let _guard = match self.inner.lifecycle_lock.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        self.stop_owned_process_locked(true);
    }

    /// App 退出时的永久停机：置位不可重启的 terminated 标记并回收全部受管子进程（P1-05）
    pub fn shutdown_permanently(&self) {
        self.inner.terminated.store(true, Ordering::SeqCst);
        self.shutdown();
    }
}

/// 首次启动与 watcher 重拉共用的多端口重试包装（最多尝试 3 次规避端口竞争，P1-05）
fn spawn_and_verify_with_port_retry(
    bundled: &BundledCorePaths,
    data_root: &Path,
    data_dir: &Path,
    config_path: &Path,
    log_path: &Path,
    preferred_port: u16,
    reclaimed_port: Option<u16>,
    generation: u64,
    cancel_epoch: &AtomicU64,
    terminated: &AtomicBool,
    my_cancel_epoch: u64,
) -> Result<(u16, VerifiedSpawn), String> {
    let mut last_err = String::new();
    for attempt in 0..3 {
        if terminated.load(Ordering::SeqCst) || cancel_epoch.load(Ordering::SeqCst) != my_cancel_epoch {
            return Err("SIDECAR_CANCELLED: 内置核心启动已取消".to_string());
        }
        let port = if attempt == 0 {
            select_candidate_port(preferred_port, reclaimed_port)?
        } else {
            pick_free_loopback_port()?
        };
        match spawn_and_verify_core(
            bundled,
            data_root,
            data_dir,
            config_path,
            log_path,
            port,
            generation,
            cancel_epoch,
            terminated,
            my_cancel_epoch,
        ) {
            Ok(verified) => return Ok((port, verified)),
            Err(err) => {
                let cancelled = err.contains("SIDECAR_CANCELLED");
                last_err = err;
                if cancelled {
                    break;
                }
                let retryable_port_race =
                    last_err.contains("EADDRINUSE") || !is_loopback_port_free(port);
                if !retryable_port_race {
                    break;
                }
            }
        }
    }
    Err(last_err)
}

/// 首次启动与 watcher 重拉共用的受验证启动流程（P0-02 / P1-04 / P1-05 / P1-09）：
/// 1. 清除继承的旧引导变量，注入 128-bit 随机 nonce 与 0600 握手文件路径；
/// 2. 子进程 spawn 后立刻原子持久化 `sidecar-state.json`（失败直接中止，防锁孤儿）；
/// 3. 等待并核验握手文件 nonce/pid/port/dataDir + `lsof` 端口归属 + `/health.pid`。
fn spawn_and_verify_core(
    bundled: &BundledCorePaths,
    data_root: &Path,
    data_dir: &Path,
    config_path: &Path,
    log_path: &Path,
    port: u16,
    generation: u64,
    cancel_epoch: &AtomicU64,
    terminated: &AtomicBool,
    my_cancel_epoch: u64,
) -> Result<VerifiedSpawn, String> {
    let nonce = generate_random_nonce()?;
    let ready_path = data_root.join(format!(
        ".sidecar-ready-{}-{}-{}.tmp",
        std::process::id(),
        generation,
        now_nanos()
    ));
    let _ready_guard = TempFileGuard(ready_path.clone());

    let mut child = spawn_core_process(
        bundled,
        data_root,
        config_path,
        log_path,
        port,
        (&ready_path, &nonce),
    )?;
    let pid = child.id();
    // P0-02：强制要求读取子进程 lstart，缺失时立即终止子进程并报错，绝不降级跳过启动身份校验
    let Some(start_time) = process_start_time(pid).filter(|s| !s.trim().is_empty()) else {
        terminate_verified_pid(pid, None, Duration::from_secs(2));
        let _ = child.wait();
        return Err("无法读取新启动内置核心的进程启动身份，已中止启动".to_string());
    };
    let supervisor_pid = std::process::id();
    let supervisor_start_time = process_start_time(supervisor_pid);

    // spawn 后立即持久化运行状态（含宿主 PID 与启动身份，P1-04），写入失败立即清理并报错
    let initial_state = PersistedSidecarState {
        pid,
        port,
        start_time: start_time.clone(),
        data_dir: data_dir.to_string_lossy().into_owned(),
        core_version: bundled.version.clone(),
        nonce: nonce.clone(),
        supervisor_pid: Some(supervisor_pid),
        supervisor_start_time: supervisor_start_time.clone(),
    };
    if let Err(err) = write_persisted_state(data_root, &initial_state) {
        terminate_verified_pid(pid, Some(&start_time), Duration::from_secs(2));
        let _ = child.wait();
        return Err(err);
    }

    match wait_for_verified_ready(
        &mut child,
        &ready_path,
        &nonce,
        port,
        data_dir,
        log_path,
        cancel_epoch,
        terminated,
        my_cancel_epoch,
    ) {
        Ok((handshake, health)) => {
            // 再次确认内核级 IPv4 127.0.0.1 端口监听归属确为该 child PID（P0-02）
            if let Err(err) = assert_verified_sidecar_owner(pid, port, &start_time) {
                let exited = terminate_verified_pid(pid, Some(&start_time), Duration::from_secs(2));
                let _ = child.wait();
                if exited || !is_pid_alive(pid) {
                    remove_persisted_state_if_pid(data_root, pid);
                }
                return Err(err);
            }
            let verified_state = PersistedSidecarState {
                pid,
                port,
                start_time: start_time.clone(),
                data_dir: data_dir.to_string_lossy().into_owned(),
                core_version: handshake
                    .core_version
                    .clone()
                    .or_else(|| health.core_version.clone())
                    .unwrap_or_else(|| bundled.version.clone()),
                nonce,
                supervisor_pid: Some(supervisor_pid),
                supervisor_start_time,
            };
            if let Err(err) = write_persisted_state(data_root, &verified_state) {
                let exited = terminate_verified_pid(pid, Some(&start_time), Duration::from_secs(2));
                let _ = child.wait();
                if exited || !is_pid_alive(pid) {
                    remove_persisted_state_if_pid(data_root, pid);
                }
                return Err(err);
            }
            Ok(VerifiedSpawn {
                child,
                pid,
                start_time,
                handshake,
                health,
            })
        }
        Err(err) => {
            let exited = terminate_verified_pid(pid, Some(&start_time), Duration::from_secs(2));
            let _ = child.wait();
            if exited || !is_pid_alive(pid) {
                remove_persisted_state_if_pid(data_root, pid);
            }
            Err(err)
        }
    }
}

fn spawn_watcher_thread(
    inner: Arc<SupervisorInner>,
    mut child: Child,
    bundled: BundledCorePaths,
    data_root: PathBuf,
    data_dir: PathBuf,
    config_path: PathBuf,
    log_path: PathBuf,
    mut port: u16,
    generation: u64,
) {
    let _ = thread::Builder::new()
        .name(format!("armil-sidecar-{generation}"))
        .spawn(move || {
            let mut recent_crashes: VecDeque<Instant> = VecDeque::new();
            loop {
                let exited_pid = child.id();
                let exit_ok = match child.wait() {
                    Ok(status) => status.success(),
                    Err(_) => false,
                };

                // 子进程退出后立即注销旧 PID、start_time 与 active_token，防止退避期间 PID 复用或重试保存写入过期令牌（P1-05/P1-07）
                let should_restart = {
                    let Ok(mut st) = inner.state.lock() else {
                        break;
                    };
                    if st.generation == generation {
                        if st.pid == Some(exited_pid) {
                            st.pid = None;
                            st.start_time = None;
                        }
                        st.active_token = None;
                        if !is_pid_alive(exited_pid) {
                            remove_persisted_state_if_pid(&data_root, exited_pid);
                        }
                        if st.desired_running && !inner.terminated.load(Ordering::SeqCst) {
                            st.phase = SupervisorPhase::Backoff;
                            true
                        } else {
                            st.phase = SupervisorPhase::Stopped;
                            if st.pid.is_none() {
                                st.host_lock = None;
                            }
                            false
                        }
                    } else {
                        false
                    }
                };
                if !should_restart {
                    break;
                }

                let backoff = if exit_ok {
                    recent_crashes.clear();
                    Duration::from_millis(150)
                } else {
                    let now = Instant::now();
                    recent_crashes.push_back(now);
                    while let Some(front) = recent_crashes.front() {
                        if now.duration_since(*front) > RAPID_CRASH_WINDOW {
                            recent_crashes.pop_front();
                        } else {
                            break;
                        }
                    }
                    if recent_crashes.len() > MAX_RAPID_CRASHES {
                        let tail = read_log_tail(&log_path, 600);
                        let msg = if tail.is_empty() {
                            "内置核心短时间内多次异常退出，已暂停自动拉起".to_string()
                        } else {
                            format!("内置核心短时间内多次异常退出，已暂停自动拉起：{tail}")
                        };
                        let _guard = inner.lifecycle_lock.lock();
                        if let Ok(mut st) = inner.state.lock() {
                            if st.generation == generation {
                                st.phase = SupervisorPhase::Stopped;
                                st.desired_running = false;
                                st.pid = None;
                                st.start_time = None;
                                st.last_error = Some(msg);
                                st.host_lock = None;
                            }
                        }
                        break;
                    }
                    let shift = (recent_crashes.len().saturating_sub(1)).min(3) as u32;
                    Duration::from_millis(500u64 << shift)
                };

                thread::sleep(backoff);

                // 获取统一 lifecycle_lock，使用与首次启动完全一致的多端口重试与 nonce 握手协议验证就绪后再发布 Ready（P0-02/P1-05）
                let respawn_result = {
                    if inner.terminated.load(Ordering::SeqCst) {
                        break;
                    }
                    let my_cancel_epoch = inner.cancel_epoch.load(Ordering::SeqCst);
                    let _guard = match inner.lifecycle_lock.lock() {
                        Ok(g) => g,
                        Err(_) => break,
                    };
                    if inner.terminated.load(Ordering::SeqCst)
                        || inner.cancel_epoch.load(Ordering::SeqCst) != my_cancel_epoch
                    {
                        if let Ok(mut st) = inner.state.lock() {
                            if st.generation == generation && st.pid.is_none() {
                                st.phase = SupervisorPhase::Stopped;
                                st.desired_running = false;
                                st.host_lock = None;
                            }
                        }
                        break;
                    }
                    let still_wanted = {
                        let Ok(mut st) = inner.state.lock() else {
                            break;
                        };
                        if st.desired_running && st.generation == generation {
                            st.phase = SupervisorPhase::Starting;
                            true
                        } else {
                            if st.generation == generation && st.pid.is_none() {
                                st.phase = SupervisorPhase::Stopped;
                                st.host_lock = None;
                            }
                            false
                        }
                    };
                    if !still_wanted {
                        break;
                    }

                    match spawn_and_verify_with_port_retry(
                        &bundled,
                        &data_root,
                        &data_dir,
                        &config_path,
                        &log_path,
                        port,
                        Some(port),
                        generation,
                        &inner.cancel_epoch,
                        &inner.terminated,
                        my_cancel_epoch,
                    ) {
                        Ok((respawn_port, mut verified)) => {
                            if let Ok(mut st) = inner.state.lock() {
                                if st.generation == generation
                                    && st.desired_running
                                    && !inner.terminated.load(Ordering::SeqCst)
                                    && inner.cancel_epoch.load(Ordering::SeqCst) == my_cancel_epoch
                                {
                                    port = respawn_port;
                                    st.phase = SupervisorPhase::Ready;
                                    st.pid = Some(verified.pid);
                                    st.start_time = Some(verified.start_time);
                                    st.port = Some(respawn_port);
                                    st.base_url = Some(format!("http://127.0.0.1:{respawn_port}"));
                                    st.active_token = None;
                                    st.last_error = None;
                                    Ok(verified.child)
                                } else {
                                    drop(st);
                                    let exited = terminate_verified_pid(
                                        verified.pid,
                                        Some(&verified.start_time),
                                        SHUTDOWN_WAIT_TIMEOUT,
                                    );
                                    let _ = verified.child.wait();
                                    if exited || !is_pid_alive(verified.pid) {
                                        remove_persisted_state_if_pid(&data_root, verified.pid);
                                    }
                                    if let Ok(mut st2) = inner.state.lock() {
                                        if st2.generation == generation || (!st2.desired_running && st2.pid.is_none()) {
                                            st2.host_lock = None;
                                        }
                                    }
                                    break;
                                }
                            } else {
                                let exited = terminate_verified_pid(
                                    verified.pid,
                                    Some(&verified.start_time),
                                    SHUTDOWN_WAIT_TIMEOUT,
                                );
                                let _ = verified.child.wait();
                                if exited || !is_pid_alive(verified.pid) {
                                    remove_persisted_state_if_pid(&data_root, verified.pid);
                                }
                                break;
                            }
                        }
                        Err(err) => {
                            if let Ok(mut st) = inner.state.lock() {
                                if st.generation == generation {
                                    st.phase = SupervisorPhase::Stopped;
                                    st.desired_running = false;
                                    st.pid = None;
                                    st.start_time = None;
                                    st.active_token = None;
                                    st.last_error = Some(err);
                                    st.host_lock = None;
                                }
                            }
                            Err(())
                        }
                    }
                };

                match respawn_result {
                    Ok(next_child) => child = next_child,
                    Err(()) => break,
                }
            }
        });
}

fn assert_verified_sidecar_owner(pid: u32, port: u16, expected_start_time: &str) -> Result<(), String> {
    if expected_start_time.trim().is_empty() {
        return Err("内置核心缺少进程启动身份，拒绝执行凭据操作".to_string());
    }
    if !is_pid_alive(pid) {
        return Err("内置核心进程已退出，已中止凭据操作".to_string());
    }
    if process_start_time(pid).as_deref() != Some(expected_start_time) {
        return Err("内置核心进程启动身份发生变化，已中止凭据操作".to_string());
    }
    if !is_armil_core_process(pid) {
        return Err("目标进程已不是 Armil 内置核心，已中止凭据操作".to_string());
    }
    if !is_pid_listening_on_ipv4_loopback(pid, port) {
        return Err(format!(
            "127.0.0.1:{port} 当前并非由已验证的内置核心 PID {pid} 监听，已中止发送管理员凭据"
        ));
    }
    Ok(())
}

fn verify_owned_running_process(
    desired_running: bool,
    pid: Option<u32>,
    port: Option<u16>,
    expected_start_time: Option<&str>,
) -> Option<HealthSnapshot> {
    if !desired_running {
        return None;
    }
    let pid = pid?;
    let port = port?;
    let start = expected_start_time.filter(|s| !s.trim().is_empty())?;
    if assert_verified_sidecar_owner(pid, port, start).is_err() {
        return None;
    }
    let health = probe_health(port, None).ok()?;
    if health.ok && health.managed_by.as_deref() == Some("sidecar") && health.pid == Some(pid) {
        Some(health)
    } else {
        None
    }
}

fn is_ready_reuse_still_valid(
    terminated: bool,
    current_cancel_epoch: u64,
    my_cancel_epoch: u64,
    phase: SupervisorPhase,
    desired_running: bool,
    current_pid: Option<u32>,
    expected_pid: u32,
) -> bool {
    !terminated
        && current_cancel_epoch == my_cancel_epoch
        && phase == SupervisorPhase::Ready
        && desired_running
        && current_pid == Some(expected_pid)
}

#[cfg(unix)]
fn try_acquire_host_lock(data_root: &Path) -> Result<File, String> {
    use std::os::unix::fs::OpenOptionsExt;
    use std::os::unix::io::AsRawFd;

    extern "C" {
        fn flock(fd: std::os::raw::c_int, operation: std::os::raw::c_int) -> std::os::raw::c_int;
    }
    const LOCK_EX: std::os::raw::c_int = 2;
    const LOCK_NB: std::os::raw::c_int = 4;

    let lock_path = data_root.join(".sidecar-host.lock");
    let mut opts = OpenOptions::new();
    opts.create(true).read(true).write(true).mode(0o600);
    let mut file = opts
        .open(&lock_path)
        .map_err(|e| format!("打开内置核心宿主排他锁失败（{}）：{e}", lock_path.display()))?;
    // SAFETY: `file.as_raw_fd()` 为当前存活文件句柄，Rust Unix OpenOptions 默认附带 O_CLOEXEC 防止子进程继承锁。
    let rc = unsafe { flock(file.as_raw_fd(), LOCK_EX | LOCK_NB) };
    if rc != 0 {
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::WouldBlock {
            return Err(
                "SIDECAR_HOST_BUSY: 另一 Armil 桌面端实例正在托管同一内置核心数据目录"
                    .to_string(),
            );
        }
        return Err(format!("获取内置核心宿主排他锁失败：{err}"));
    }
    let _ = file.set_len(0);
    let _ = write!(file, "{}\n", std::process::id());
    let _ = file.sync_data();
    Ok(file)
}

#[cfg(not(unix))]
fn try_acquire_host_lock(data_root: &Path) -> Result<File, String> {
    let lock_path = data_root.join(".sidecar-host.lock");
    OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(&lock_path)
        .map_err(|e| format!("打开内置核心宿主锁失败（{}）：{e}", lock_path.display()))
}

#[derive(Debug, PartialEq, Eq)]
enum ForeignSupervisorState {
    LiveSameHost,
    ReusedPid,
    Unverified,
}

fn classify_foreign_supervisor_liveness(
    expected_start: Option<&str>,
    actual_start: Option<&str>,
) -> ForeignSupervisorState {
    match expected_start.map(str::trim).filter(|s| !s.is_empty()) {
        Some(expected) => match actual_start.map(str::trim).filter(|s| !s.is_empty()) {
            Some(actual) if actual == expected => ForeignSupervisorState::LiveSameHost,
            Some(_) => ForeignSupervisorState::ReusedPid,
            None => ForeignSupervisorState::Unverified,
        },
        None => ForeignSupervisorState::LiveSameHost,
    }
}

/// 严格校验并回收同 data_dir 的外部残留 Sidecar（P0-02/P1-03/P1-04）：
/// 明确区分 Absent / Reclaimed / Busy / Unverified；若存在活跃宿主、状态文件读取/解析失败、
/// 或无法核验/未能停机的残留进程，绝不覆盖或删除既有 `sidecar-state.json`。
fn reclaim_residual_sidecar(data_root: &Path, expected_data_dir: &Path) -> ResidualCheckOutcome {
    let db_path = canonical_or_original(&expected_data_dir.join("task-center.db"));
    match read_persisted_state(data_root) {
        Err(err) => {
            return ResidualCheckOutcome::Unverified(format!(
                "{err}，已保留原状态文件并中止覆盖"
            ));
        }
        Ok(Some(persisted)) => {
            let expected_dir_str = expected_data_dir.to_string_lossy();
            if persisted.data_dir != expected_dir_str {
                return ResidualCheckOutcome::Unverified(
                    "检测到内置核心状态文件指向其他数据目录，已中止覆盖".to_string(),
                );
            }
            // 1. 跨宿主互斥检查：若记录的原 Supervisor 进程仍存活且启动身份一致或无法核验，严禁抢占或终止其托管中的 Core
            if let Some(sup_pid) = persisted.supervisor_pid {
                if sup_pid != std::process::id() && is_pid_alive(sup_pid) {
                    let actual_sup_start = process_start_time(sup_pid);
                    match classify_foreign_supervisor_liveness(
                        persisted.supervisor_start_time.as_deref(),
                        actual_sup_start.as_deref(),
                    ) {
                        ForeignSupervisorState::LiveSameHost => {
                            return ResidualCheckOutcome::Busy(format!(
                                "SIDECAR_HOST_BUSY: 另一 Armil 桌面端实例（PID {sup_pid}）正在托管同一内置核心数据目录"
                            ));
                        }
                        ForeignSupervisorState::Unverified => {
                            return ResidualCheckOutcome::Unverified(format!(
                                "检测到另一 Armil 宿主进程（PID {sup_pid}）仍在运行但无法核验其启动身份，已保留状态文件并中止接管"
                            ));
                        }
                        ForeignSupervisorState::ReusedPid => {}
                    }
                }
            }

            // 2. 已退出的残留记录：安全清理并复用其端口
            if !is_pid_alive(persisted.pid) {
                remove_persisted_state_if_pid(data_root, persisted.pid);
                return ResidualCheckOutcome::Reclaimed(Some(persisted.port));
            }

            // 3. 核验 PID 启动身份（区分 PID 复用 vs 真实存活残留）
            let Some(actual_start) = process_start_time(persisted.pid) else {
                return ResidualCheckOutcome::Unverified(
                    "检测到残留内置核心进程仍在运行但无法核验启动身份，已保留状态文件并中止覆盖".to_string(),
                );
            };
            if persisted.start_time.trim().is_empty() {
                return ResidualCheckOutcome::Unverified(
                    "残留内置核心状态缺少启动身份，已保留状态文件并中止覆盖".to_string(),
                );
            }
            if actual_start != persisted.start_time {
                // PID 已被系统复用于其他无关进程：清理失效状态文件
                remove_persisted_state_if_pid(data_root, persisted.pid);
                return ResidualCheckOutcome::Absent;
            }

            // 4. 核验进程确实是本 data_dir 的 Core（监听 IPv4 回环端口，或尚未监听/退出途中仍持有 task-center.db）
            let verified_core = is_armil_core_process(persisted.pid)
                && (is_pid_listening_on_ipv4_loopback(persisted.pid, persisted.port)
                    || is_pid_holding_file(persisted.pid, &db_path));
            if !verified_core {
                return ResidualCheckOutcome::Unverified(
                    "检测到残留进程仍在运行但无法核验监听或数据库归属，已保留状态文件并中止覆盖".to_string(),
                );
            }

            // 5. 优雅停机并在确认进程已退出后才清理状态文件，避免遗失恢复依据
            let exited = terminate_verified_pid(
                persisted.pid,
                Some(&persisted.start_time),
                Duration::from_secs(4),
            );
            if !exited && is_pid_alive(persisted.pid) {
                return ResidualCheckOutcome::Busy(format!(
                    "残留内置核心进程（PID {}）未能在超时内退出，已保留状态文件并中止启动",
                    persisted.pid
                ));
            }
            remove_persisted_state_if_pid(data_root, persisted.pid);
            let reclaimed = if wait_for_port_free(persisted.port, Duration::from_secs(3)) {
                Some(persisted.port)
            } else {
                None
            };
            return ResidualCheckOutcome::Reclaimed(reclaimed);
        }
        Ok(None) => {}
    }

    // 兼容旧版 sidecar.pid：严格区分不存在与读取失败/内容损坏，仅在 lsof 交叉证实打开本 data_dir/task-center.db 且为 Core 进程时优雅停机
    let legacy_pid_path = data_root.join("sidecar.pid");
    let raw_pid = match fs::read_to_string(&legacy_pid_path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return ResidualCheckOutcome::Absent,
        Err(e) => {
            return ResidualCheckOutcome::Unverified(format!(
                "读取旧版 sidecar.pid 失败（{}）：{e}，已保留原文件并中止启动",
                legacy_pid_path.display()
            ));
        }
    };
    let Ok(legacy_pid) = raw_pid.trim().parse::<u32>() else {
        return ResidualCheckOutcome::Unverified(format!(
            "旧版 sidecar.pid 内容损坏（{}），已保留原文件并中止覆盖",
            legacy_pid_path.display()
        ));
    };
    if !is_pid_alive(legacy_pid) {
        let _ = fs::remove_file(&legacy_pid_path);
        return ResidualCheckOutcome::Absent;
    }
    if !is_armil_core_process(legacy_pid) || !is_pid_holding_file(legacy_pid, &db_path) {
        return ResidualCheckOutcome::Unverified(
            "检测到旧版 sidecar.pid 对应进程仍在运行但无法核验数据库归属，已中止接管".to_string(),
        );
    }
    let start_time = process_start_time(legacy_pid);
    let exited = terminate_verified_pid(legacy_pid, start_time.as_deref(), Duration::from_secs(4));
    if !exited && is_pid_alive(legacy_pid) {
        return ResidualCheckOutcome::Busy(format!(
            "旧版残留内置核心（PID {legacy_pid}）未能及时退出，已中止启动"
        ));
    }
    let _ = fs::remove_file(&legacy_pid_path);
    ResidualCheckOutcome::Reclaimed(None)
}

fn select_candidate_port(preferred_port: u16, reclaimed_port: Option<u16>) -> Result<u16, String> {
    if is_loopback_port_free(preferred_port) {
        return Ok(preferred_port);
    }
    if let Some(port) = reclaimed_port {
        if port != preferred_port && is_loopback_port_free(port) {
            return Ok(port);
        }
    }
    pick_free_loopback_port()
}

/// 定位随 App 打包的内嵌核心目录；支持 `ARMIL_SIDECAR_CORE_DIR` 覆盖便于自动化验证
pub fn locate_bundled_core(resource_dir: Option<&Path>) -> Option<BundledCorePaths> {
    let root = if let Some(override_dir) = std::env::var_os("ARMIL_SIDECAR_CORE_DIR") {
        let p = PathBuf::from(override_dir);
        if p.as_os_str().is_empty() {
            resource_dir?.join("core")
        } else {
            p
        }
    } else {
        resource_dir?.join("core")
    };

    let node_bin = root.join("bin").join("node");
    let main_js = root.join("dist").join("task-center").join("main.js");
    let token_cli_js = root.join("dist").join("task-center").join("token-cli.js");
    if !node_bin.is_file() || !main_js.is_file() || !token_cli_js.is_file() {
        return None;
    }
    let version = read_bundled_version(&root).unwrap_or_else(|| "1.0.0".to_string());
    Some(BundledCorePaths {
        root,
        node_bin,
        main_js,
        token_cli_js,
        version,
    })
}

fn read_bundled_version(core_root: &Path) -> Option<String> {
    let raw = fs::read_to_string(core_root.join("package.json")).ok()?;
    let json: Value = serde_json::from_str(&raw).ok()?;
    json.get("version")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(ToString::to_string)
}

pub fn resolve_data_root() -> Result<PathBuf, String> {
    let root = if let Some(override_dir) = std::env::var_os("ARMIL_SIDECAR_DATA_ROOT") {
        let p = PathBuf::from(override_dir);
        if !p.as_os_str().is_empty() {
            p
        } else {
            default_data_root()?
        }
    } else {
        default_data_root()?
    };

    ensure_dir_mode(&root, 0o700)?;
    ensure_dir_mode(&root.join("data"), 0o700)?;
    ensure_dir_mode(&root.join("worktrees"), 0o700)?;
    ensure_dir_mode(&root.join("logs"), 0o700)?;
    Ok(root)
}

fn default_data_root() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "未设置 HOME 环境变量，无法确定内置核心数据目录".to_string())?;
    #[cfg(target_os = "macos")]
    {
        Ok(home
            .join("Library")
            .join("Application Support")
            .join("Armil")
            .join("core"))
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(home.join(".armil").join("core"))
    }
}

pub fn ensure_sidecar_config(data_root: &Path) -> Result<(PathBuf, u16), String> {
    let config_path = data_root.join("config.json");
    if !config_path.is_file() {
        let data_dir = canonical_or_original(&data_root.join("data"));
        let worktree_dir = canonical_or_original(&data_root.join("worktrees"));
        let cfg = serde_json::json!({
            "executor": "local",
            "dataDir": data_dir.to_string_lossy(),
            "listen": { "host": "127.0.0.1", "port": DEFAULT_PORT },
            "local": { "worktreeDir": worktree_dir.to_string_lossy() },
            "concurrency": { "global": 6 },
            "projects": [],
            "agents": []
        });
        let content = serde_json::to_string_pretty(&cfg)
            .map_err(|e| format!("序列化内置核心配置失败：{e}"))?;
        write_file_mode(&config_path, format!("{content}\n").as_bytes(), 0o600)?;
    }

    let preferred_port = read_preferred_port(&config_path).unwrap_or(DEFAULT_PORT);
    Ok((config_path, preferred_port))
}

fn read_preferred_port(config_path: &Path) -> Option<u16> {
    let raw = fs::read_to_string(config_path).ok()?;
    let json: Value = serde_json::from_str(&raw).ok()?;
    let port = json.get("listen")?.get("port")?.as_u64()?;
    u16::try_from(port).ok().filter(|&p| p > 0)
}

fn cleanup_stale_ephemeral_files(data_root: &Path) {
    let Ok(entries) = fs::read_dir(data_root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.starts_with(".sidecar-ready-")
            || name_str.starts_with(".bootstrap-token-")
            || name_str.starts_with(".rotate-token-")
            || name_str.starts_with(".armil-secret-")
            || name_str.starts_with(".sidecar-state-")
        {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn is_loopback_port_free(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}

fn wait_for_port_free(port: u16, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if is_loopback_port_free(port) {
            return true;
        }
        thread::sleep(Duration::from_millis(100));
    }
    is_loopback_port_free(port)
}

fn pick_free_loopback_port() -> Result<u16, String> {
    for port in FALLBACK_PORT_START..=FALLBACK_PORT_END {
        if is_loopback_port_free(port) {
            return Ok(port);
        }
    }
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("无法为内置核心分配可用本机回环端口：{e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("读取已分配端口失败：{e}"))?
        .port();
    Ok(port)
}

fn spawn_core_process(
    bundled: &BundledCorePaths,
    data_root: &Path,
    config_path: &Path,
    log_path: &Path,
    port: u16,
    ready_handshake: (&Path, &str),
) -> Result<Child, String> {
    let (stdout_file, stderr_file) = open_core_log(log_path)?;
    let node_dir = bundled.node_bin.parent().unwrap_or(bundled.root.as_path());
    let enriched_path = resolve_enriched_path(node_dir);

    let mut cmd = Command::new(&bundled.node_bin);
    // 显式清除宿主可能遗留的旧引导变量，再按本次协议注入唯一握手路径与 nonce（P1-09）
    cmd.arg(&bundled.main_js)
        .current_dir(data_root)
        .env_remove("ARMIL_BOOTSTRAP_TOKEN_FILE")
        .env_remove("ARMIL_SIDECAR_READY_FILE")
        .env_remove("ARMIL_SIDECAR_INSTANCE_NONCE")
        .env("TASK_CENTER_CONFIG", config_path)
        .env("ARMIL_MANAGED_BY", "sidecar")
        .env("ARMIL_LISTEN_PORT", port.to_string())
        .env("ARMIL_SIDECAR_READY_FILE", ready_handshake.0)
        .env("ARMIL_SIDECAR_INSTANCE_NONCE", ready_handshake.1)
        .env("PATH", enriched_path)
        .stdin(Stdio::null())
        .stdout(Stdio::from(stdout_file))
        .stderr(Stdio::from(stderr_file));

    cmd.spawn()
        .map_err(|e| format!("启动内置核心进程失败（{}）：{e}", bundled.node_bin.display()))
}

fn open_core_log(log_path: &Path) -> Result<(File, File), String> {
    if let Ok(meta) = fs::metadata(log_path) {
        if meta.len() > MAX_LOG_BYTES {
            let prev = log_path.with_extension("log.prev");
            let _ = fs::rename(log_path, prev);
        }
    }
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let stdout_file = opts
        .open(log_path)
        .map_err(|e| format!("打开内置核心日志失败（{}）：{e}", log_path.display()))?;
    let stderr_file = stdout_file
        .try_clone()
        .map_err(|e| format!("复制内置核心日志句柄失败：{e}"))?;
    Ok((stdout_file, stderr_file))
}

fn wait_for_verified_ready(
    child: &mut Child,
    ready_file: &Path,
    expected_nonce: &str,
    expected_port: u16,
    expected_data_dir: &Path,
    log_path: &Path,
    cancel_epoch: &AtomicU64,
    terminated: &AtomicBool,
    my_cancel_epoch: u64,
) -> Result<(ReadyHandshake, HealthSnapshot), String> {
    let expected_pid = child.id();
    let deadline = Instant::now() + STARTUP_WAIT_TIMEOUT;
    let cancelled = || {
        terminated.load(Ordering::SeqCst) || cancel_epoch.load(Ordering::SeqCst) != my_cancel_epoch
    };

    while Instant::now() < deadline {
        if cancelled() {
            return Err("SIDECAR_CANCELLED: 内置核心启动已取消".to_string());
        }
        if let Ok(Some(status)) = child.try_wait() {
            let tail = read_log_tail(log_path, 800);
            return Err(if tail.is_empty() {
                format!("内置核心启动后提前退出（{status}）")
            } else {
                format!("内置核心启动失败（{status}）：{tail}")
            });
        }
        if ready_file.is_file() {
            let raw = fs::read_to_string(ready_file)
                .map_err(|e| format!("读取内置核心就绪握手文件失败：{e}"))?;
            let _ = fs::remove_file(ready_file);
            let handshake: ReadyHandshake = serde_json::from_str(raw.trim())
                .map_err(|e| format!("解析内置核心就绪握手失败：{e}"))?;

            if handshake.nonce != expected_nonce
                || handshake.pid != expected_pid
                || handshake.port != expected_port
                || canonical_or_original(Path::new(&handshake.data_dir)) != *expected_data_dir
            {
                return Err("内置核心实例归属校验失败（nonce/pid/port/dataDir 不匹配）".to_string());
            }

            let startup = StartupProbe {
                deadline,
                cancelled: &cancelled,
            };
            let health = startup.verify_health(expected_port, expected_pid)?;
            return Ok((handshake, health));
        }
        thread::sleep(Duration::from_millis(100));
    }

    let tail = read_log_tail(log_path, 800);
    Err(if tail.is_empty() {
        format!("等待内置核心在 127.0.0.1:{expected_port} 就绪超时")
    } else {
        format!("等待内置核心在 127.0.0.1:{expected_port} 就绪超时：{tail}")
    })
}

/// 严格 401-only 令牌恢复决策纯函数（P1-07）：仅允许 `NoEntry` 或已核验实例返回的 `401 INVALID_TOKEN` 触发轮换
fn decide_token_recovery(
    keychain_res: KeychainReadResult,
    whoami_for_existing: impl FnOnce(&str) -> WhoAmIResult,
) -> TokenRecoveryDecision {
    match keychain_res {
        KeychainReadResult::Found(existing) => match whoami_for_existing(&existing) {
            WhoAmIResult::ValidAdmin(who) => TokenRecoveryDecision::UseExisting(who),
            WhoAmIResult::InvalidAdminToken => TokenRecoveryDecision::Rotate,
            WhoAmIResult::UnexpectedIdentity(msg) => TokenRecoveryDecision::FailPreserveToken(msg),
            WhoAmIResult::TransientError(msg) => TokenRecoveryDecision::FailPreserveToken(format!(
                "验证内置核心凭据超时或暂不可用，已保留原令牌：{msg}"
            )),
        },
        KeychainReadResult::NotFound => TokenRecoveryDecision::Rotate,
        KeychainReadResult::CorruptEmpty => TokenRecoveryDecision::FailPreserveToken(
            "KEYCHAIN_ERROR: 钥匙串中的内置核心凭据为空，已中止自动轮换，请检查钥匙串条目后重试".to_string(),
        ),
        KeychainReadResult::Error(msg) => TokenRecoveryDecision::FailPreserveToken(format!(
            "KEYCHAIN_ERROR: {msg}（已保留原有凭据，请在允许钥匙串访问后重试）"
        )),
    }
}

fn verified_probe_whoami(port: u16, pid: u32, start_time: &str, token: &str) -> WhoAmIResult {
    // 1. 建连前先核验 PID + lstart + IPv4 127.0.0.1 监听归属（P0-02）
    if let Err(err) = assert_verified_sidecar_owner(pid, port, start_time) {
        return WhoAmIResult::TransientError(err);
    }
    // 2. 在已建立到 127.0.0.1:<port> 的 TCP 连接上写入 Bearer 前再次实时复核，将 TOCTOU 窗口缩到最小
    match http_get_loopback_with_check(port, "/api/v1/auth/whoami", Some(token), None, || {
        assert_verified_sidecar_owner(pid, port, start_time)
    }) {
        Ok((status, body)) => classify_whoami_response(status, &body),
        Err(err) => WhoAmIResult::TransientError(err),
    }
}

fn ensure_admin_token(
    bundled: &BundledCorePaths,
    data_root: &Path,
    config_path: &Path,
    port: u16,
    expected_pid: u32,
    expected_start_time: &str,
    bootstrap_token: Option<String>,
) -> Result<(String, WhoAmISnapshot, bool, bool), String> {
    // 1. 首次冷启动由核心经 0600 握手文件刚签发的管理员令牌
    if let Some(token) = bootstrap_token
        .map(|s| s.trim().to_string())
        .filter(|t| !t.is_empty())
    {
        match verified_probe_whoami(port, expected_pid, expected_start_time, &token) {
            WhoAmIResult::ValidAdmin(who) => {
                let saved = save_keychain_token(SIDECAR_KEYCHAIN_ACCOUNT, &token).is_ok();
                return Ok((token, who, true, saved));
            }
            WhoAmIResult::UnexpectedIdentity(msg) | WhoAmIResult::TransientError(msg) => {
                return Err(msg)
            }
            WhoAmIResult::InvalidAdminToken => return Err("内置核心首次令牌未被认可".to_string()),
        }
    }

    // 2. 读取专属钥匙串槽 `sidecar:default`（仅 NotFound 或明确 401 INVALID_TOKEN 允许轮换，P1-07）
    let keychain_res = load_keychain_token(SIDECAR_KEYCHAIN_ACCOUNT);
    let existing_token_copy = match &keychain_res {
        KeychainReadResult::Found(t) => Some(t.clone()),
        _ => None,
    };
    match decide_token_recovery(keychain_res, |tok| {
        verified_probe_whoami(port, expected_pid, expected_start_time, tok)
    }) {
        TokenRecoveryDecision::UseExisting(who) => {
            let tok = existing_token_copy.unwrap_or_default();
            return Ok((tok, who, false, true));
        }
        TokenRecoveryDecision::FailPreserveToken(msg) => return Err(msg),
        TokenRecoveryDecision::Rotate => {}
    }

    // 3. 轮换前与轮换后均强制复核实例与端口监听归属（P0-02）
    assert_verified_sidecar_owner(expected_pid, port, expected_start_time)?;
    let rotated = rotate_sidecar_admin_token(bundled, data_root, config_path)?;
    match verified_probe_whoami(port, expected_pid, expected_start_time, &rotated) {
        WhoAmIResult::ValidAdmin(who) => {
            let saved = save_keychain_token(SIDECAR_KEYCHAIN_ACCOUNT, &rotated).is_ok();
            Ok((rotated, who, true, saved))
        }
        WhoAmIResult::UnexpectedIdentity(msg) | WhoAmIResult::TransientError(msg) => Err(msg),
        WhoAmIResult::InvalidAdminToken => Err("内置核心拒绝了刚轮换的管理员令牌".to_string()),
    }
}

fn rotate_sidecar_admin_token(
    bundled: &BundledCorePaths,
    data_root: &Path,
    config_path: &Path,
) -> Result<String, String> {
    let out_path = data_root.join(format!(
        ".rotate-token-{}-{}.tmp",
        std::process::id(),
        now_nanos()
    ));
    let _guard = TempFileGuard(out_path.clone());

    let output = Command::new(&bundled.node_bin)
        .arg(&bundled.token_cli_js)
        .args(["rotate", "--output-file"])
        .arg(&out_path)
        .current_dir(data_root)
        .env_remove("ARMIL_BOOTSTRAP_TOKEN_FILE")
        .env_remove("ARMIL_SIDECAR_READY_FILE")
        .env_remove("ARMIL_SIDECAR_INSTANCE_NONCE")
        .env("TASK_CENTER_CONFIG", config_path)
        .env("ARMIL_MANAGED_BY", "sidecar")
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("执行内置令牌自愈失败：{e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(format!(
            "内置核心管理员令牌轮换失败（{}）",
            if stderr.is_empty() {
                output.status.to_string()
            } else {
                stderr
            }
        ));
    }

    read_and_remove_token_file(&out_path)
        .filter(|t| !t.is_empty())
        .ok_or_else(|| "内置核心未能产出轮换后的管理员令牌".to_string())
}

fn read_and_remove_token_file(path: &Path) -> Option<String> {
    let content = fs::read_to_string(path).ok();
    let _ = fs::remove_file(path);
    content
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn load_keychain_token(account: &str) -> KeychainReadResult {
    let entry = match keyring::Entry::new(super::KEYCHAIN_SERVICE, account) {
        Ok(e) => e,
        Err(e) => return KeychainReadResult::Error(format!("打开钥匙串失败：{e}")),
    };
    match entry.get_password() {
        Ok(token) => {
            let trimmed = token.trim();
            if trimmed.is_empty() {
                KeychainReadResult::CorruptEmpty
            } else {
                KeychainReadResult::Found(trimmed.to_string())
            }
        }
        Err(keyring::Error::NoEntry) => KeychainReadResult::NotFound,
        Err(e) => KeychainReadResult::Error(format!("读取钥匙串失败：{e}")),
    }
}

fn save_keychain_token(account: &str, token: &str) -> Result<(), String> {
    let entry = keyring::Entry::new(super::KEYCHAIN_SERVICE, account)
        .map_err(|e| format!("打开钥匙串失败：{e}"))?;
    entry
        .set_password(token)
        .map_err(|e| format!("写入钥匙串失败：{e}"))
}

fn delete_keychain_token(account: &str) -> Result<(), String> {
    let entry = keyring::Entry::new(super::KEYCHAIN_SERVICE, account)
        .map_err(|e| format!("打开钥匙串失败：{e}"))?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("删除钥匙串条目失败：{e}")),
    }
}

struct StartupProbe<'a> {
    deadline: Instant,
    cancelled: &'a dyn Fn() -> bool,
}

impl StartupProbe<'_> {
    fn verify_health(&self, port: u16, expected_pid: u32) -> Result<HealthSnapshot, String> {
        let health = probe_health(port, Some(self))?;
        if !health.ok
            || health.managed_by.as_deref() != Some("sidecar")
            || health.pid != Some(expected_pid)
        {
            return Err(format!(
                "127.0.0.1:{port} 的健康探针 PID 与新启动的内置核心不匹配，已中止连接"
            ));
        }
        Ok(health)
    }

    fn remaining(&self) -> Result<Duration, String> {
        if (self.cancelled)() {
            return Err("SIDECAR_CANCELLED: 内置核心启动已取消".to_string());
        }
        let left = self.deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err("等待内置核心 /api/v1/health 响应超时".to_string());
        }
        Ok(left)
    }
}

fn probe_health(port: u16, startup: Option<&StartupProbe<'_>>) -> Result<HealthSnapshot, String> {
    let (status, body) =
        http_get_loopback_with_check(port, "/api/v1/health", None, startup, || Ok(()))?;
    if status != 200 {
        return Err(format!("/api/v1/health 返回 HTTP {status}"));
    }
    let json: Value =
        serde_json::from_str(&body).map_err(|e| format!("解析 /api/v1/health JSON 失败：{e}"))?;
    let runtime = json.get("runtime");
    Ok(HealthSnapshot {
        ok: json.get("ok").and_then(Value::as_bool).unwrap_or(false),
        host_id: json
            .get("hostId")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        core_version: runtime
            .and_then(|r| r.get("coreVersion"))
            .and_then(Value::as_str)
            .map(ToString::to_string),
        pid: runtime
            .and_then(|r| r.get("pid"))
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok()),
        managed_by: runtime
            .and_then(|r| r.get("managedBy"))
            .and_then(Value::as_str)
            .map(ToString::to_string),
    })
}

fn classify_whoami_response(status: u16, body: &str) -> WhoAmIResult {
    if status == 401 {
        if let Ok(json) = serde_json::from_str::<Value>(body) {
            // 严格仅认可 INVALID_TOKEN 触发管理员令牌自愈（绝不把 DEVICE_TOKEN_REVOKED 或缺码 401 误判为管理员失效，P1-07）
            if json.get("code").and_then(Value::as_str) == Some("INVALID_TOKEN") {
                return WhoAmIResult::InvalidAdminToken;
            }
        }
        return WhoAmIResult::TransientError("401 响应不是核心 INVALID_TOKEN 错误码".to_string());
    }
    if status != 200 {
        return WhoAmIResult::TransientError(format!("/api/v1/auth/whoami 返回 HTTP {status}"));
    }
    let json: Value = match serde_json::from_str(body) {
        Ok(v) => v,
        Err(e) => {
            return WhoAmIResult::TransientError(format!("解析 /api/v1/auth/whoami JSON 失败：{e}"))
        }
    };
    let snap = WhoAmISnapshot {
        kind: json
            .get("kind")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        host_id: json
            .get("hostId")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        host_name: json
            .get("hostName")
            .and_then(Value::as_str)
            .map(ToString::to_string),
    };
    if snap.kind.as_deref() == Some("admin") {
        WhoAmIResult::ValidAdmin(snap)
    } else {
        WhoAmIResult::UnexpectedIdentity(format!(
            "内置核心 /auth/whoami 返回了非管理员身份（kind={:?}），已中止自动轮换",
            snap.kind
        ))
    }
}

/// 零第三方依赖本机回环 HTTP/1.1 GET（支持 Content-Length 与 chunked）
fn http_get_loopback_with_check(
    port: u16,
    path: &str,
    bearer: Option<&str>,
    startup: Option<&StartupProbe<'_>>,
    pre_write_check: impl FnOnce() -> Result<(), String>,
) -> Result<(u16, String), String> {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let limit = |timeout: Duration| match startup {
        Some(wait) => wait.remaining().map(|left| left.min(timeout)),
        None => Ok(timeout),
    };
    let mut stream = TcpStream::connect_timeout(&addr, limit(Duration::from_millis(800))?)
        .map_err(|e| format!("连接 127.0.0.1:{port} 失败：{e}"))?;
    if stream.peer_addr().ok() != Some(addr) {
        return Err(format!("TCP 对端地址非预期的 127.0.0.1:{port}"));
    }
    stream
        .set_write_timeout(Some(limit(Duration::from_secs(1))?))
        .map_err(|e| format!("设置 HTTP 写入超时失败：{e}"))?;

    // 已建连且写入任何请求头/Bearer 前执行最后一次进程与 IPv4 监听归属复核（P0-02）
    pre_write_check()?;

    let mut req = format!(
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\nConnection: close\r\n"
    );
    if let Some(token) = bearer {
        req.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    req.push_str("\r\n");
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("发送 HTTP 请求失败：{e}"))?;

    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    // 启动期间分段等待同一响应，保留已读字节；既不重发请求，也不阻塞切机或退出。
    let read_slice = if startup.is_some() {
        Duration::from_millis(250)
    } else {
        Duration::from_secs(3)
    };
    loop {
        stream
            .set_read_timeout(Some(limit(read_slice)?))
            .map_err(|e| format!("设置 HTTP 读取超时失败：{e}"))?;
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if raw.len() + n > 256 * 1024 {
                    return Err("本机核心响应过大".to_string());
                }
                raw.extend_from_slice(&buf[..n]);
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) if startup.is_some() && matches!(
                e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
            ) => continue,
            Err(e) => return Err(format!("读取 HTTP 响应失败：{e}")),
        }
    }

    if let Some(wait) = startup {
        wait.remaining()?;
    }
    parse_http_response(&raw)
}

fn parse_http_response(raw: &[u8]) -> Result<(u16, String), String> {
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "无效的 HTTP 响应头".to_string())?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let mut lines = head.lines();
    let status_line = lines.next().ok_or_else(|| "缺少 HTTP 状态行".to_string())?;
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| format!("无法解析 HTTP 状态码：{status_line}"))?;

    let is_chunked = lines.any(|line| {
        let lower = line.to_ascii_lowercase();
        lower.starts_with("transfer-encoding:") && lower.contains("chunked")
    });
    let body_bytes = &raw[split + 4..];
    let decoded = if is_chunked {
        decode_chunked_body(body_bytes)?
    } else {
        body_bytes.to_vec()
    };
    Ok((status, String::from_utf8_lossy(&decoded).into_owned()))
}

fn decode_chunked_body(input: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut idx = 0;
    while idx < input.len() {
        let Some(crlf_rel) = input[idx..].windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let size_line = String::from_utf8_lossy(&input[idx..idx + crlf_rel]);
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_hex, 16)
            .map_err(|_| format!("无效的 chunk 长度：{size_hex}"))?;
        idx += crlf_rel + 2;
        if size == 0 {
            break;
        }
        if idx + size > input.len() {
            return Err("chunk 响应截断".to_string());
        }
        out.extend_from_slice(&input[idx..idx + size]);
        idx += size;
        if idx + 2 <= input.len() && &input[idx..idx + 2] == b"\r\n" {
            idx += 2;
        }
    }
    Ok(out)
}

/// 富化 macOS GUI App 启动时的最小 PATH：补齐用户登录 Shell PATH + 常用路径，并把内嵌 node 目录放在末尾兜底
pub fn resolve_enriched_path(bundled_node_dir: &Path) -> String {
    let base = ENRICHED_PATH_CACHE.get_or_init(capture_login_shell_path);
    compose_enriched_path(base, bundled_node_dir, std::env::var_os("HOME").as_deref())
}

const SHELL_PATH_BEGIN: &str = "__ARMIL_PATH_BEGIN__";
const SHELL_PATH_END: &str = "__ARMIL_PATH_END__";

fn extract_delimited_path(raw: &str) -> Option<String> {
    let start = raw.find(SHELL_PATH_BEGIN)? + SHELL_PATH_BEGIN.len();
    let tail = &raw[start..];
    let end = tail.find(SHELL_PATH_END)?;
    let extracted = tail[..end].trim();
    if extracted.is_empty() {
        None
    } else {
        Some(extracted.to_string())
    }
}

fn normalize_path_segment(seg: &str) -> Option<String> {
    let trimmed = seg.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.contains("fnm_multishells") {
        let resolved = fs::canonicalize(trimmed).ok()?;
        let resolved_str = resolved.to_string_lossy().into_owned();
        if resolved_str.contains("fnm_multishells") {
            return None;
        }
        return Some(resolved_str);
    }
    Some(trimmed.to_string())
}

fn capture_login_shell_path() -> String {
    let current = std::env::var("PATH").unwrap_or_default();
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| !s.trim().is_empty() && Path::new(s).is_file())
        .unwrap_or_else(|| "/bin/zsh".to_string());

    let mut child = match Command::new(shell)
        .args([
            "-lc",
            "printf '__ARMIL_PATH_BEGIN__%s__ARMIL_PATH_END__' \"$PATH\"",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(c) => c,
        Err(_) => return current,
    };

    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if status.success() {
                    let mut buf = String::new();
                    if let Some(mut out) = child.stdout.take() {
                        let _ = out.read_to_string(&mut buf);
                    }
                    if let Some(extracted) = extract_delimited_path(&buf) {
                        return extracted;
                    }
                }
                return current;
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return current;
                }
                thread::sleep(Duration::from_millis(25));
            }
            Err(_) => return current,
        }
    }
}

fn compose_enriched_path(
    shell_path: &str,
    bundled_node_dir: &Path,
    home: Option<&std::ffi::OsStr>,
) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut push_unique = |item: String| {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            return;
        }
        if !parts.iter().any(|p| p == trimmed) {
            parts.push(trimmed.to_string());
        }
    };

    for seg in shell_path.split(':') {
        if let Some(norm) = normalize_path_segment(seg) {
            push_unique(norm);
        }
    }
    if let Some(h) = home.and_then(|v| v.to_str()).filter(|s| !s.is_empty()) {
        push_unique(format!("{h}/.local/bin"));
        // 静态版本/包管理器默认目录（仅当真实存在时追加，避免污染 PATH；解决 -lc 跳过 ~/.zshrc 的盲区）
        let optional_toolchain_dirs = [
            format!("{h}/Library/Application Support/fnm/aliases/default/bin"),
            format!("{h}/.local/share/fnm/aliases/default/bin"),
            format!("{h}/.fnm/aliases/default/bin"),
            format!("{h}/.volta/bin"),
            format!("{h}/.local/share/mise/shims"),
            format!("{h}/.asdf/shims"),
            format!("{h}/.nodenv/shims"),
            format!("{h}/.proto/shims"),
            format!("{h}/.proto/bin"),
            format!("{h}/.pyenv/shims"),
            format!("{h}/.npm-global/bin"),
            format!("{h}/Library/pnpm"),
            format!("{h}/.local/share/pnpm"),
            format!("{h}/.yarn/bin"),
            format!("{h}/.bun/bin"),
            format!("{h}/.deno/bin"),
            format!("{h}/go/bin"),
        ];
        for candidate in optional_toolchain_dirs {
            let p = Path::new(&candidate);
            if p.is_dir() {
                if let Ok(resolved) = fs::canonicalize(p) {
                    push_unique(resolved.to_string_lossy().into_owned());
                } else {
                    push_unique(candidate);
                }
            }
        }
        push_unique(format!("{h}/.cargo/bin"));
    }
    for std_dir in [
        "/opt/homebrew/bin",
        "/opt/homebrew/sbin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
    ] {
        push_unique(std_dir.to_string());
    }
    let node_dir_str = bundled_node_dir.to_string_lossy().into_owned();
    parts.retain(|p| p != &node_dir_str);
    if !node_dir_str.is_empty() {
        parts.push(node_dir_str);
    }
    parts.join(":")
}

fn persisted_state_path(data_root: &Path) -> PathBuf {
    data_root.join("sidecar-state.json")
}

fn write_persisted_state(data_root: &Path, state: &PersistedSidecarState) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(state)
        .map_err(|e| format!("序列化内置核心状态文件失败：{e}"))?;
    let tmp = data_root.join(format!(
        ".sidecar-state-{}-{}.tmp",
        std::process::id(),
        now_nanos()
    ));
    let _guard = TempFileGuard(tmp.clone());
    write_file_mode(&tmp, &bytes, 0o600)?;
    fs::rename(&tmp, persisted_state_path(data_root))
        .map_err(|e| format!("原子落盘 sidecar-state.json 失败：{e}"))?;
    Ok(())
}

fn read_persisted_state(data_root: &Path) -> Result<Option<PersistedSidecarState>, String> {
    let path = persisted_state_path(data_root);
    let raw = match fs::read_to_string(&path) {
        Ok(content) => content,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("读取内置核心状态文件失败（{}）：{e}", path.display())),
    };
    let parsed = serde_json::from_str::<PersistedSidecarState>(&raw)
        .map_err(|e| format!("内置核心状态文件损坏或格式无效（{}）：{e}", path.display()))?;
    Ok(Some(parsed))
}

fn remove_persisted_state_if_pid(data_root: &Path, pid: u32) {
    if let Ok(Some(existing)) = read_persisted_state(data_root) {
        if existing.pid == pid {
            let _ = fs::remove_file(persisted_state_path(data_root));
        }
    }
}

fn generate_random_nonce() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    let mut f = File::open("/dev/urandom").map_err(|e| format!("读取系统随机源失败：{e}"))?;
    f.read_exact(&mut bytes)
        .map_err(|e| format!("生成随机实例标识失败：{e}"))?;
    let mut hex = String::with_capacity(32);
    for b in bytes {
        hex.push_str(&format!("{b:02x}"));
    }
    Ok(hex)
}

fn canonical_or_original(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    Command::new("/bin/kill")
        .args(["-0", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

fn process_start_time(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    Command::new("/bin/ps")
        .args(["-p", &pid.to_string(), "-o", "lstart="])
        .stdin(Stdio::null())
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
}

fn is_armil_core_process(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    Command::new("/bin/ps")
        .args(["-p", &pid.to_string(), "-o", "args="])
        .stdin(Stdio::null())
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| {
            let line = String::from_utf8_lossy(&o.stdout);
            line.contains("task-center/main.js") || line.contains("task-center/main.ts")
        })
        .unwrap_or(false)
}

fn lsof_binary() -> &'static str {
    if Path::new("/usr/sbin/lsof").is_file() {
        "/usr/sbin/lsof"
    } else {
        "lsof"
    }
}

/// 精确核验 `lsof -Fn` 输出中该进程正在 IPv4 回环 `127.0.0.1:<port>` 监听（拒绝 IPv6 `[::1]` 或通配 `*`，P0-02）
fn parse_lsof_ipv4_loopback_listen(stdout: &str, port: u16) -> bool {
    let expected = format!("n127.0.0.1:{port}");
    stdout.lines().any(|line| line.trim() == expected)
}

fn is_pid_listening_on_ipv4_loopback(pid: u32, port: u16) -> bool {
    if pid == 0 || port == 0 {
        return false;
    }
    Command::new(lsof_binary())
        .args([
            "-nP",
            "-Fn",
            "-a",
            "-p",
            &pid.to_string(),
            &format!("-i4TCP:{port}"),
            "-sTCP:LISTEN",
        ])
        .stdin(Stdio::null())
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| parse_lsof_ipv4_loopback_listen(&String::from_utf8_lossy(&o.stdout), port))
        .unwrap_or(false)
}

fn is_pid_holding_file(pid: u32, target_file: &Path) -> bool {
    if pid == 0 || !target_file.exists() {
        return false;
    }
    let Some(target_str) = target_file.to_str() else {
        return false;
    };
    Command::new(lsof_binary())
        .args(["-Fn", "-p", &pid.to_string()])
        .stdin(Stdio::null())
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| {
            let text = String::from_utf8_lossy(&o.stdout);
            text.lines().any(|line| {
                line.strip_prefix('n')
                    .map(|p| p == target_str)
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false)
}

/// 停机前二次核验进程启动身份与命令行，防止 PID 复用导致误杀其他进程（P1-05）
fn terminate_verified_pid(pid: u32, expected_start_time: Option<&str>, timeout: Duration) -> bool {
    if !is_pid_alive(pid) {
        return true;
    }
    if let Some(expected) = expected_start_time.filter(|s| !s.is_empty()) {
        if process_start_time(pid).as_deref() != Some(expected) {
            return false;
        }
    }
    if !is_armil_core_process(pid) {
        return false;
    }
    let _ = Command::new("/bin/kill")
        .args(["-TERM", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();

    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if !is_pid_alive(pid) {
            return true;
        }
        thread::sleep(Duration::from_millis(80));
    }
    if is_pid_alive(pid) {
        if let Some(expected) = expected_start_time.filter(|s| !s.is_empty()) {
            if process_start_time(pid).as_deref() != Some(expected) {
                return false;
            }
        }
        if !is_armil_core_process(pid) {
            return false;
        }
        let _ = Command::new("/bin/kill")
            .args(["-KILL", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        thread::sleep(Duration::from_millis(100));
    }
    !is_pid_alive(pid)
}

fn read_log_tail(log_path: &Path, max_chars: usize) -> String {
    let Ok(text) = fs::read_to_string(log_path) else {
        return String::new();
    };
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lines: Vec<&str> = trimmed.lines().rev().take(8).collect();
    let joined = lines.into_iter().rev().collect::<Vec<_>>().join(" | ");
    if joined.chars().count() <= max_chars {
        joined
    } else {
        joined
            .chars()
            .rev()
            .take(max_chars)
            .collect::<String>()
            .chars()
            .rev()
            .collect()
    }
}

fn ensure_dir_mode(dir: &Path, mode: u32) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("创建目录失败（{}）：{e}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(mode));
    }
    Ok(())
}

fn write_file_mode(path: &Path, bytes: &[u8], mode: u32) -> Result<(), String> {
    let mut opts = OpenOptions::new();
    opts.create(true).write(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(mode);
    }
    let mut file = opts
        .open(path)
        .map_err(|e| format!("写入文件失败（{}）：{e}", path.display()))?;
    file.write_all(bytes)
        .map_err(|e| format!("写入文件内容失败（{}）：{e}", path.display()))?;
    let _ = file.sync_all();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(mode));
    }
    Ok(())
}

fn now_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;

    #[test]
    fn ensure_sidecar_config_writes_absolute_local_cockpit_defaults() {
        let root = std::env::temp_dir().join(format!(
            "armil-sidecar-cfg-{}-{}",
            std::process::id(),
            now_nanos()
        ));
        ensure_dir_mode(&root, 0o700).unwrap();

        let (cfg_path, port) = ensure_sidecar_config(&root).unwrap();
        assert_eq!(port, DEFAULT_PORT);
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&cfg_path).unwrap()).unwrap();
        assert_eq!(parsed["executor"], "local");
        assert_eq!(parsed["listen"]["host"], "127.0.0.1");
        assert_eq!(parsed["listen"]["port"], DEFAULT_PORT);
        assert!(Path::new(parsed["dataDir"].as_str().unwrap()).is_absolute());
        assert!(Path::new(parsed["local"]["worktreeDir"].as_str().unwrap()).is_absolute());

        let custom = serde_json::json!({
            "executor": "local",
            "dataDir": root.join("data").to_string_lossy(),
            "listen": { "host": "127.0.0.1", "port": 18420 },
            "projects": [],
            "agents": []
        });
        fs::write(&cfg_path, serde_json::to_string(&custom).unwrap()).unwrap();
        let (_, port2) = ensure_sidecar_config(&root).unwrap();
        assert_eq!(port2, 18420);

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn compose_enriched_path_keeps_user_bins_first_and_bundled_node_as_fallback() {
        let bundled = Path::new("/Applications/Armil.app/Contents/Resources/core/bin");
        let combined = compose_enriched_path(
            "/Users/test/.nvm/bin:/opt/homebrew/bin:/usr/bin",
            bundled,
            Some(OsStr::new("/Users/test")),
        );
        let items: Vec<&str> = combined.split(':').collect();
        assert_eq!(items.first().copied(), Some("/Users/test/.nvm/bin"));
        assert!(items.contains(&"/opt/homebrew/bin"));
        assert!(items.contains(&"/Users/test/.local/bin"));
        assert_eq!(
            items.last().copied(),
            Some("/Applications/Armil.app/Contents/Resources/core/bin")
        );
    }

    #[test]
    fn extract_delimited_path_ignores_profile_banners() {
        let raw = "Welcome to zsh!\n__ARMIL_PATH_BEGIN__/opt/homebrew/bin:/usr/bin__ARMIL_PATH_END__\nbye\n";
        assert_eq!(
            extract_delimited_path(raw).as_deref(),
            Some("/opt/homebrew/bin:/usr/bin")
        );
        assert_eq!(extract_delimited_path("no markers here"), None);
    }

    #[test]
    fn compose_enriched_path_discovers_fnm_mise_pnpm_and_normalizes_multishells() {
        let root = std::env::temp_dir().join(format!(
            "armil-enriched-path-{}-{}",
            std::process::id(),
            now_nanos()
        ));
        let fnm_v22_bin = root
            .join("Library")
            .join("Application Support")
            .join("fnm")
            .join("node-versions")
            .join("v22.14.0")
            .join("installation")
            .join("bin");
        let fnm_aliases = root
            .join("Library")
            .join("Application Support")
            .join("fnm")
            .join("aliases");
        let mise_shims = root.join(".local").join("share").join("mise").join("shims");
        let pnpm_dir = root.join("Library").join("pnpm");
        let multishell_root = root.join("fnm_multishells");
        fs::create_dir_all(&fnm_v22_bin).unwrap();
        fs::create_dir_all(&fnm_aliases).unwrap();
        fs::create_dir_all(&mise_shims).unwrap();
        fs::create_dir_all(&pnpm_dir).unwrap();
        fs::create_dir_all(&multishell_root).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let install_dir = fnm_v22_bin.parent().unwrap();
            symlink(install_dir, fnm_aliases.join("default")).unwrap();
            symlink(install_dir, multishell_root.join("999_1700000000")).unwrap();
        }

        let multishell_bin = multishell_root.join("999_1700000000").join("bin");
        let bundled = Path::new("/Applications/Armil.app/Contents/Resources/core/bin");
        let combined = compose_enriched_path(
            &format!("{}:/usr/bin", multishell_bin.display()),
            bundled,
            Some(root.as_os_str()),
        );
        let items: Vec<&str> = combined.split(':').collect();
        let canonical_fnm_bin = fs::canonicalize(&fnm_v22_bin)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let canonical_mise = fs::canonicalize(&mise_shims)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let canonical_pnpm = fs::canonicalize(&pnpm_dir)
            .unwrap()
            .to_string_lossy()
            .into_owned();

        assert!(
            !items.iter().any(|s| s.contains("fnm_multishells")),
            "ephemeral fnm_multishells path must be resolved away: {combined}"
        );
        assert_eq!(items.first().copied(), Some(canonical_fnm_bin.as_str()));
        assert!(items.contains(&canonical_mise.as_str()));
        assert!(items.contains(&canonical_pnpm.as_str()));
        assert_eq!(
            items.last().copied(),
            Some("/Applications/Armil.app/Contents/Resources/core/bin")
        );

        let _ = fs::remove_dir_all(root);
    }

    fn startup_with_test_health(delay: Duration, reported_pid: u32) -> Result<HealthSnapshot, String> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            use std::io::{BufRead, BufReader};
            let (mut socket, _) = listener.accept().unwrap();
            drop(listener);
            socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut lines = BufReader::new(&socket).lines();
            assert_eq!(lines.next().unwrap().unwrap(), "GET /api/v1/health HTTP/1.1");
            for line in lines {
                let header = line.unwrap();
                if header.is_empty() {
                    break;
                }
                assert!(!header.starts_with("Authorization:"));
            }
            let body = serde_json::json!({
                "ok": true, "runtime": {"managedBy": "sidecar", "pid": reported_pid}
            });
            write!(socket, "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n").unwrap();
            thread::sleep(delay);
            write!(socket, "{body}").unwrap();
        });
        let startup = StartupProbe {
            deadline: Instant::now() + Duration::from_secs(8),
            cancelled: &|| false,
        };
        let result = startup.verify_health(port, 42);
        server.join().unwrap();
        result
    }

    #[test]
    fn startup_waits_for_slow_health_on_the_original_connection() {
        // 响应头与正文之间超过常规 3 秒读超时，仍在启动总预算内。
        let health = startup_with_test_health(Duration::from_millis(3500), 42).unwrap();
        assert_eq!(health.pid, Some(42));
    }

    #[test]
    fn startup_rejects_wrong_health_pid_without_retry() {
        let error = startup_with_test_health(Duration::ZERO, 43).unwrap_err();
        assert!(error.contains("健康探针 PID"), "{error}");
    }

    #[test]
    fn stalled_startup_health_observes_deadline_and_cancellation() {
        // 只监听、不响应；让已建连的读取跨过至少一个等待分片。
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let deadline = Instant::now() + Duration::from_millis(400);
        let startup = StartupProbe { deadline, cancelled: &|| false };
        let error = probe_health(port, Some(&startup)).unwrap_err();
        assert!(error.contains("/api/v1/health 响应超时"), "{error}");
        assert!(Instant::now() >= deadline);

        let start = Instant::now();
        let startup = StartupProbe {
            deadline: start + Duration::from_secs(5),
            cancelled: &|| start.elapsed() >= Duration::from_millis(100),
        };
        let error = probe_health(port, Some(&startup)).unwrap_err();
        assert!(error.contains("SIDECAR_CANCELLED"), "{error}");
        assert!(start.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn parse_http_response_handles_plain_and_chunked_bodies() {
        let plain = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"ok\":true}";
        let (s1, b1) = parse_http_response(plain).unwrap();
        assert_eq!(s1, 200);
        assert_eq!(b1, "{\"ok\":true}");

        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n{\"ok\":t\r\n4\r\nrue}\r\n0\r\n\r\n";
        let (s2, b2) = parse_http_response(chunked).unwrap();
        assert_eq!(s2, 200);
        assert_eq!(b2, "{\"ok\":true}");
    }

    #[test]
    fn locate_bundled_core_requires_node_main_and_token_cli() {
        let root = std::env::temp_dir().join(format!(
            "armil-sidecar-res-{}-{}",
            std::process::id(),
            now_nanos()
        ));
        let core = root.join("core");
        fs::create_dir_all(core.join("bin")).unwrap();
        fs::create_dir_all(core.join("dist").join("task-center")).unwrap();
        assert!(locate_bundled_core(Some(&root)).is_none());

        fs::write(core.join("bin").join("node"), b"stub").unwrap();
        fs::write(core.join("dist").join("task-center").join("main.js"), b"").unwrap();
        fs::write(core.join("dist").join("task-center").join("token-cli.js"), b"").unwrap();
        fs::write(core.join("package.json"), r#"{"version":"1.0.0"}"#).unwrap();

        let found = locate_bundled_core(Some(&root)).expect("should locate bundled core");
        assert_eq!(found.version, "1.0.0");

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn persisted_state_cleanup_only_removes_matching_pid_and_cleans_stale_ephemerals() {
        let root = std::env::temp_dir().join(format!(
            "armil-sidecar-state-{}-{}",
            std::process::id(),
            now_nanos()
        ));
        ensure_dir_mode(&root, 0o700).unwrap();

        let state = PersistedSidecarState {
            pid: 999_999,
            port: 17420,
            start_time: "Fri Dec 18 10:00:00 2026".to_string(),
            data_dir: root.join("data").to_string_lossy().into_owned(),
            core_version: "1.0.0".to_string(),
            nonce: generate_random_nonce().unwrap(),
            supervisor_pid: Some(std::process::id()),
            supervisor_start_time: process_start_time(std::process::id()),
        };
        assert_eq!(state.nonce.len(), 32);
        write_persisted_state(&root, &state).unwrap();
        assert_eq!(read_persisted_state(&root).unwrap().unwrap().port, 17420);

        remove_persisted_state_if_pid(&root, 123_456);
        assert!(persisted_state_path(&root).is_file());
        remove_persisted_state_if_pid(&root, 999_999);
        assert!(!persisted_state_path(&root).is_file());

        fs::write(root.join(".sidecar-ready-old.tmp"), b"{}").unwrap();
        fs::write(root.join(".bootstrap-token-old.tmp"), b"tok").unwrap();
        fs::write(root.join(".rotate-token-old.tmp"), b"tok").unwrap();
        fs::write(root.join("config.json"), b"{}").unwrap();
        cleanup_stale_ephemeral_files(&root);
        assert!(!root.join(".sidecar-ready-old.tmp").exists());
        assert!(!root.join(".bootstrap-token-old.tmp").exists());
        assert!(!root.join(".rotate-token-old.tmp").exists());
        assert!(root.join("config.json").exists());

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn shutdown_without_start_does_not_create_data_root() {
        let sup = CoreSupervisor::new(None);
        sup.shutdown();
        let st = sup.status();
        assert!(!st.running);
        assert!(st.data_dir.is_none());
    }

    #[test]
    fn p1_07_strict_401_only_recovery_matrix_never_rotates_on_transient_or_ambiguous_errors() {
        // 1. 分类器：仅 401 + INVALID_TOKEN 归为 InvalidAdminToken
        assert_eq!(
            classify_whoami_response(401, r#"{"code":"INVALID_TOKEN"}"#),
            WhoAmIResult::InvalidAdminToken
        );
        assert!(matches!(
            classify_whoami_response(401, r#"{"code":"DEVICE_TOKEN_REVOKED"}"#),
            WhoAmIResult::TransientError(_)
        ));
        assert!(matches!(
            classify_whoami_response(401, r#"{"error":"proxy"}"#),
            WhoAmIResult::TransientError(_)
        ));
        assert!(matches!(
            classify_whoami_response(503, "busy"),
            WhoAmIResult::TransientError(_)
        ));
        assert!(matches!(
            classify_whoami_response(200, r#"{"kind":"device"}"#),
            WhoAmIResult::UnexpectedIdentity(_)
        ));
        assert!(matches!(
            classify_whoami_response(200, r#"{}"#),
            WhoAmIResult::UnexpectedIdentity(_)
        ));
        assert!(matches!(
            classify_whoami_response(200, r#"{"kind":"admin","hostId":"host_1"}"#),
            WhoAmIResult::ValidAdmin(_)
        ));

        // 2. 决策矩阵：仅 NotFound 与 Found + InvalidAdminToken 触发轮换
        assert_eq!(
            decide_token_recovery(KeychainReadResult::NotFound, |_| unreachable!()),
            TokenRecoveryDecision::Rotate
        );
        assert_eq!(
            decide_token_recovery(KeychainReadResult::Found("aos_old".into()), |_| {
                WhoAmIResult::InvalidAdminToken
            }),
            TokenRecoveryDecision::Rotate
        );
        assert!(matches!(
            decide_token_recovery(KeychainReadResult::CorruptEmpty, |_| unreachable!()),
            TokenRecoveryDecision::FailPreserveToken(_)
        ));
        assert!(matches!(
            decide_token_recovery(KeychainReadResult::Error("denied".into()), |_| unreachable!()),
            TokenRecoveryDecision::FailPreserveToken(_)
        ));
        assert!(matches!(
            decide_token_recovery(KeychainReadResult::Found("aos_ok".into()), |_| {
                WhoAmIResult::TransientError("timeout".into())
            }),
            TokenRecoveryDecision::FailPreserveToken(_)
        ));
        assert!(matches!(
            decide_token_recovery(KeychainReadResult::Found("aos_ok".into()), |_| {
                WhoAmIResult::UnexpectedIdentity("device".into())
            }),
            TokenRecoveryDecision::FailPreserveToken(_)
        ));
    }

    #[test]
    fn p0_02_ipv4_loopback_lsof_parser_rejects_ipv6_and_wildcard_and_requires_start_time() {
        assert!(parse_lsof_ipv4_loopback_listen("p1234\nf12\nn127.0.0.1:7420\n", 7420));
        assert!(!parse_lsof_ipv4_loopback_listen("p1234\nf12\nn[::1]:7420\n", 7420));
        assert!(!parse_lsof_ipv4_loopback_listen("p1234\nf12\nn*:7420\n", 7420));
        assert!(!parse_lsof_ipv4_loopback_listen("p1234\nf12\nn0.0.0.0:7420\n", 7420));
        assert!(!parse_lsof_ipv4_loopback_listen("p1234\nf12\nn127.0.0.1:17420\n", 7420));
        // P0-02：空 start_time 绝不降级放行
        let err = assert_verified_sidecar_owner(std::process::id(), 7420, "").unwrap_err();
        assert!(err.contains("启动身份"));
    }

    #[test]
    fn p1_04_reclaim_residual_protects_live_foreign_supervisor_and_unverified_process() {
        let root = std::env::temp_dir().join(format!(
            "armil-sidecar-residual-{}-{}",
            std::process::id(),
            now_nanos()
        ));
        let data_dir = canonical_or_original(&root.join("data"));
        ensure_dir_mode(&data_dir, 0o700).unwrap();

        // 1. 另一活跃宿主（真实同用户子进程）持有状态文件 → 返回 Busy 且绝不删除/覆盖状态文件
        let mut foreign_host = Command::new("/bin/sleep")
            .arg("10")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn sleep");
        let foreign_pid = foreign_host.id();
        let foreign_sup_start = process_start_time(foreign_pid);
        let foreign_state = PersistedSidecarState {
            pid: 999_998,
            port: 17420,
            start_time: "Fri Dec 18 10:00:00 2026".to_string(),
            data_dir: data_dir.to_string_lossy().into_owned(),
            core_version: "1.0.0".to_string(),
            nonce: generate_random_nonce().unwrap(),
            supervisor_pid: Some(foreign_pid),
            supervisor_start_time: foreign_sup_start,
        };
        write_persisted_state(&root, &foreign_state).unwrap();
        let outcome = reclaim_residual_sidecar(&root, &data_dir);
        let _ = foreign_host.kill();
        let _ = foreign_host.wait();
        assert!(matches!(outcome, ResidualCheckOutcome::Busy(_)), "got {outcome:?}");
        assert!(persisted_state_path(&root).is_file(), "foreign live host state file must be preserved");

        // 2. 当前进程作为非 Core 存活进程 → 返回 Unverified 且保留状态文件（无论沙盒内 /bin/ps 不可用或正常系统查得非 Core 均严格不覆盖）
        let cur_pid = std::process::id();
        let cur_start = process_start_time(cur_pid)
            .unwrap_or_else(|| "Fri Dec 18 10:00:00 2026".to_string());
        let unverified_state = PersistedSidecarState {
            pid: cur_pid,
            port: 17421,
            start_time: cur_start,
            data_dir: data_dir.to_string_lossy().into_owned(),
            core_version: "1.0.0".to_string(),
            nonce: generate_random_nonce().unwrap(),
            supervisor_pid: Some(cur_pid),
            supervisor_start_time: None,
        };
        write_persisted_state(&root, &unverified_state).unwrap();
        let outcome2 = reclaim_residual_sidecar(&root, &data_dir);
        assert!(matches!(outcome2, ResidualCheckOutcome::Unverified(_)), "got {outcome2:?}");
        assert!(persisted_state_path(&root).is_file(), "unverified live process state file must be preserved");

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn p1_05_queued_ensure_cancelled_by_shutdown_and_permanent_exit_blocks_restart() {
        let sup = CoreSupervisor::new(None);
        // 模拟 ensure A 正在持有 lifecycle_lock
        let guard = sup.inner.lifecycle_lock.lock().unwrap();
        let sup_b = sup.clone();
        let handle_b = thread::spawn(move || sup_b.ensure_running());

        // 等待 B 线程进入排队（捕获了旧 cancel_epoch）
        thread::sleep(Duration::from_millis(60));
        // 在锁释放前发生 shutdown（推进 cancel_epoch）
        sup.inner.cancel_epoch.fetch_add(1, Ordering::SeqCst);
        drop(guard);

        let err_b = handle_b.join().unwrap().unwrap_err();
        assert!(err_b.contains("SIDECAR_CANCELLED"), "queued ensure B must abort after shutdown, got: {err_b}");

        // App 永久退出后任何后续 ensure 均必须被拒绝
        sup.shutdown_permanently();
        let err_after_exit = sup.ensure_running().unwrap_err();
        assert!(err_after_exit.contains("SIDECAR_TERMINATED"), "got: {err_after_exit}");
    }

    #[test]
    fn p1_04_host_flock_blocks_concurrent_host_and_does_not_leak_to_children() {
        let root = std::env::temp_dir().join(format!(
            "armil-sidecar-flock-{}-{}",
            std::process::id(),
            now_nanos()
        ));
        ensure_dir_mode(&root, 0o700).unwrap();

        let lock1 = try_acquire_host_lock(&root).expect("first flock must succeed");
        let err = try_acquire_host_lock(&root).unwrap_err();
        assert!(err.contains("SIDECAR_HOST_BUSY"), "second flock must fail busy, got: {err}");

        // 子进程绝不继承宿主排他锁（验证 Unix O_CLOEXEC）
        let mut child = Command::new("/bin/sleep")
            .arg("5")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn child");
        drop(lock1);
        let lock2 = try_acquire_host_lock(&root).expect("flock must succeed after owner drop even while child lives");
        drop(lock2);
        let _ = child.kill();
        let _ = child.wait();

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn p1_04_corrupt_state_and_legacy_pid_return_unverified_and_preserve_files() {
        let root = std::env::temp_dir().join(format!(
            "armil-sidecar-corrupt-{}-{}",
            std::process::id(),
            now_nanos()
        ));
        let data_dir = canonical_or_original(&root.join("data"));
        ensure_dir_mode(&data_dir, 0o700).unwrap();

        // 1. 损坏的 sidecar-state.json 绝不折叠为不存在，必须返回 Unverified 并保留原文件
        fs::write(persisted_state_path(&root), b"{not valid json").unwrap();
        assert!(read_persisted_state(&root).is_err());
        let outcome = reclaim_residual_sidecar(&root, &data_dir);
        assert!(matches!(outcome, ResidualCheckOutcome::Unverified(_)), "got: {outcome:?}");
        assert!(persisted_state_path(&root).is_file(), "corrupt state file must be preserved");
        let _ = fs::remove_file(persisted_state_path(&root));

        // 2. 损坏的旧版 sidecar.pid 同样返回 Unverified 且保留原文件
        let legacy_path = root.join("sidecar.pid");
        fs::write(&legacy_path, b"corrupt-pid\n").unwrap();
        let outcome2 = reclaim_residual_sidecar(&root, &data_dir);
        assert!(matches!(outcome2, ResidualCheckOutcome::Unverified(_)), "got: {outcome2:?}");
        assert!(legacy_path.is_file(), "corrupt legacy sidecar.pid must be preserved");

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn p1_05_ready_reuse_cancel_guard_rejects_terminated_epoch_phase_and_pid_mismatch() {
        assert!(is_ready_reuse_still_valid(false, 3, 3, SupervisorPhase::Ready, true, Some(42), 42));
        assert!(!is_ready_reuse_still_valid(true, 3, 3, SupervisorPhase::Ready, true, Some(42), 42));
        assert!(!is_ready_reuse_still_valid(false, 4, 3, SupervisorPhase::Ready, true, Some(42), 42));
        assert!(!is_ready_reuse_still_valid(false, 3, 3, SupervisorPhase::Stopping, true, Some(42), 42));
        assert!(!is_ready_reuse_still_valid(false, 3, 3, SupervisorPhase::Ready, false, Some(42), 42));
        assert!(!is_ready_reuse_still_valid(false, 3, 3, SupervisorPhase::Ready, true, Some(99), 42));
        assert!(!is_ready_reuse_still_valid(false, 3, 3, SupervisorPhase::Ready, true, None, 42));
    }

    #[test]
    fn p1_04_foreign_supervisor_missing_start_time_is_unverified_never_reused() {
        assert_eq!(
            classify_foreign_supervisor_liveness(Some("Fri Dec 18 10:00:00 2026"), Some("Fri Dec 18 10:00:00 2026")),
            ForeignSupervisorState::LiveSameHost
        );
        assert_eq!(
            classify_foreign_supervisor_liveness(Some("Fri Dec 18 10:00:00 2026"), None),
            ForeignSupervisorState::Unverified
        );
        assert_eq!(
            classify_foreign_supervisor_liveness(Some("Fri Dec 18 10:00:00 2026"), Some("")),
            ForeignSupervisorState::Unverified
        );
        assert_eq!(
            classify_foreign_supervisor_liveness(Some("Fri Dec 18 10:00:00 2026"), Some("Sat Dec 19 10:00:00 2026")),
            ForeignSupervisorState::ReusedPid
        );
        assert_eq!(
            classify_foreign_supervisor_liveness(None, None),
            ForeignSupervisorState::LiveSameHost
        );
    }

    #[test]
    fn p1_04_inplace_replace_stop_invalidates_old_generation_and_preserves_host_lock() {
        let root = std::env::temp_dir().join(format!(
            "armil-sidecar-replace-lock-{}-{}",
            std::process::id(),
            now_nanos()
        ));
        ensure_dir_mode(&root, 0o700).unwrap();

        let sup = CoreSupervisor::new(None);
        sup.ensure_host_lock_held(&root).expect("acquire host lock");
        let old_gen = {
            let mut st = sup.inner.state.lock().unwrap();
            st.generation = 7;
            st.phase = SupervisorPhase::Ready;
            st.desired_running = true;
            st.data_root = Some(root.clone());
            st.generation
        };

        // 原地替换停机（release_host_lock = false）：必须立刻推进 generation 使旧 watcher 失效，并连续保持宿主排他锁
        sup.stop_owned_process_locked(false);
        {
            let st = sup.inner.state.lock().unwrap();
            assert_ne!(st.generation, old_gen, "stop_owned_process_locked must invalidate old watcher generation");
            assert!(st.host_lock.is_some(), "in-place replace stop must preserve host_lock");
            assert_eq!(st.phase, SupervisorPhase::Stopped);
        }
        let busy_err = try_acquire_host_lock(&root).unwrap_err();
        assert!(busy_err.contains("SIDECAR_HOST_BUSY"), "host lock must remain held across in-place replace, got: {busy_err}");

        // 真正停机（release_host_lock = true）：必须释放宿主排他锁
        sup.stop_owned_process_locked(true);
        let relocked = try_acquire_host_lock(&root).expect("host lock must be released after full stop");
        drop(relocked);

        let _ = fs::remove_dir_all(root);
    }
}
