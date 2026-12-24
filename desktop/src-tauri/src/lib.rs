//! Agent OS 指挥台的 Tauri 外壳。
//!
//! 提供钥匙串读写：管理员令牌存在 macOS 钥匙串里，前端通过下面三个命令读写，
//! 令牌不会写入任何文件或 localStorage；另注册 agent-os:// 深链接（deep-link 插件），
//! 链接的解析与定位在前端完成；另有本机 CLI 检测（见 local_cli.rs），以及把网址与 worktree 里的文件交给系统打开（见 open_external.rs）。界面与业务逻辑都在前端（desktop/src）。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

/// 钥匙串条目的服务名；账户名为核心地址，连接不同核心各存各的令牌
pub(crate) const KEYCHAIN_SERVICE: &str = "agent-os.task-center";
/// 本机 macOS LaunchAgent 固定服务标签（CR-03 窄白名单兜底重启，绝不接受前端参数）
const LAUNCHD_CORE_LABEL: &str = "local.agent-os.core";

mod app_updater;
mod core_supervisor;
mod local_cli;
mod local_ports;
mod notifications;
mod open_external;
mod preview_webview;
mod session_terminal;

use preview_webview::{Freeze, PreviewRegistry};

/// 只信任主界面的实际来源。名单中的开发端口不能泛化为其他本机服务。
fn is_trusted_main_caller(label: &str, url: &str, dev_mode: bool) -> bool {
    if label != "main" || url.chars().any(char::is_control) {
        return false;
    }
    let Ok(origin) = tauri::Url::parse(url) else {
        return false;
    };
    if !origin.username().is_empty() || origin.password().is_some() || url.trim() != url {
        return false;
    }
    match (origin.scheme(), origin.host_str(), origin.port()) {
        ("tauri", Some("localhost"), None) => true,
        #[cfg(any(target_os = "windows", target_os = "android"))]
        ("http" | "https", Some("tauri.localhost"), None) => true,
        ("http", Some("localhost" | "127.0.0.1"), Some(1420)) => dev_mode,
        _ => false,
    }
}

fn require_trusted_main_webview(webview: &tauri::Webview) -> Result<(), &'static str> {
    const DENIED: &str = "UNTRUSTED_WEBVIEW: 仅可信主界面可调用本机命令";
    let url = webview.url().map_err(|_| DENIED)?;
    let dev = cfg!(debug_assertions) && tauri::is_dev();
    is_trusted_main_caller(webview.label(), url.as_str(), dev)
        .then_some(())
        .ok_or(DENIED)
}

/// 在解析任何自定义命令参数之前统一拦截；调用者来自 IPC 消息，不接受 JS 自报的标签或 URL。
fn trusted_main_handler(
    handler: impl Fn(tauri::ipc::Invoke) -> bool,
) -> impl Fn(tauri::ipc::Invoke) -> bool {
    move |invoke| {
        if let Err(error) = require_trusted_main_webview(invoke.message.webview_ref()) {
            invoke.resolver.reject(error);
            return true;
        }
        handler(invoke)
    }
}

/// 解析文件夹选择器默认打开目录：仅采纳绝对路径且存在的目录（缺失时退回其存在的父目录，便于失联目录重定位）
fn resolve_picker_default_dir(default_path: Option<&str>) -> Option<PathBuf> {
    let raw = default_path?.trim();
    if raw.is_empty() || raw.contains('\0') {
        return None;
    }
    let path = Path::new(raw);
    if !path.is_absolute() {
        return None;
    }
    if path.is_dir() {
        return path.canonicalize().ok();
    }
    if !path.exists() {
        let parent = path.parent()?;
        if parent.is_dir() {
            return parent.canonicalize().ok();
        }
    }
    None
}

/// 过滤并去重文件夹选择器返回的路径，只保留真实存在的绝对目录字符串
fn normalize_picked_folders(paths: Vec<PathBuf>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for path in paths {
        if !path.is_absolute() || !path.is_dir() {
            continue;
        }
        let Some(text) = path.to_str() else {
            continue;
        };
        if seen.insert(text.to_string()) {
            out.push(text.to_string());
        }
    }
    out
}

/// 呼起系统原生文件夹选择器（支持多选、允许新建文件夹；取消返回空数组）
#[tauri::command]
async fn pick_local_folders(
    app: tauri::AppHandle,
    default_path: Option<String>,
    multiple: bool,
) -> Result<Vec<String>, String> {
    let mut dialog = app.dialog().file().set_can_create_directories(true);
    if let Some(dir) = resolve_picker_default_dir(default_path.as_deref()) {
        dialog = dialog.set_directory(dir);
    }
    let (tx, mut rx) = tauri::async_runtime::channel::<Vec<PathBuf>>(1);
    if multiple {
        dialog.pick_folders(move |selected| {
            let paths = selected
                .unwrap_or_default()
                .into_iter()
                .filter_map(|item| item.into_path().ok())
                .collect();
            let _ = tx.try_send(paths);
        });
    } else {
        dialog.pick_folder(move |selected| {
            let paths = selected
                .and_then(|item| item.into_path().ok())
                .into_iter()
                .collect();
            let _ = tx.try_send(paths);
        });
    }
    let raw_paths = rx.recv().await.unwrap_or_default();
    Ok(normalize_picked_folders(raw_paths))
}

/// 在 Finder 中打开本地项目目录（校验绝对路径、存在且为目录；可执行包改为 `-R` 高亮）
#[tauri::command]
async fn open_project_in_finder(workspace_dir: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || open_external::open_project_in_finder(&workspace_dir))
        .await.map_err(|_| "打开 Finder 已中断".to_string())?
}

#[tauri::command]
async fn open_project_with_app(workspace_dir: String, app: String) -> Result<&'static str, String> {
    tauri::async_runtime::spawn_blocking(move || open_external::open_project_with_app(&workspace_dir, &app))
        .await.map_err(|_| "打开项目已中断".to_string())?
}

/// 目录打开不交出会话，也不需要 AppleEvents 自动化权限。
#[tauri::command]
async fn open_project_in_terminal(workspace_dir: String, terminal_app: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || session_terminal::open_project(&workspace_dir, terminal_app.as_deref()))
        .await.map_err(|_| "打开终端已中断".to_string())?
}

#[tauri::command]
async fn open_worktree_in_terminal(
    worktree: String,
    relative_path: Option<String>,
    terminal_app: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        session_terminal::open_worktree(&worktree, relative_path.as_deref(), terminal_app.as_deref())
    })
    .await
    .map_err(|_| "打开终端已中断".to_string())?
}

/// 核心已确认交出后才能请求续接。未指定终端和 cwd 时保持旧的 Terminal + worktree 行为。
#[tauri::command]
async fn open_session_terminal(
    engine: String,
    worktree: String,
    session_id: String,
    cwd_relative: Option<String>,
    terminal_app: Option<String>,
) -> Result<session_terminal::TerminalResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        session_terminal::open(
            &engine,
            &worktree,
            &session_id,
            cwd_relative.as_deref(),
            terminal_app.as_deref(),
        )
    })
    .await
    .map_err(|_| "打开终端已中断，可复制续接命令手动运行。".to_string())?
}

/// 用默认浏览器 / 邮件应用打开网址；只认 http、https、mailto（见 open_external.rs）
#[tauri::command]
async fn open_external_url(url: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || open_external::open_url(&url)).await.map_err(|_| "打开链接已中断".to_string())?
}

/// 打开或在 Finder 中显示会话 worktree 里的文件；越界的拒绝，可能会被执行的只在 Finder 中显示
#[tauri::command]
async fn open_worktree_path(worktree: String, path: String, reveal: bool) -> Result<&'static str, String> {
    tauri::async_runtime::spawn_blocking(move || open_external::open_path(&worktree, &path, reveal)).await.map_err(|_| "打开文件已中断".to_string())?
}

/// 兼容旧版工作台的无行列号入口。
#[tauri::command]
async fn open_worktree_path_with_app(worktree: String, path: String, app: String) -> Result<&'static str, String> {
    tauri::async_runtime::spawn_blocking(move || open_external::open_path_with_app(&worktree, &path, &app))
        .await.map_err(|_| "打开文件已中断".to_string())?
}

#[tauri::command]
async fn open_worktree_target(
    worktree: String,
    path: String,
    app: String,
    line: Option<u32>,
    column: Option<u32>,
) -> Result<&'static str, String> {
    tauri::async_runtime::spawn_blocking(move || {
        open_external::open_worktree_target(&worktree, &path, &app, line, column)
    })
    .await
    .map_err(|_| "打开目标已中断".to_string())?
}

/// 兼容旧菜单的四个应用 ID。
#[tauri::command(async)]
fn available_external_apps() -> Vec<&'static str> {
    open_external::available_external_apps()
}

#[tauri::command]
async fn list_external_apps() -> Result<Vec<open_external::ExternalAppDescriptor>, String> {
    tauri::async_runtime::spawn_blocking(open_external::list_external_apps)
        .await
        .map_err(|_| "探测外部应用已中断，请重试".to_string())
}

/// 仅在 Finder 中显示 Skill 目录或 SKILL.md（始终 `-R`，绝不直接执行）
#[tauri::command]
async fn reveal_skill_path(root: String, path: String) -> Result<&'static str, String> {
    tauri::async_runtime::spawn_blocking(move || open_external::reveal_skill_path(&root, &path)).await.map_err(|_| "打开 Finder 已中断".to_string())?
}

/// 检测本机 CLI：程序路径与配置文件中的非机密项；不读取凭证的值，也不执行 CLI。
#[tauri::command]
fn detect_local_cli() -> Vec<local_cli::LocalCli> {
    local_cli::detect()
}

fn entry(account: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, account).map_err(|e| format!("打开钥匙串失败：{e}"))
}

fn is_reserved_sidecar_keychain_account(account: &str) -> bool {
    account.trim().starts_with("sidecar:")
}

/// 保存（或覆盖）某个核心地址对应的管理员令牌（拒绝覆盖内置核心保留命名空间 `sidecar:*`，P1-01）
#[tauri::command]
async fn save_token(account: String, token: String) -> Result<(), String> {
    if is_reserved_sidecar_keychain_account(&account) {
        return Err("RESERVED_KEYCHAIN_NAMESPACE: 内置核心钥匙串槽位仅由原生托管核心管理，禁止外部写入".to_string());
    }
    keychain_task(move || entry(&account)?.set_password(&token).map_err(|e| format!("写入钥匙串失败：{e}"))).await
}

/// 读取令牌；没有保存过时返回 None（拒绝直接读取内置核心保留命名空间 `sidecar:*`，P0-01/P1-01）
#[tauri::command]
async fn load_token(account: String) -> Result<Option<String>, String> {
    if is_reserved_sidecar_keychain_account(&account) {
        return Err("RESERVED_KEYCHAIN_NAMESPACE: 内置核心凭据须经 ensure_sidecar_core 核验后获取".to_string());
    }
    keychain_task(move || match entry(&account)?.get_password() {
        Ok(token) => Ok(Some(token)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("读取钥匙串失败：{e}")),
    }).await
}

/// 删除令牌（断开连接或令牌失效时）；本来就没有时也视为成功（拒绝通过通用命令删除 `sidecar:*` 保留命名空间，P1-01/P1-07）
#[tauri::command]
async fn delete_token(account: String) -> Result<(), String> {
    if is_reserved_sidecar_keychain_account(&account) {
        return Err("RESERVED_KEYCHAIN_NAMESPACE: 内置核心凭据须经专用 clear_sidecar_keychain_token 清理".to_string());
    }
    keychain_task(move || match entry(&account)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("删除钥匙串条目失败：{e}")),
    }).await
}

/// 系统权限确认可能长时间等待，不能堵住 WebView 主线程或异步执行线程。
async fn keychain_task<T: Send + 'static>(operation: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(operation).await.map_err(|_| "钥匙串操作已中断，请重试".to_string())?
}

fn launchd_core_plist_path(home: &Path) -> PathBuf {
    home.join("Library")
        .join("LaunchAgents")
        .join(format!("{LAUNCHD_CORE_LABEL}.plist"))
}

#[cfg(target_os = "macos")]
fn restart_local_launchd_core_in_home(home: &Path) -> Result<String, String> {
    let plist = launchd_core_plist_path(home);
    if !plist.is_file() {
        return Err(format!(
            "LAUNCHD_PLIST_NOT_FOUND: 未找到本机核心服务配置 {}",
            plist.display()
        ));
    }
    let uid_out = std::process::Command::new("id")
        .arg("-u")
        .output()
        .map_err(|e| format!("LAUNCHD_RESTART_FAILED: 无法读取当前用户 UID（{e}）"))?;
    if !uid_out.status.success() {
        return Err("LAUNCHD_RESTART_FAILED: 获取当前用户 UID 失败".to_string());
    }
    let uid = String::from_utf8_lossy(&uid_out.stdout).trim().to_string();
    if uid.is_empty() || !uid.chars().all(|c| c.is_ascii_digit()) {
        return Err(format!("LAUNCHD_RESTART_FAILED: 非法用户 UID（{uid}）"));
    }
    let target = format!("gui/{uid}/{LAUNCHD_CORE_LABEL}");
    let out = std::process::Command::new("launchctl")
        .args(["kickstart", "-k", &target])
        .output()
        .map_err(|e| format!("LAUNCHD_RESTART_FAILED: 执行 launchctl 失败（{e}）"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!(
            "LAUNCHD_RESTART_FAILED: launchctl kickstart 失败（{}）",
            if stderr.is_empty() {
                format!("exit {}", out.status)
            } else {
                stderr
            }
        ));
    }
    Ok(LAUNCHD_CORE_LABEL.to_string())
}

#[cfg(not(target_os = "macos"))]
fn restart_local_launchd_core_in_home(_home: &Path) -> Result<String, String> {
    Err("UNSUPPORTED_PLATFORM: 仅 macOS 支持 LaunchAgent 核心兜底重启".to_string())
}

/// 首次从旧核心升级时的窄白名单兜底命令（CR-03）：
/// 严格零参数化，仅允许在确认 ~/Library/LaunchAgents/local.agent-os.core.plist 存在后重启固定标签服务。
#[tauri::command]
async fn restart_local_launchd_core() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or_else(|| "LAUNCHD_PLIST_NOT_FOUND: 未设置 HOME 环境变量".to_string())?;
        restart_local_launchd_core_in_home(&home)
    })
    .await
    .map_err(|_| "LAUNCHD_RESTART_FAILED: 重启任务已中断".to_string())?
}

/// 查询内嵌 Sidecar Core 可用性与运行状态（CR-05）
#[tauri::command]
async fn sidecar_core_status(
    supervisor: tauri::State<'_, core_supervisor::CoreSupervisor>,
) -> Result<core_supervisor::SidecarStatus, String> {
    let sup = supervisor.inner().clone();
    tauri::async_runtime::spawn_blocking(move || sup.status())
        .await
        .map_err(|_| "查询内置核心状态已中断".to_string())
}

/// 启动并确保内嵌 Sidecar Core 就绪，自动完成配置初始化与专属 `sidecar:default` 钥匙串交接（CR-05）
#[tauri::command]
async fn ensure_sidecar_core(
    supervisor: tauri::State<'_, core_supervisor::CoreSupervisor>,
) -> Result<core_supervisor::SidecarReady, String> {
    let sup = supervisor.inner().clone();
    tauri::async_runtime::spawn_blocking(move || sup.ensure_running())
        .await
        .map_err(|_| "启动内置核心任务已中断".to_string())?
}

/// 优雅停止内嵌 Sidecar Core（保留 detached relay.cjs）
#[tauri::command]
async fn stop_sidecar_core(
    supervisor: tauri::State<'_, core_supervisor::CoreSupervisor>,
) -> Result<(), String> {
    let sup = supervisor.inner().clone();
    tauri::async_runtime::spawn_blocking(move || sup.shutdown())
        .await
        .map_err(|_| "停止内置核心任务已中断".to_string())
}

/// 重试将当前运行中内置核心的内存令牌写入专属 `sidecar:default` 钥匙串槽（P1-07）
#[tauri::command]
async fn retry_save_sidecar_token(
    supervisor: tauri::State<'_, core_supervisor::CoreSupervisor>,
) -> Result<(), String> {
    let sup = supervisor.inner().clone();
    tauri::async_runtime::spawn_blocking(move || sup.retry_save_keychain_token())
        .await
        .map_err(|_| "重试保存内置核心凭据已中断".to_string())?
}

/// 显式停机并清除内置核心专属 `sidecar:default` 钥匙串凭据（仅用于用户主动断开或移除内置主机，P1-01/P1-07）
#[tauri::command]
async fn clear_sidecar_keychain_token(
    supervisor: tauri::State<'_, core_supervisor::CoreSupervisor>,
) -> Result<(), String> {
    let sup = supervisor.inner().clone();
    tauri::async_runtime::spawn_blocking(move || sup.clear_keychain_token())
        .await
        .map_err(|_| "清理内置核心凭据已中断".to_string())?
}

/// 读取当前应用内自更新状态与实时下载进度
#[tauri::command]
async fn app_update_status(
    updater: tauri::State<'_, app_updater::AppUpdater>,
) -> Result<app_updater::AppUpdateStatus, String> {
    let up = updater.inner().clone();
    tauri::async_runtime::spawn_blocking(move || up.status())
        .await
        .map_err(|_| "读取应用更新状态已中断".to_string())
}

/// 检查 GitHub Release 最新版本并校验当前应用是否满足原地自更新条件
#[tauri::command]
async fn check_app_update(
    updater: tauri::State<'_, app_updater::AppUpdater>,
    force: Option<bool>,
) -> Result<app_updater::AppUpdateStatus, String> {
    let up = updater.inner().clone();
    tauri::async_runtime::spawn_blocking(move || up.check_for_update(force.unwrap_or(false)))
        .await
        .map_err(|_| "检查应用更新已中断".to_string())?
}

/// 启动后台流式下载、SHA-256 校验、解压暂存与签名核验
#[tauri::command]
async fn start_app_update(
    updater: tauri::State<'_, app_updater::AppUpdater>,
) -> Result<app_updater::AppUpdateStatus, String> {
    let up = updater.inner().clone();
    tauri::async_runtime::spawn_blocking(move || up.start_download_and_stage())
        .await
        .map_err(|_| "启动应用更新已中断".to_string())?
}

/// 取消进行中的应用更新下载（保留 .part 分片供下次断点续传）
#[tauri::command]
async fn cancel_app_update(
    updater: tauri::State<'_, app_updater::AppUpdater>,
) -> Result<app_updater::AppUpdateStatus, String> {
    let up = updater.inner().clone();
    tauri::async_runtime::spawn_blocking(move || up.cancel_download())
        .await
        .map_err(|_| "取消应用更新已中断".to_string())
}

/// 原子替换当前 Armil.app、拉起退避重启守护、优雅停掉内嵌 Core 并退出旧进程
#[tauri::command]
async fn apply_app_update_and_relaunch(
    app: tauri::AppHandle,
    updater: tauri::State<'_, app_updater::AppUpdater>,
    supervisor: tauri::State<'_, core_supervisor::CoreSupervisor>,
) -> Result<(), String> {
    preview_webview::on_main(app.clone(), |app, registry| {
        registry.freeze_and_close_all(app, Freeze::Update)
    }).await?;
    let result = swap_and_relaunch(app.clone(), updater, supervisor).await;
    if result.is_err() {
        app.state::<PreviewRegistry>().update_failed();
    }
    result
}

async fn swap_and_relaunch(
    app: tauri::AppHandle,
    updater: tauri::State<'_, app_updater::AppUpdater>,
    supervisor: tauri::State<'_, core_supervisor::CoreSupervisor>,
) -> Result<(), String> {
    let up = updater.inner().clone();
    let sup = supervisor.inner().clone();
    let bundle = tauri::async_runtime::spawn_blocking(move || up.apply_staged_and_prepare_relaunch())
        .await
        .map_err(|_| "应用更新替换已中断".to_string())??;

    // 先派生独立重启守护（此时旧运行副本仍在 retired/<pid>/bundle 磁盘存活，满足 macOS 13+ 约束），再优雅停核并退出
    app_updater::spawn_detached_relauncher(&bundle)?;
    tauri::async_runtime::spawn_blocking(move || {
        sup.shutdown_permanently();
    })
    .await
    .ok();

    let app_for_exit = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(80));
        app_for_exit.exit(0);
    });
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let supervisor = core_supervisor::CoreSupervisor::new(None);
    let supervisor_for_setup = supervisor.clone();
    let supervisor_for_exit = supervisor.clone();
    let updater = app_updater::AppUpdater::new();
    let preview_registry = PreviewRegistry::default();

    let builder = tauri::Builder::default()
        .manage(supervisor)
        .manage(updater)
        .manage(local_ports::LocalPorts::default())
        .manage(preview_registry)
        .on_window_event(|window, event| {
            let app = window.app_handle();
            match event {
                tauri::WindowEvent::CloseRequested { .. } if window.label() == "main" => {
                    let _ = app.state::<PreviewRegistry>().freeze_and_close_all(app, Freeze::Exit);
                }
                tauri::WindowEvent::Destroyed if window.label().starts_with("preview-") => {
                    app.state::<PreviewRegistry>().destroyed(app, window.label());
                }
                _ => {}
            }
        })
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let res_dir = app.path().resource_dir().ok();
            supervisor_for_setup.set_resource_dir(res_dir);
            notifications::init(app.handle());
            Ok(())
        });
    #[cfg(not(target_os = "macos"))]
    let builder = builder.plugin(tauri_plugin_notification::init());
    let app = builder
        .invoke_handler(trusted_main_handler(tauri::generate_handler![
            save_token,
            load_token,
            delete_token,
            detect_local_cli,
            pick_local_folders,
            open_project_in_finder,
            open_project_with_app,
            open_project_in_terminal,
            open_worktree_in_terminal,
            open_session_terminal,
            open_external_url,
            open_worktree_path,
            open_worktree_path_with_app,
            open_worktree_target,
            available_external_apps,
            list_external_apps,
            local_ports::list_local_ports,
            preview_webview::preview_open,
            preview_webview::preview_open_static_html,
            preview_webview::preview_capture_screenshot,
            preview_webview::preview_navigate,
            preview_webview::preview_go_back,
            preview_webview::preview_go_forward,
            preview_webview::preview_reload,
            preview_webview::preview_set_viewport,
            preview_webview::preview_set_always_on_top,
            preview_webview::preview_focus,
            preview_webview::preview_close,
            preview_webview::preview_status,
            reveal_skill_path,
            restart_local_launchd_core,
            sidecar_core_status,
            ensure_sidecar_core,
            stop_sidecar_core,
            retry_save_sidecar_token,
            clear_sidecar_keychain_token,
            app_update_status,
            check_app_update,
            start_app_update,
            cancel_app_update,
            apply_app_update_and_relaunch,
            notifications::notification_permission_state,
            notifications::request_notification_permission,
            notifications::send_native_notification,
            notifications::take_pending_notification_task,
        ]))
        .build(tauri::generate_context!())
        .expect("构建 Agent OS 指挥台失败");

    app.run(move |handle, event| {
        if let tauri::RunEvent::Exit = event {
            let _ = handle.state::<PreviewRegistry>().freeze_and_close_all(handle, Freeze::Exit);
            supervisor_for_exit.shutdown_permanently();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_manifest_handler_and_main_only_acl_match() {
        let handler = include_str!("lib.rs")
            .split_once("trusted_main_handler(tauri::generate_handler![").unwrap().1
            .split_once(']').unwrap().0;
        let commands: Vec<_> = handler.split(',').map(str::trim).filter(|s| !s.is_empty())
            .map(|s| s.rsplit("::").next().unwrap()).collect();
        let manifest: Vec<_> = include_str!("../build.rs")
            .split_once("AppManifest::new().commands(&[").unwrap().1.split_once(']').unwrap().0
            .split(',').map(|s| s.trim().trim_matches('"')).filter(|s| !s.is_empty()).collect();
        assert_eq!(commands, manifest);
        assert_eq!(commands.iter().collect::<HashSet<_>>().len(), commands.len());
        let acl: serde_json::Value = serde_json::from_str(include_str!("../capabilities/main-commands.json")).unwrap();
        assert_eq!(acl["webviews"], serde_json::json!(["main"]));
        assert!(acl.get("remote").is_none() && acl.get("windows").is_none());
        let permissions: Vec<_> = commands.iter().map(|s| format!("allow-{}", s.replace('_', "-"))).collect();
        assert_eq!(acl["permissions"], serde_json::json!(permissions));
    }

    #[test]
    fn only_main_on_the_app_origin_or_explicit_dev_server_can_invoke_commands() {
        for dev in [true, false] {
            assert!(is_trusted_main_caller("main", "tauri://localhost/index.html?x=1#session", dev));
            for label in ["preview-1", "", "Main", "main-child"] {
                assert!(!is_trusted_main_caller(label, "tauri://localhost/", dev));
                assert!(!is_trusted_main_caller(label, "http://localhost:1420/", dev));
            }
            for url in ["http://localhost:1420", "http://127.0.0.1:1420/app"] {
                assert_eq!(is_trusted_main_caller("main", url, dev), dev);
            }
            for url in [
                "tauri://localhost.evil/", "tauri://external/", "tauri://localhost:1420/",
                " tauri://localhost/", "tauri://local\nhost/", "https://tauri.localhost.evil/",
                "tauri://user@localhost/", "http://localhost:1420@evil.example/",
                "http://evil@localhost:1420/", "http://localhost.evil:1420/",
                "http://localhost:14200/", "http://127.0.0.1:7420/", "http://[::1]:1420/",
                "https://localhost:1420/", "https://example.org/tauri://localhost/",
                "file:///index.html", "ipc://localhost/", "about:blank", "not a URL",
            ] {
                assert!(!is_trusted_main_caller("main", url, dev), "{url}");
            }
        }
    }

    /// 真实读写 macOS 钥匙串：保存后能读回、能被系统 security 命令查到，删除后读不到
    #[test]
    fn token_round_trips_through_the_keychain() {
        tauri::async_runtime::block_on(async {
        let account = format!("http://127.0.0.1:65535/agent-os-test-{}", std::process::id());
        assert_eq!(load_token(account.clone()).await.unwrap(), None);

        save_token(account.clone(), "aos_test_token".into()).await.unwrap();
        assert_eq!(load_token(account.clone()).await.unwrap(), Some("aos_test_token".into()));

        // 用系统命令确认条目确实在钥匙串里（只查存在，不打印密码）
        let found = std::process::Command::new("security")
            .args(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", &account])
            .output()
            .unwrap();
        assert!(found.status.success(), "钥匙串里应当有这条记录");

        save_token(account.clone(), "aos_rotated".into()).await.unwrap();
        assert_eq!(load_token(account.clone()).await.unwrap(), Some("aos_rotated".into()));

        delete_token(account.clone()).await.unwrap();
        assert_eq!(load_token(account.clone()).await.unwrap(), None);
        delete_token(account).await.unwrap();
        });
    }

    #[test]
    fn keychain_operation_runs_off_the_calling_thread_and_returns_errors() {
        let caller = std::thread::current().id();
        tauri::async_runtime::block_on(async {
            let worker = keychain_task(|| Ok(std::thread::current().id())).await.unwrap();
            assert_ne!(caller, worker);
            let result: Result<(), String> = keychain_task(|| Err("fixture denied".into())).await;
            assert_eq!(result.unwrap_err(), "fixture denied");
        });
    }

    #[test]
    fn folder_picker_helpers_filter_invalid_paths_and_resolve_default_directory() {
        let root = std::env::temp_dir().join(format!(
            "agent-os-picker-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let project_a = root.join("alpha");
        let project_b = root.join("beta 中文");
        let plain_file = root.join("readme.md");
        std::fs::create_dir_all(&project_a).unwrap();
        std::fs::create_dir_all(&project_b).unwrap();
        std::fs::write(&plain_file, "x").unwrap();

        assert_eq!(resolve_picker_default_dir(None), None);
        assert_eq!(resolve_picker_default_dir(Some("")), None);
        assert_eq!(resolve_picker_default_dir(Some("relative/path")), None);
        assert_eq!(resolve_picker_default_dir(Some(&format!("{}\0bad", project_a.display()))), None);
        assert_eq!(resolve_picker_default_dir(plain_file.to_str()), None);
        assert_eq!(resolve_picker_default_dir(project_a.to_str()), Some(project_a.canonicalize().unwrap()));
        // 原目录丢失但父目录存在时退回父目录，便于失联目录重定位
        assert_eq!(
            resolve_picker_default_dir(root.join("moved-away").to_str()),
            Some(root.canonicalize().unwrap())
        );

        let normalized = normalize_picked_folders(vec![
            project_a.clone(),
            project_a.clone(),
            plain_file.clone(),
            PathBuf::from("relative/dir"),
            root.join("missing"),
            project_b.clone(),
        ]);
        assert_eq!(
            normalized,
            vec![
                project_a.to_string_lossy().into_owned(),
                project_b.to_string_lossy().into_owned(),
            ]
        );

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn launchd_restart_guard_rejects_missing_plist_without_spawning_launchctl() {
        let fake_home = std::env::temp_dir().join(format!(
            "agent-os-launchd-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&fake_home).unwrap();
        let expected_plist = fake_home
            .join("Library")
            .join("LaunchAgents")
            .join("local.agent-os.core.plist");
        assert_eq!(launchd_core_plist_path(&fake_home), expected_plist);

        let err = restart_local_launchd_core_in_home(&fake_home).unwrap_err();
        #[cfg(target_os = "macos")]
        assert!(err.contains("LAUNCHD_PLIST_NOT_FOUND"), "unexpected err: {err}");
        #[cfg(not(target_os = "macos"))]
        assert!(err.contains("UNSUPPORTED_PLATFORM"), "unexpected err: {err}");

        std::fs::remove_dir_all(fake_home).unwrap();
    }

    #[test]
    fn sidecar_keychain_namespace_is_reserved_from_generic_commands() {
        tauri::async_runtime::block_on(async {
            let save_err = save_token("sidecar:default".into(), "aos_forged".into())
                .await
                .unwrap_err();
            assert!(save_err.contains("RESERVED_KEYCHAIN_NAMESPACE"));
            let load_err = load_token("sidecar:default".into())
                .await
                .unwrap_err();
            assert!(load_err.contains("RESERVED_KEYCHAIN_NAMESPACE"));
            let delete_err = delete_token("sidecar:default".into())
                .await
                .unwrap_err();
            assert!(delete_err.contains("RESERVED_KEYCHAIN_NAMESPACE"));
        });
    }
}
