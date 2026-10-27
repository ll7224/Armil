//! Agent OS 指挥台的 Tauri 外壳。
//!
//! 只提供钥匙串读写：管理员令牌存在 macOS 钥匙串里，前端通过下面三个命令读写，
//! 令牌不会写入任何文件或 localStorage；另注册 agent-os:// 深链接（deep-link 插件），
//! 链接的解析与定位在前端完成。界面与业务逻辑都在前端（desktop/src）。

/// 钥匙串条目的服务名；账户名为核心地址，连接不同核心各存各的令牌
const KEYCHAIN_SERVICE: &str = "agent-os.task-center";

#[derive(serde::Serialize)]
struct LocalCli { engine: &'static str, path: Option<String> }

/// 仅检查桌面所在机器的 CLI 文件，不读取登录凭证，也不执行 CLI。
#[tauri::command]
fn detect_local_cli() -> Vec<LocalCli> {
    use std::os::unix::fs::PermissionsExt;
    let mut paths: Vec<std::path::PathBuf> = std::env::var_os("PATH")
        .map(|path| std::env::split_paths(&path).collect()).unwrap_or_default();
    if let Some(home) = std::env::var_os("HOME") {
        paths.push(std::path::PathBuf::from(home).join(".local/bin"));
    }
    paths.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].into_iter().map(std::path::PathBuf::from));
    [("claude-code", "claude"), ("codex", "codex")].into_iter().map(|(engine, binary)| {
        let path = paths.iter().map(|dir| dir.join(binary)).find(|candidate| {
            candidate.metadata().map(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0).unwrap_or(false)
        }).map(|path| path.to_string_lossy().into_owned());
        LocalCli { engine, path }
    }).collect()
}

fn entry(account: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, account).map_err(|e| format!("打开钥匙串失败：{e}"))
}

/// 保存（或覆盖）某个核心地址对应的管理员令牌
#[tauri::command]
fn save_token(account: String, token: String) -> Result<(), String> {
    entry(&account)?.set_password(&token).map_err(|e| format!("写入钥匙串失败：{e}"))
}

/// 读取令牌；没有保存过时返回 None
#[tauri::command]
fn load_token(account: String) -> Result<Option<String>, String> {
    match entry(&account)?.get_password() {
        Ok(token) => Ok(Some(token)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("读取钥匙串失败：{e}")),
    }
}

/// 删除令牌（断开连接或令牌失效时）；本来就没有时也视为成功
#[tauri::command]
fn delete_token(account: String) -> Result<(), String> {
    match entry(&account)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("删除钥匙串条目失败：{e}")),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_deep_link::init())
        .invoke_handler(tauri::generate_handler![save_token, load_token, delete_token, detect_local_cli])
        .run(tauri::generate_context!())
        .expect("启动 Agent OS 指挥台失败");
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 真实读写 macOS 钥匙串：保存后能读回、能被系统 security 命令查到，删除后读不到
    #[test]
    fn token_round_trips_through_the_keychain() {
        let account = format!("http://127.0.0.1:65535/agent-os-test-{}", std::process::id());
        assert_eq!(load_token(account.clone()).unwrap(), None);

        save_token(account.clone(), "aos_test_token".into()).unwrap();
        assert_eq!(load_token(account.clone()).unwrap(), Some("aos_test_token".into()));

        // 用系统命令确认条目确实在钥匙串里（只查存在，不打印密码）
        let found = std::process::Command::new("security")
            .args(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", &account])
            .output()
            .unwrap();
        assert!(found.status.success(), "钥匙串里应当有这条记录");

        save_token(account.clone(), "aos_rotated".into()).unwrap();
        assert_eq!(load_token(account.clone()).unwrap(), Some("aos_rotated".into()));

        delete_token(account.clone()).unwrap();
        assert_eq!(load_token(account.clone()).unwrap(), None);
        delete_token(account).unwrap();
    }
}
