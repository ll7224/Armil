//! 把链接与 worktree 里的文件交给系统打开（偃师驾驶舱里点回复中的网址 / 文件路径时）。
//!
//! - 网址只认 http / https / mailto，交给默认浏览器 / 邮件应用；其他协议一律拒绝。
//! - 文件必须落在会话 worktree 里（按真实路径判断，符号链接逃逸也拒绝）；
//!   可能会被执行的文件（可执行位、App 包、.command 等）不直接打开，改为在 Finder 中显示。
use std::path::{Path, PathBuf};

/// 交给 `open` 会被执行、安装或转去打开别处的类型：一律改为在 Finder 中显示
const RUNNABLE_EXTENSIONS: &[&str] = &[
    "app", "command", "tool", "terminal", "workflow", "action", "jar", "pkg", "mpkg", "dmg", "prefpane", "mobileconfig",
    "webloc", "inetloc", "fileloc", "url", "shortcut", "scpt", "scptd", "applescript", "osax", "kext", "plugin", "bundle",
    "service", "saver", "qlgenerator", "mdimporter", "appex", "framework", "dylib", "so",
    // 装了 Python Launcher / 改过默认打开方式时，脚本会被直接运行
    "sh", "zsh", "bash", "csh", "ksh", "py",
];

/// 安装包或可执行 Bundle：即使指定用编辑器打开也改为在 Finder 中显示，避免误触发系统行为
const BUNDLE_OR_INSTALLER_EXTENSIONS: &[&str] = &[
    "app", "pkg", "mpkg", "dmg", "prefpane", "mobileconfig", "command", "terminal", "workflow", "action",
];

/// 允许从工作台「打开 ⌄」菜单唤起的外部应用白名单（绝不接受自由命令或任意应用名）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExternalApp {
    Finder,
    Default,
    VsCode,
    Cursor,
}

pub fn parse_external_app(raw: &str) -> Result<ExternalApp, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "finder" => Ok(ExternalApp::Finder),
        "default" => Ok(ExternalApp::Default),
        "vscode" => Ok(ExternalApp::VsCode),
        "cursor" => Ok(ExternalApp::Cursor),
        _ => Err("不支持的外部应用：仅允许 Finder、默认应用、VS Code 或 Cursor".into()),
    }
}

fn is_bundle_or_installer(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .as_deref()
        .is_some_and(|e| BUNDLE_OR_INSTALLER_EXTENSIONS.contains(&e))
}

pub fn check_url(url: &str) -> Result<(), String> {
    if url.len() > 4096 || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("链接无效".into());
    }
    let lower = url.to_ascii_lowercase();
    let web = (lower.starts_with("https://") || lower.starts_with("http://")) && url.split("://").nth(1).is_some_and(|rest| !rest.is_empty() && !rest.starts_with('/'));
    if web || (lower.starts_with("mailto:") && url.len() > 7) { Ok(()) } else { Err("只能打开 http、https 与 mailto 链接".into()) }
}

/// 解析目录根内的路径：相对路径按 root 解析，绝对路径须落在 root（或其真实路径）内
fn resolve_in_root(root_dir: &str, path: &str, missing_root_msg: &str, escape_msg: &str) -> Result<PathBuf, String> {
    let root = Path::new(root_dir);
    if !root.is_absolute() {
        return Err("目录路径必须为绝对路径".into());
    }
    if !root.exists() {
        return Err(missing_root_msg.into());
    }
    if !root.is_dir() {
        return Err("目标路径不是有效目录".into());
    }
    let real_root = root.canonicalize().map_err(|e| format!("无法读取目录：{e}"))?;
    if path.contains('\0') { return Err("路径无效".into()); }
    let requested = Path::new(path.trim());
    let candidate = if requested.is_absolute() { requested.to_path_buf() } else { root.join(requested) };
    let real = candidate.canonicalize().map_err(|_| format!("找不到文件：{path}"))?;
    if !real.starts_with(&real_root) {
        return Err(escape_msg.into());
    }
    Ok(real)
}

/// 解析 worktree 里的路径：相对路径按 worktree 根解析，绝对路径须在 worktree（或其真实路径）下
pub fn resolve(worktree: &str, path: &str) -> Result<PathBuf, String> {
    let missing_msg = if path.trim() == "." {
        "目录尚未创建或不存在于本机（首次创建 Worktree 会话后会自动生成；若连接的是远程核心，则无法直接打开本机 Finder）"
    } else {
        "本机找不到会话的 worktree，请确认核心与 Armil 在同一台电脑上"
    };
    resolve_in_root(
        worktree,
        path,
        missing_msg,
        "只能打开这次会话 worktree 里的文件",
    )
}

fn runnable(path: &Path) -> bool {
    let extension = path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase());
    if extension.as_deref().is_some_and(|e| RUNNABLE_EXTENSIONS.contains(&e)) { return true; }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if path.is_file() && std::fs::metadata(path).is_ok_and(|m| m.permissions().mode() & 0o111 != 0) { return true; }
    }
    false
}

/// 决定实际执行的 `open` 参数；返回 (参数, 是否改成了在 Finder 中显示)
pub fn open_arguments(real: &Path, reveal: bool) -> (Vec<String>, bool) {
    let path = real.to_string_lossy().into_owned();
    if reveal || runnable(real) { (vec!["-R".into(), path], true) } else { (vec![path], false) }
}

/// 按白名单应用决定 `open` 参数；返回 (参数, 是否改成了在 Finder 中显示)
pub fn open_app_arguments(real: &Path, app: ExternalApp) -> (Vec<String>, bool) {
    let path = real.to_string_lossy().into_owned();
    match app {
        ExternalApp::Finder => (vec!["-R".into(), path], true),
        ExternalApp::Default => open_arguments(real, false),
        ExternalApp::VsCode => {
            if is_bundle_or_installer(real) {
                (vec!["-R".into(), path], true)
            } else {
                (vec!["-a".into(), "Visual Studio Code".into(), path], false)
            }
        }
        ExternalApp::Cursor => {
            if is_bundle_or_installer(real) {
                (vec!["-R".into(), path], true)
            } else {
                (vec!["-a".into(), "Cursor".into(), path], false)
            }
        }
    }
}

fn run_open(arguments: &[String]) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let output = std::process::Command::new("/usr/bin/open").args(arguments).output().map_err(|e| format!("无法调用系统打开：{e}"))?;
        if output.status.success() { return Ok(()); }
        Err(format!("系统没能打开：{}", String::from_utf8_lossy(&output.stderr).trim()))
    }
    #[cfg(not(target_os = "macos"))]
    { let _ = arguments; Err("打开链接与文件目前仅支持 macOS".into()) }
}

pub fn open_url(url: &str) -> Result<(), String> {
    check_url(url)?;
    run_open(&[url.to_string()])
}

pub fn open_path(worktree: &str, path: &str, reveal: bool) -> Result<&'static str, String> {
    let real = resolve(worktree, path)?;
    let (arguments, revealed) = open_arguments(&real, reveal);
    run_open(&arguments)?;
    Ok(if revealed { "revealed" } else { "opened" })
}

/// 按白名单应用打开会话 worktree 里的文件或目录（严格路径边界 + 符号链接防逃逸 + 白名单应用校验）
pub fn open_path_with_app(worktree: &str, path: &str, app: &str) -> Result<&'static str, String> {
    let parsed = parse_external_app(app)?;
    let real = resolve(worktree, path)?;
    let (arguments, revealed) = open_app_arguments(&real, parsed);
    run_open(&arguments).map_err(|err| match parsed {
        ExternalApp::VsCode if err.contains("Unable to find application") => "本机未安装 Visual Studio Code，无法打开该文件".into(),
        ExternalApp::Cursor if err.contains("Unable to find application") => "本机未安装 Cursor，无法打开该文件".into(),
        _ => err,
    })?;
    Ok(if revealed { "revealed" } else { "opened" })
}

/// 在给定 Applications 目录列表中探测已安装的受支持编辑器；只读 `Path::exists()`，不执行外部进程
pub fn detect_external_apps_in(app_dirs: &[PathBuf]) -> Vec<&'static str> {
    let mut apps = vec!["finder", "default"];
    if app_dirs.iter().any(|dir| dir.join("Visual Studio Code.app").exists()) {
        apps.push("vscode");
    }
    if app_dirs.iter().any(|dir| dir.join("Cursor.app").exists()) {
        apps.push("cursor");
    }
    apps
}

/// 探测本机可用的外部打开目标（固定含 finder / default，按本机安装情况附带 vscode / cursor）
pub fn available_external_apps() -> Vec<&'static str> {
    #[cfg(target_os = "macos")]
    {
        let mut dirs = vec![PathBuf::from("/Applications")];
        if let Ok(home) = std::env::var("HOME") {
            if !home.is_empty() {
                dirs.push(PathBuf::from(home).join("Applications"));
            }
        }
        detect_external_apps_in(&dirs)
    }
    #[cfg(not(target_os = "macos"))]
    {
        vec!["finder", "default"]
    }
}

/// 校验并解析一个已存在的本机项目目录（绝对路径、无 NUL、存在且为目录）
pub fn resolve_project_dir(workspace_dir: &str) -> Result<PathBuf, String> {
    if workspace_dir.is_empty() || workspace_dir.contains('\0') {
        return Err("项目目录路径无效".into());
    }
    let dir = Path::new(workspace_dir);
    if !dir.is_absolute() {
        return Err("项目目录路径必须为绝对路径".into());
    }
    if !dir.exists() {
        return Err("本机找不到该项目目录，请确认目录存在且核心与 Armil 在同一台电脑上".into());
    }
    if !dir.is_dir() {
        return Err("目标路径不是有效目录".into());
    }
    let real = dir.canonicalize().map_err(|e| format!("无法读取项目目录：{e}"))?;
    if !real.is_dir() {
        return Err("目标路径不是有效目录".into());
    }
    Ok(real)
}

/// 决定在 Finder 中打开项目目录的参数；普通目录直接进入窗口，`.app` 等可执行包改为 `-R` 高亮以防误启动
pub fn open_project_finder_arguments(real: &Path) -> Vec<String> {
    let path = real.to_string_lossy().into_owned();
    if runnable(real) { vec!["-R".into(), path] } else { vec![path] }
}

/// 在 Finder 中打开本地项目目录
pub fn open_project_in_finder(workspace_dir: &str) -> Result<(), String> {
    let real = resolve_project_dir(workspace_dir)?;
    let arguments = open_project_finder_arguments(&real);
    run_open(&arguments)
}

/// 仅在 Finder 中显示 Skill 目录或文件（始终 `-R`，绝不直接执行任何文件）
pub fn reveal_skill_path(root: &str, path: &str) -> Result<&'static str, String> {
    let real = resolve_in_root(
        root,
        path,
        "本机找不到该技能目录，请确认核心与 Armil 在同一台电脑上",
        "路径超出该技能目录范围，已拒绝在 Finder 中显示",
    )?;
    let (arguments, _) = open_arguments(&real, true);
    run_open(&arguments)?;
    Ok("revealed")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_web_and_mail_links_are_accepted() {
        for ok in ["https://example.com/a?b=1#c", "http://127.0.0.1:1420/", "mailto:someone@example.com"] { assert!(check_url(ok).is_ok(), "{ok}"); }
        for bad in ["javascript:alert(1)", "file:///etc/passwd", "vscode://file/x", "https://", "https:///etc", "https://a b", "-a Calculator", "smb://host/share", "mailto:"] {
            assert!(check_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn paths_stay_inside_the_worktree_and_runnable_files_are_only_revealed() {
        let root = std::env::temp_dir().join(format!("agent-os-open-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let worktree = root.join("work tree");
        std::fs::create_dir_all(worktree.join("src")).unwrap();
        std::fs::write(worktree.join("src/a.md"), "x").unwrap();
        std::fs::write(worktree.join("run.command"), "x").unwrap();
        std::fs::write(worktree.join("tool"), "x").unwrap();
        std::fs::write(root.join("outside.md"), "x").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(worktree.join("tool"), std::fs::Permissions::from_mode(0o755)).unwrap();
            std::os::unix::fs::symlink(root.join("outside.md"), worktree.join("escape.md")).unwrap();
        }
        let base = worktree.to_str().unwrap();
        let real = resolve(base, "src/a.md").unwrap();
        assert_eq!(open_arguments(&real, false), (vec![real.to_string_lossy().into_owned()], false));
        assert!(open_arguments(&real, true).1);
        let absolute = worktree.join("src/a.md");
        assert!(resolve(base, absolute.to_str().unwrap()).is_ok());
        assert!(open_arguments(&resolve(base, "run.command").unwrap(), false).1, ".command 只在 Finder 中显示");
        #[cfg(unix)]
        {
            assert!(open_arguments(&resolve(base, "tool").unwrap(), false).1, "可执行文件只在 Finder 中显示");
            assert!(resolve(base, "escape.md").is_err(), "符号链接逃逸被拒绝");
        }
        assert!(resolve(base, "../outside.md").is_err());
        assert!(resolve(base, root.join("outside.md").to_str().unwrap()).is_err());
        assert!(resolve(base, "missing.md").is_err());
        assert!(resolve("relative", "src/a.md").is_err());
        let missing_root = root.join("not-yet-created");
        let missing_root_err = resolve(missing_root.to_str().unwrap(), ".").unwrap_err();
        assert!(missing_root_err.contains("目录尚未创建"), "got: {missing_root_err}");
        assert!(!missing_root.exists(), "must not mkdir missing worktree root");
        let file_as_root_err = resolve(root.join("outside.md").to_str().unwrap(), ".").unwrap_err();
        assert!(file_as_root_err.contains("不是有效目录"), "got: {file_as_root_err}");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn project_finder_validates_directory_boundaries_and_does_not_launch_app_bundles() {
        let root = std::env::temp_dir().join(format!("agent-os-project-finder-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let project = root.join("my project 中文");
        let app_bundle = root.join("Fake.app");
        let file = root.join("plain.txt");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&app_bundle).unwrap();
        std::fs::write(&file, "x").unwrap();

        let real_project = resolve_project_dir(project.to_str().unwrap()).unwrap();
        assert_eq!(real_project, project.canonicalize().unwrap());
        assert_eq!(open_project_finder_arguments(&real_project), vec![real_project.to_string_lossy().into_owned()]);

        let real_bundle = resolve_project_dir(app_bundle.to_str().unwrap()).unwrap();
        assert_eq!(open_project_finder_arguments(&real_bundle), vec!["-R".to_string(), real_bundle.to_string_lossy().into_owned()]);

        #[cfg(unix)]
        {
            let dir_link = root.join("project-link");
            let file_link = root.join("file-link");
            std::os::unix::fs::symlink(&project, &dir_link).unwrap();
            std::os::unix::fs::symlink(&file, &file_link).unwrap();
            assert_eq!(resolve_project_dir(dir_link.to_str().unwrap()).unwrap(), real_project);
            assert!(resolve_project_dir(file_link.to_str().unwrap()).is_err(), "指向文件的软链接应被拒绝");
        }

        assert!(resolve_project_dir("").is_err());
        assert!(resolve_project_dir("relative/path").is_err());
        assert!(resolve_project_dir(&format!("{}\0tail", project.to_str().unwrap())).is_err());
        assert!(resolve_project_dir(file.to_str().unwrap()).unwrap_err().contains("不是有效目录"));
        let missing = root.join("missing-project");
        assert!(resolve_project_dir(missing.to_str().unwrap()).unwrap_err().contains("找不到该项目目录"));
        assert!(!missing.exists(), "校验不得创建缺失目录");

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn whitelisted_external_apps_enforce_app_and_path_boundaries() {
        assert_eq!(parse_external_app("finder").unwrap(), ExternalApp::Finder);
        assert_eq!(parse_external_app("DEFAULT").unwrap(), ExternalApp::Default);
        assert_eq!(parse_external_app("vscode").unwrap(), ExternalApp::VsCode);
        assert_eq!(parse_external_app("cursor").unwrap(), ExternalApp::Cursor);
        for bad in ["", "terminal", "Safari", "-a Calculator", "vscode;rm -rf /", "sh"] {
            assert!(parse_external_app(bad).is_err(), "should reject app: {bad}");
        }

        let root = std::env::temp_dir().join(format!("agent-os-ext-apps-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let worktree = root.join("wt");
        let apps_dir = root.join("Apps");
        std::fs::create_dir_all(worktree.join("src")).unwrap();
        std::fs::create_dir_all(apps_dir.join("Cursor.app")).unwrap();
        std::fs::write(worktree.join("src/index.ts"), "export {};").unwrap();
        std::fs::write(worktree.join("deploy.sh"), "#!/bin/sh\necho hi").unwrap();
        std::fs::write(worktree.join("installer.dmg"), "dmg").unwrap();
        std::fs::write(root.join("outside.ts"), "secret").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(worktree.join("deploy.sh"), std::fs::Permissions::from_mode(0o755)).unwrap();
            std::os::unix::fs::symlink(root.join("outside.ts"), worktree.join("escape.ts")).unwrap();
        }

        let ts_file = resolve(worktree.to_str().unwrap(), "src/index.ts").unwrap();
        let sh_file = resolve(worktree.to_str().unwrap(), "deploy.sh").unwrap();
        let dmg_file = resolve(worktree.to_str().unwrap(), "installer.dmg").unwrap();

        assert_eq!(open_app_arguments(&ts_file, ExternalApp::Finder), (vec!["-R".into(), ts_file.to_string_lossy().into_owned()], true));
        assert_eq!(open_app_arguments(&ts_file, ExternalApp::VsCode), (vec!["-a".into(), "Visual Studio Code".into(), ts_file.to_string_lossy().into_owned()], false));
        assert_eq!(open_app_arguments(&ts_file, ExternalApp::Cursor), (vec!["-a".into(), "Cursor".into(), ts_file.to_string_lossy().into_owned()], false));
        // 可执行脚本：默认打开仍只 reveal，但在编辑器中打开源代码是安全的
        assert!(open_app_arguments(&sh_file, ExternalApp::Default).1);
        assert!(!open_app_arguments(&sh_file, ExternalApp::VsCode).1);
        // 安装包 / Bundle 即使指定编辑器也降级为 Finder reveal
        assert!(open_app_arguments(&dmg_file, ExternalApp::VsCode).1);
        assert!(open_app_arguments(&dmg_file, ExternalApp::Cursor).1);

        // 未知应用与越界路径在调用 /usr/bin/open 前即被拒绝
        assert!(open_path_with_app(worktree.to_str().unwrap(), "src/index.ts", "Calculator").is_err());
        assert!(open_path_with_app(worktree.to_str().unwrap(), "../outside.ts", "vscode").is_err());
        #[cfg(unix)]
        assert!(open_path_with_app(worktree.to_str().unwrap(), "escape.ts", "cursor").is_err());

        assert_eq!(detect_external_apps_in(&[apps_dir.clone()]), vec!["finder", "default", "cursor"]);
        std::fs::create_dir_all(apps_dir.join("Visual Studio Code.app")).unwrap();
        assert_eq!(detect_external_apps_in(&[apps_dir]), vec!["finder", "default", "vscode", "cursor"]);

        std::fs::remove_dir_all(root).unwrap();
    }
}
