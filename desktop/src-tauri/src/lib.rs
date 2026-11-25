//! Agent OS 指挥台的 Tauri 外壳。
//!
//! 提供钥匙串读写：管理员令牌存在 macOS 钥匙串里，前端通过下面三个命令读写，
//! 令牌不会写入任何文件或 localStorage；另注册 agent-os:// 深链接（deep-link 插件），
//! 链接的解析与定位在前端完成；另有本机 CLI 检测（见 local_cli.rs），以及把网址与 worktree 里的文件交给系统打开（见 open_external.rs）。界面与业务逻辑都在前端（desktop/src）。

/// 钥匙串条目的服务名；账户名为核心地址，连接不同核心各存各的令牌
const KEYCHAIN_SERVICE: &str = "agent-os.task-center";

mod local_cli;
mod notifications;
mod open_external;
mod session_terminal;

/// The core has already handed off its processes; only the three supported resume commands are allowed.
#[tauri::command]
async fn open_session_terminal(engine: String, worktree: String, session_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || session_terminal::open(&engine, &worktree, &session_id))
        .await.map_err(|_| "打开终端已中断，可复制续接命令手动运行。".to_string())?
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

/// 保存（或覆盖）某个核心地址对应的管理员令牌
#[tauri::command]
async fn save_token(account: String, token: String) -> Result<(), String> {
    keychain_task(move || entry(&account)?.set_password(&token).map_err(|e| format!("写入钥匙串失败：{e}"))).await
}

/// 读取令牌；没有保存过时返回 None
#[tauri::command]
async fn load_token(account: String) -> Result<Option<String>, String> {
    keychain_task(move || match entry(&account)?.get_password() {
        Ok(token) => Ok(Some(token)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("读取钥匙串失败：{e}")),
    }).await
}

/// 删除令牌（断开连接或令牌失效时）；本来就没有时也视为成功
#[tauri::command]
async fn delete_token(account: String) -> Result<(), String> {
    keychain_task(move || match entry(&account)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("删除钥匙串条目失败：{e}")),
    }).await
}

/// 系统权限确认可能长时间等待，不能堵住 WebView 主线程或异步执行线程。
async fn keychain_task<T: Send + 'static>(operation: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(operation).await.map_err(|_| "钥匙串操作已中断，请重试".to_string())?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_deep_link::init())
        .setup(|app| {
            notifications::init(app.handle());
            Ok(())
        });
    #[cfg(not(target_os = "macos"))]
    let builder = builder.plugin(tauri_plugin_notification::init());
    builder
        .invoke_handler(tauri::generate_handler![
            save_token,
            load_token,
            delete_token,
            detect_local_cli,
            open_session_terminal,
            open_external_url,
            open_worktree_path,
            reveal_skill_path,
            notifications::notification_permission_state,
            notifications::request_notification_permission,
            notifications::send_native_notification,
            notifications::take_pending_notification_task,
        ])
        .run(tauri::generate_context!())
        .expect("启动 Agent OS 指挥台失败");
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
