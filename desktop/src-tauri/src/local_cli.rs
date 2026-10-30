//! 本机 AI CLI 检测：找程序路径，并从 CLI 配置文件里按白名单取出可以导入成「连接」的非机密项。
//!
//! 点击检测后在本机读取配置；凭证值不返回、不保存、不上传，只报告凭证种类；
//! 带用户名密码或查询参数的地址、额外请求头都可能夹带凭证，整项不导入，只在 `skipped` 里说明。
//! 不执行 CLI，也不读取 Codex 的 auth.json、Gemini CLI 的 oauth_creds.json 与 .env 内容。

use serde::Serialize;
use std::path::{Path, PathBuf};

/// 某个 CLI 的检测结果
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LocalCli {
    /// 对应的执行引擎：claude-code / codex / gemini-cli
    pub engine: &'static str,
    /// 可执行文件路径；没找到为 None
    pub path: Option<String>,
    /// 从配置文件取出的非机密项；没有配置文件为 None
    pub config: Option<LocalCliConfig>,
    /// 配置文件存在但无法解析时的说明
    pub config_error: Option<String>,
}

/// 可导入的非机密配置项
#[derive(Serialize, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalCliConfig {
    /// 读取的配置文件路径
    #[serde(skip_serializing)]
    pub file: String,
    /// Codex 的 model_provider（Claude Code 无此项）
    #[serde(skip_serializing)]
    pub provider_id: Option<String>,
    /// 上游地址；含凭证、查询参数或片段时不导入
    pub base_url: Option<String>,
    /// 凭证种类（不含值）：auth-token / api-key / key-helper / env-key / inline-token / login
    pub credential: Option<&'static str>,
    /// Codex 读取 Key 的环境变量名（只是名字）
    pub api_key_env: Option<String>,
    pub model: Option<String>,
    pub small_model: Option<String>,
    /// Codex 上游协议：responses / chat
    pub wire_api: Option<String>,
    /// 出于安全没有导入的项：base-url-unsafe / query-params / extra-headers
    pub skipped: Vec<&'static str>,
}

/// 检测 Claude Code、Codex 与 Gemini CLI；HOME 下的配置目录可由 CLAUDE_CONFIG_DIR / CODEX_HOME / GEMINI_CLI_HOME 覆盖
pub fn detect() -> Vec<LocalCli> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|path| std::env::split_paths(&path).collect()).unwrap_or_default();
    if let Some(home) = &home { dirs.push(home.join(".local/bin")); }
    dirs.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].into_iter().map(PathBuf::from));

    let config_dir = |var: &str, default: &str| std::env::var_os(var).map(PathBuf::from)
        .or_else(|| home.as_ref().map(|home| home.join(default)));
    let claude_dir = config_dir("CLAUDE_CONFIG_DIR", ".claude");
    let codex_dir = config_dir("CODEX_HOME", ".codex");
    // GEMINI_CLI_HOME 替换的是 HOME，配置目录在其下的 .gemini
    let gemini_dir = std::env::var_os("GEMINI_CLI_HOME").map(PathBuf::from).or_else(|| home.clone()).map(|home| home.join(".gemini"));

    let mut found = detect_in(&dirs, claude_dir.as_deref(), codex_dir.as_deref());
    found.push(detect_gemini(&dirs, gemini_dir.as_deref()));
    found
}

/// Gemini CLI：只读 settings.json 的鉴权方式与模型名；地址只能来自环境变量 GOOGLE_GEMINI_BASE_URL，不在文件里，按官方地址处理
fn detect_gemini(dirs: &[PathBuf], gemini_dir: Option<&Path>) -> LocalCli {
    let mut gemini = LocalCli { engine: "gemini-cli", path: find_executable(dirs, "gemini"), config: None, config_error: None };
    if let Some(dir) = gemini_dir {
        let file = dir.join("settings.json");
        match read_optional(&file) {
            Ok(Some(text)) => match parse_gemini_settings(&text, &file.to_string_lossy()) {
                Ok(config) => gemini.config = Some(config),
                Err(error) => gemini.config_error = Some(error),
            },
            Ok(None) => {}
            Err(error) => gemini.config_error = Some(error),
        }
    }
    gemini
}

/// 注入目录供隔离测试，不依赖运行机器上的用户配置。
fn detect_in(dirs: &[PathBuf], claude_dir: Option<&Path>, codex_dir: Option<&Path>) -> Vec<LocalCli> {
    let mut claude = LocalCli { engine: "claude-code", path: find_executable(dirs, "claude"), config: None, config_error: None };
    if let Some(dir) = claude_dir {
        let file = dir.join("settings.json");
        match read_optional(&file) {
            Ok(Some(text)) => match parse_claude_settings(&text, &file.to_string_lossy()) {
                Ok(config) => claude.config = Some(config),
                Err(error) => claude.config_error = Some(error),
            },
            Ok(None) => {}
            Err(error) => claude.config_error = Some(error),
        }
    }

    let mut codex = LocalCli { engine: "codex", path: find_executable(dirs, "codex"), config: None, config_error: None };
    if let Some(dir) = codex_dir {
        let file = dir.join("config.toml");
        let logged_in = dir.join("auth.json").is_file();
        match read_optional(&file) {
            Ok(Some(text)) => match parse_codex_config(&text, &file.to_string_lossy(), logged_in) {
                Ok(config) => codex.config = Some(config),
                Err(error) => codex.config_error = Some(error),
            },
            // 只登录、没写配置文件：仍报告登录状态，官方地址与默认协议
            Ok(None) if logged_in => codex.config = Some(LocalCliConfig {
                file: dir.join("auth.json").to_string_lossy().into_owned(), provider_id: Some("openai".into()),
                credential: Some("login"), ..Default::default()
            }),
            Ok(None) => {}
            Err(error) => codex.config_error = Some(error),
        }
    }
    vec![claude, codex]
}

fn find_executable(dirs: &[PathBuf], binary: &str) -> Option<String> {
    use std::os::unix::fs::PermissionsExt;
    dirs.iter().map(|dir| dir.join(binary)).find(|candidate| {
        candidate.metadata().map(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0).unwrap_or(false)
    }).map(|path| path.to_string_lossy().into_owned())
}

fn read_optional(file: &Path) -> Result<Option<String>, String> {
    match std::fs::read_to_string(file) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(format!("无法读取 {}", file.display())),
    }
}

/// 地址只在「http(s)、不含用户名密码、查询参数与片段」时导入，去掉末尾的斜杠
fn safe_base_url(value: &str) -> Option<String> {
    let rest = value.strip_prefix("https://").or_else(|| value.strip_prefix("http://"))?;
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') || value.contains('?') || value.contains('#') { return None; }
    Some(value.trim_end_matches('/').to_string())
}

/// 环境变量名只接受大写字母、数字与下划线，与核心配置的 apiKeyEnv 规则一致
fn safe_env_name(value: &str) -> Option<String> {
    let mut chars = value.chars();
    let first_ok = chars.next().is_some_and(|c| c.is_ascii_uppercase() || c == '_');
    (first_ok && chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')).then(|| value.to_string())
}

/// 模型名只是标识符；过长或带空白的值不导入
fn safe_model(value: &str) -> Option<String> {
    let value = value.trim();
    let lowered = value.to_ascii_lowercase();
    (!value.is_empty() && value.len() <= 200 && !value.chars().any(char::is_whitespace)
        && !["sk-", "ghp_", "github_pat_", "npm_", "xoxb-"].iter().any(|prefix| lowered.starts_with(prefix)))
        .then(|| value.to_string())
}

/// Claude Code 的 settings.json：顶层 model、apiKeyHelper 与 env 中的 ANTHROPIC_* 变量
pub fn parse_claude_settings(text: &str, file: &str) -> Result<LocalCliConfig, String> {
    let json: serde_json::Value = serde_json::from_str(text).map_err(|_| format!("{file} 不是有效的 JSON"))?;
    let env = json.get("env").and_then(|env| env.as_object());
    let env_str = |key: &str| env.and_then(|env| env.get(key)).and_then(|value| value.as_str()).filter(|value| !value.is_empty());
    let mut config = LocalCliConfig { file: file.to_string(), ..Default::default() };
    let mut sensitive: Vec<&str> = [env_str("ANTHROPIC_AUTH_TOKEN"), env_str("ANTHROPIC_API_KEY"),
        env_str("ANTHROPIC_CUSTOM_HEADERS"), json.get("apiKeyHelper").and_then(|v| v.as_str())]
        .into_iter().flatten().filter(|s| !s.is_empty()).collect();
    if let Some(headers) = env_str("ANTHROPIC_CUSTOM_HEADERS") {
        sensitive.extend(headers.lines().filter_map(|line| line.split_once(':').map(|(_, value)| value.trim())).filter(|value| !value.is_empty()));
    }
    let safe = |value: &str| !sensitive.iter().any(|secret| value.contains(secret));

    if let Some(url) = env_str("ANTHROPIC_BASE_URL") {
        config.base_url = safe(url).then(|| safe_base_url(url)).flatten();
        if config.base_url.is_none() { config.skipped.push("base-url-unsafe"); }
    }
    // 只判断存在与否，值留在本机
    config.credential = if env_str("ANTHROPIC_AUTH_TOKEN").is_some() { Some("auth-token") }
        else if env_str("ANTHROPIC_API_KEY").is_some() { Some("api-key") }
        else if json.get("apiKeyHelper").and_then(|value| value.as_str()).is_some_and(|value| !value.is_empty()) { Some("key-helper") }
        else { None };
    if env_str("ANTHROPIC_CUSTOM_HEADERS").is_some() { config.skipped.push("extra-headers"); }
    config.model = env_str("ANTHROPIC_MODEL").or_else(|| json.get("model").and_then(|value| value.as_str())).filter(|v| safe(v)).and_then(safe_model);
    config.small_model = env_str("ANTHROPIC_DEFAULT_HAIKU_MODEL").or_else(|| env_str("ANTHROPIC_SMALL_FAST_MODEL")).filter(|v| safe(v)).and_then(safe_model);
    Ok(config)
}

/// Codex 的 config.toml：model / model_provider（含 profile 覆盖）与所选 provider 的地址、Key 变量名、协议
pub fn parse_codex_config(text: &str, file: &str, logged_in: bool) -> Result<LocalCliConfig, String> {
    let doc: toml::Table = toml::from_str(text).map_err(|_| format!("{file} 不是有效的 TOML"))?;
    let str_of = |table: Option<&toml::Table>, key: &str| table.and_then(|table| table.get(key)).and_then(|value| value.as_str()).map(str::to_string);
    let profile = str_of(Some(&doc), "profile")
        .and_then(|name| doc.get("profiles").and_then(|profiles| profiles.get(&name)).and_then(|value| value.as_table()).cloned());
    let pick = |key: &str| str_of(profile.as_ref(), key).or_else(|| str_of(Some(&doc), key));

    let provider_id = pick("model_provider").unwrap_or_else(|| "openai".into());
    let mut config = LocalCliConfig { file: file.to_string(), model: pick("model").as_deref().and_then(safe_model), ..Default::default() };
    let provider = doc.get("model_providers").and_then(|providers| providers.get(&provider_id)).and_then(|value| value.as_table());
    if let Some(provider) = provider {
        if let Some(url) = str_of(Some(provider), "base_url") {
            config.base_url = safe_base_url(&url);
            if config.base_url.is_none() { config.skipped.push("base-url-unsafe"); }
        }
        config.api_key_env = str_of(Some(provider), "env_key").as_deref().and_then(safe_env_name);
        config.wire_api = str_of(Some(provider), "wire_api").map(|value| match value.as_str() {
            "responses" => "responses".into(), "chat" => "chat".into(), _ => "unsupported".into(),
        });
        let mut secrets = Vec::new();
        if let Some(secret) = provider.get("experimental_bearer_token").and_then(|v| v.as_str()).filter(|v| !v.is_empty()) { secrets.push(secret); }
        for field in ["http_headers", "query_params"] {
            if let Some(table) = provider.get(field).and_then(|value| value.as_table()) {
                secrets.extend(table.values().filter_map(|value| value.as_str()).filter(|value| !value.is_empty()));
            }
        }
        for secret in secrets {
            if config.base_url.as_ref().is_some_and(|value| value.contains(secret)) { config.base_url = None; config.skipped.push("base-url-unsafe"); }
            if config.model.as_ref().is_some_and(|value| value.contains(secret)) { config.model = None; }
            if config.api_key_env.as_ref().is_some_and(|value| value.contains(secret)) { config.api_key_env = None; }
        }
        if provider.contains_key("query_params") { config.skipped.push("query-params"); }
        if provider.contains_key("http_headers") || provider.contains_key("env_http_headers") { config.skipped.push("extra-headers"); }
        config.credential = if config.api_key_env.is_some() { Some("env-key") }
            else if provider.contains_key("experimental_bearer_token") { Some("inline-token") }
            else if logged_in { Some("login") } else { None };
    } else if logged_in {
        config.credential = Some("login");
    }
    config.provider_id = Some(provider_id);
    Ok(config)
}

/// Gemini CLI 的 settings.json：security.auth.selectedType（旧版为顶层 selectedAuthType）与 model.name（旧版为顶层 model）。
/// Gemini API Key 只能来自环境变量 GEMINI_API_KEY，这里只报告变量名；账号登录与 Vertex AI 不能导入为 Key。
pub fn parse_gemini_settings(text: &str, file: &str) -> Result<LocalCliConfig, String> {
    let json: serde_json::Value = serde_json::from_str(text).map_err(|_| format!("{file} 不是有效的 JSON（不支持注释）"))?;
    let auth = json.pointer("/security/auth/selectedType").or_else(|| json.get("selectedAuthType")).and_then(|value| value.as_str());
    let model = json.pointer("/model/name").or_else(|| json.get("model")).and_then(|value| value.as_str());
    let mut config = LocalCliConfig { file: file.to_string(), model: model.and_then(safe_model), ..Default::default() };
    match auth {
        Some("gemini-api-key") => { config.credential = Some("env-key"); config.api_key_env = Some("GEMINI_API_KEY".into()); }
        Some("oauth-personal") | Some("compute-default-credentials") | Some("cloud-shell") => config.credential = Some("login"),
        _ => {}
    }
    Ok(config)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_settings_keep_only_non_secret_fields() {
        let text = r#"{
          "model": "opus",
          "apiKeyHelper": "~/bin/key.sh",
          "env": {
            "ANTHROPIC_BASE_URL": "https://relay.example.com/",
            "ANTHROPIC_AUTH_TOKEN": "sk-secret-value",
            "ANTHROPIC_MODEL": "claude-opus-5-5",
            "ANTHROPIC_DEFAULT_HAIKU_MODEL": "claude-haiku-4-5"
          }
        }"#;
        let config = parse_claude_settings(text, "settings.json").unwrap();
        assert_eq!(config.base_url.as_deref(), Some("https://relay.example.com"));
        assert_eq!(config.credential, Some("auth-token"));
        assert_eq!(config.model.as_deref(), Some("claude-opus-5-5"));
        assert_eq!(config.small_model.as_deref(), Some("claude-haiku-4-5"));
        let serialized = serde_json::to_string(&config).unwrap();
        assert!(!serialized.contains("sk-secret-value"));
        assert!(!serialized.contains("key.sh"));
    }

    #[test]
    fn urls_with_credentials_or_query_are_not_imported() {
        let text = r#"{ "env": { "ANTHROPIC_BASE_URL": "https://user:pass@relay.example.com", "ANTHROPIC_CUSTOM_HEADERS": "x-key: secret" } }"#;
        let config = parse_claude_settings(text, "settings.json").unwrap();
        assert_eq!(config.base_url, None);
        assert_eq!(config.skipped, vec!["base-url-unsafe", "extra-headers"]);
        assert!(!serde_json::to_string(&config).unwrap().contains("pass"));
        assert_eq!(safe_base_url("https://relay.example.com/v1?key=abc"), None);
        assert_eq!(safe_base_url("ftp://relay.example.com"), None);
    }

    #[test]
    fn codex_profile_selects_provider_and_reports_env_key_name_only() {
        let text = r#"
            model = "gpt-5"
            profile = "relay"
            [profiles.relay]
            model = "gpt-5.5-codex"
            model_provider = "my-relay"
            [model_providers.my-relay]
            base_url = "https://relay.example.com/v1"
            env_key = "RELAY_KEY"
            wire_api = "responses"
            http_headers = { "x-token" = "secret-header" }
        "#;
        let config = parse_codex_config(text, "config.toml", true).unwrap();
        assert_eq!(config.provider_id.as_deref(), Some("my-relay"));
        assert_eq!(config.model.as_deref(), Some("gpt-5.5-codex"));
        assert_eq!(config.base_url.as_deref(), Some("https://relay.example.com/v1"));
        assert_eq!(config.api_key_env.as_deref(), Some("RELAY_KEY"));
        assert_eq!(config.credential, Some("env-key"));
        assert_eq!(config.wire_api.as_deref(), Some("responses"));
        assert_eq!(config.skipped, vec!["extra-headers"]);
        assert!(!serde_json::to_string(&config).unwrap().contains("secret-header"));
    }

    #[test]
    fn codex_default_provider_with_login_and_invalid_files() {
        let config = parse_codex_config("model = \"gpt-5\"\n", "config.toml", true).unwrap();
        assert_eq!(config.provider_id.as_deref(), Some("openai"));
        assert_eq!(config.credential, Some("login"));
        assert_eq!(config.base_url, None);
        let token = parse_codex_config("model_provider = \"x\"\n[model_providers.x]\nexperimental_bearer_token = \"tok\"\nenv_key = \"lower-case\"\n", "c", false).unwrap();
        assert_eq!(token.credential, Some("inline-token"));
        assert_eq!(token.api_key_env, None);
        assert!(!serde_json::to_string(&token).unwrap().contains("tok\""));
        assert!(parse_codex_config("not = [valid", "c", false).is_err());
        assert!(parse_claude_settings("{", "s").is_err());
    }
    #[test]
    fn known_secret_is_never_returned_in_other_fields_or_metadata() {
        let secret = "fake-test-key-123456";
        let text = format!(r#"{{"model":"{secret}","env":{{"ANTHROPIC_API_KEY":"{secret}","ANTHROPIC_BASE_URL":"https://example.test/{secret}"}}}}"#);
        let value = parse_claude_settings(&text, secret).unwrap();
        let out = serde_json::to_string(&value).unwrap();
        assert!(!out.contains(secret));
        assert_eq!(value.model, None);
        assert_eq!(value.base_url, None);
        let text = format!("model_provider = \"{secret}\"\nmodel = \"{secret}\"\n[model_providers.{secret}]\nexperimental_bearer_token = \"{secret}\"\nwire_api = \"{secret}\"\n");
        let value = parse_codex_config(&text, secret, false).unwrap();
        assert!(!serde_json::to_string(&value).unwrap().contains(secret));
        assert_eq!(value.wire_api.as_deref(), Some("unsupported"));
    }

    #[test]
    fn scanning_returns_no_credentials_and_never_reads_auth_json() {
        let dir = std::env::temp_dir().join(format!("agent-os-local-cli-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let claude = dir.join("claude"); let codex = dir.join("codex");
        std::fs::create_dir_all(&claude).unwrap(); std::fs::create_dir_all(&codex).unwrap();
        let secret = "LOCAL_SENTINEL_SECRET_123";
        std::fs::write(claude.join("settings.json"), format!(r#"{{"env":{{"ANTHROPIC_API_KEY":"{secret}","ANTHROPIC_MODEL":"claude-test"}}}}"#)).unwrap();
        std::fs::write(codex.join("auth.json"), format!("not-json-{secret}")).unwrap();
        std::fs::write(codex.join("config.toml"), "model = \"gpt-test\"\n").unwrap();
        let result = detect_in(&[], Some(&claude), Some(&codex));
        let serialized = serde_json::to_string(&result).unwrap();
        assert!(!serialized.contains(secret));
        assert!(!serialized.contains("settings.json"));
        assert_eq!(result[0].config.as_ref().unwrap().model.as_deref(), Some("claude-test"));
        assert_eq!(result[1].config.as_ref().unwrap().credential, Some("login"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn gemini_settings_report_auth_kind_and_model_only() {
        let text = r#"{"security":{"auth":{"selectedType":"gemini-api-key"}},"model":{"name":"gemini-2.5-pro"},"mcpServers":{"x":{"env":{"TOKEN":"SENTINEL_GEMINI_SECRET"}}}}"#;
        let value = parse_gemini_settings(text, "settings.json").unwrap();
        assert_eq!(value.credential, Some("env-key"));
        assert_eq!(value.api_key_env.as_deref(), Some("GEMINI_API_KEY"));
        assert_eq!(value.model.as_deref(), Some("gemini-2.5-pro"));
        assert!(!serde_json::to_string(&value).unwrap().contains("SENTINEL_GEMINI_SECRET"));
        let login = parse_gemini_settings(r#"{"selectedAuthType":"oauth-personal","model":"gemini-2.5-flash"}"#, "settings.json").unwrap();
        assert_eq!(login.credential, Some("login"));
        assert_eq!(login.model.as_deref(), Some("gemini-2.5-flash"));
        assert!(parse_gemini_settings("// comment\n{}", "settings.json").is_err());
    }

    #[test]
    fn short_credential_inside_url_is_not_returned() {
        let text = r#"{"env":{"ANTHROPIC_API_KEY":"abc","ANTHROPIC_BASE_URL":"https://relay.example/v1/abc"}}"#;
        let value = parse_claude_settings(text, "settings.json").unwrap();
        assert_eq!(value.base_url, None);
        assert_eq!(value.skipped, vec!["base-url-unsafe"]);
        assert!(!serde_json::to_string(&value).unwrap().contains("abc"));
    }

    #[test]
    fn header_secrets_are_not_repeated_in_importable_fields() {
        let text = r#"{"env":{"ANTHROPIC_CUSTOM_HEADERS":"x-secret: abc","ANTHROPIC_BASE_URL":"https://relay.example/abc"}}"#;
        let value = parse_claude_settings(text, "settings.json").unwrap();
        assert_eq!(value.base_url, None);
        assert!(!serde_json::to_string(&value).unwrap().contains("abc"));
        let codex = "model_provider = \"relay\"\n[model_providers.relay]\nbase_url = \"https://example.com/abc\"\nhttp_headers = { token = \"abc\" }\n";
        let value = parse_codex_config(codex, "config.toml", false).unwrap();
        assert_eq!(value.base_url, None);
        assert!(!serde_json::to_string(&value).unwrap().contains("abc"));
    }

}
