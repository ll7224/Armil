//! 系统打开的统一入口：真实路径边界 → 目标风险 → 应用身份 → 独立 argv。
//! 发现结果只用于菜单；不接受前端提供的程序、Bundle ID、CLI 参数或 Shell 片段。
mod discovery;

use crate::session_terminal::TerminalApp;
pub(crate) use discovery::VerifiedApp;
use serde::Serialize;
use std::ffi::OsString;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Adapter {
    Reveal,
    FinderOpen,
    Default,
    Code,
    PathLine,
    JetBrains,
    Xcode,
    Terminal(TerminalApp),
    Git,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Category {
    Filesystem,
    Editor,
    Terminal,
    Git,
}

#[derive(Debug)]
pub(crate) struct TrustedAppSpec {
    pub(crate) id: &'static str,
    label: &'static str,
    category: Category,
    pub(crate) adapter: Adapter,
    bundle_ids: &'static [&'static str],
    app_names: &'static [&'static str],
    cli_paths: &'static [&'static str],
}

const fn app(
    id: &'static str,
    label: &'static str,
    adapter: Adapter,
    bundle_ids: &'static [&'static str],
    app_names: &'static [&'static str],
    cli_paths: &'static [&'static str],
) -> TrustedAppSpec {
    let category = match adapter {
        Adapter::Reveal | Adapter::FinderOpen | Adapter::Default => Category::Filesystem,
        Adapter::Code | Adapter::PathLine | Adapter::JetBrains | Adapter::Xcode => Category::Editor,
        Adapter::Terminal(_) => Category::Terminal,
        Adapter::Git => Category::Git,
    };
    TrustedAppSpec { id, label, category, adapter, bundle_ids, app_names, cli_paths }
}

// 每项的标识、候选安装名和允许直调的 Bundle 内路径均为编译期常量。
#[rustfmt::skip]
static TRUSTED_APPS: &[TrustedAppSpec] = &[
    app("finder", "Finder", Adapter::Reveal, &[], &[], &[]),
    app("finder-reveal", "在 Finder 中显示", Adapter::Reveal, &[], &[], &[]),
    app("finder-open", "在 Finder 中打开", Adapter::FinderOpen, &[], &[], &[]),
    app("default", "默认应用", Adapter::Default, &[], &[], &[]),

    app("vscode", "Visual Studio Code", Adapter::Code, &["com.microsoft.VSCode"],
        &["Visual Studio Code.app"], &["Contents/Resources/app/bin/code"]),
    app("cursor", "Cursor", Adapter::Code, &["com.todesktop.230313mzl4w4u92"],
        &["Cursor.app"], &["Contents/Resources/app/bin/cursor", "Contents/Resources/app/bin/code"]),
    app("vscode-insiders", "Visual Studio Code Insiders", Adapter::Code, &["com.microsoft.VSCodeInsiders"],
        &["Visual Studio Code - Insiders.app"], &["Contents/Resources/app/bin/code-insiders"]),
    app("zed", "Zed", Adapter::PathLine, &["dev.zed.Zed"],
        &["Zed.app"], &["Contents/MacOS/cli"]),
    app("windsurf", "Windsurf", Adapter::Code, &["com.exafunction.windsurf"],
        &["Windsurf.app"], &["Contents/Resources/app/bin/windsurf"]),
    app("antigravity", "Antigravity", Adapter::Code, &["com.google.antigravity-ide", "com.google.antigravity"],
        &["Antigravity IDE.app", "Antigravity.app"], &["Contents/Resources/app/bin/antigravity-ide", "Contents/Resources/app/bin/antigravity"]),
    app("xcode", "Xcode", Adapter::Xcode, &["com.apple.dt.Xcode"], &["Xcode.app"], &[]),
    app("sublime", "Sublime Text", Adapter::PathLine, &["com.sublimetext.4", "com.sublimetext.3"],
        &["Sublime Text.app"], &["Contents/SharedSupport/bin/subl"]),
    app("webstorm", "WebStorm", Adapter::JetBrains, &["com.jetbrains.WebStorm"],
        &["WebStorm.app"], &["Contents/MacOS/webstorm"]),
    app("intellij", "IntelliJ IDEA", Adapter::JetBrains, &["com.jetbrains.intellij", "com.jetbrains.intellij.ce"],
        &["IntelliJ IDEA.app", "IntelliJ IDEA CE.app"], &["Contents/MacOS/idea"]),
    app("pycharm", "PyCharm", Adapter::JetBrains, &["com.jetbrains.pycharm", "com.jetbrains.pycharm.ce"],
        &["PyCharm.app", "PyCharm CE.app"], &["Contents/MacOS/pycharm"]),
    app("goland", "GoLand", Adapter::JetBrains, &["com.jetbrains.goland"],
        &["GoLand.app"], &["Contents/MacOS/goland"]),
    app("rustrover", "RustRover", Adapter::JetBrains, &["com.jetbrains.rustrover"],
        &["RustRover.app"], &["Contents/MacOS/rustrover"]),

    app("terminal", "Terminal", Adapter::Terminal(TerminalApp::Terminal),
        &["com.apple.Terminal"], &["Terminal.app"], &[]),
    app("ghostty", "Ghostty", Adapter::Terminal(TerminalApp::Ghostty),
        &["com.mitchellh.ghostty"], &["Ghostty.app"], &[]),
    app("iterm", "iTerm2", Adapter::Terminal(TerminalApp::Iterm),
        &["com.googlecode.iterm2"], &["iTerm.app", "iTerm2.app"], &[]),
    app("warp", "Warp", Adapter::Terminal(TerminalApp::Warp),
        &["dev.warp.Warp-Stable"], &["Warp.app"], &[]),
    app("wezterm", "WezTerm", Adapter::Terminal(TerminalApp::Wezterm),
        &["com.github.wez.wezterm"], &["WezTerm.app"], &["Contents/MacOS/wezterm"]),
    app("kitty", "kitty", Adapter::Terminal(TerminalApp::Kitty),
        &["net.kovidgoyal.kitty"], &["kitty.app"], &["Contents/MacOS/kitty"]),
    app("alacritty", "Alacritty", Adapter::Terminal(TerminalApp::Alacritty),
        &["org.alacritty"], &["Alacritty.app"], &["Contents/MacOS/alacritty"]),

    app("fork", "Fork", Adapter::Git, &["com.DanPristupov.Fork"], &["Fork.app"], &[]),
    app("tower", "Tower", Adapter::Git, &["com.fournova.Tower3"], &["Tower.app"], &[]),
    app("github-desktop", "GitHub Desktop", Adapter::Git, &["com.github.GitHubClient"], &["GitHub Desktop.app"], &[]),
    app("sourcetree", "Sourcetree", Adapter::Git, &["com.torusknot.SourceTreeNotMAS", "com.torusknot.SourceTree"],
        &["Sourcetree.app", "SourceTree.app"], &[]),
];

pub(crate) fn parse_external_app(raw: &str) -> Result<&'static TrustedAppSpec, String> {
    TRUSTED_APPS.iter().find(|app| app.id.eq_ignore_ascii_case(raw.trim())).ok_or_else(|| "不支持的外部应用".into())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalAppDescriptor {
    id: &'static str,
    label: &'static str,
    category: Category,
    open_file: bool,
    open_directory: bool,
    goto_line: bool,
    goto_column: bool,
    native_resume: bool,
    copy_only: bool,
    git_root_only: bool,
}

impl TrustedAppSpec {
    fn descriptor(&self, has_cli: bool, registered: bool) -> ExternalAppDescriptor {
        let native_resume = registered && matches!(self.adapter, Adapter::Terminal(app) if app.native_resume());
        let goto_line = self.category == Category::Editor && has_cli;
        ExternalAppDescriptor {
            id: self.id,
            label: self.label,
            category: self.category,
            open_file: matches!(self.adapter, Adapter::Reveal | Adapter::Default) || self.category == Category::Editor,
            open_directory: true,
            goto_line,
            goto_column: goto_line && self.adapter != Adapter::Xcode,
            native_resume,
            copy_only: self.category == Category::Terminal && !native_resume,
            git_root_only: self.adapter == Adapter::Git,
        }
    }

    pub(crate) fn verify(&self) -> Result<VerifiedApp, String> {
        discovery::system().verify(self)
    }
}

/// 旧菜单只理解四个 ID。新版列表另行报告真实可用的行列和续接能力。
fn legacy_apps(resolver: &discovery::Resolver<'_>) -> Vec<&'static str> {
    TRUSTED_APPS
        .iter()
        .filter(|app| matches!(app.id, "finder" | "default" | "vscode" | "cursor") && resolver.detected(app))
        .map(|app| app.id)
        .collect()
}

pub fn available_external_apps() -> Vec<&'static str> {
    legacy_apps(&discovery::system())
}

fn descriptors(resolver: &discovery::Resolver<'_>) -> Vec<ExternalAppDescriptor> {
    TRUSTED_APPS
        .iter()
        .filter_map(|spec| {
            if spec.category == Category::Filesystem {
                return Some(spec.descriptor(false, false));
            }
            let verified = resolver.verify(spec).ok()?;
            let has_cli = if spec.adapter == Adapter::Xcode {
                system_xed().is_ok_and(|path| path.is_some())
            } else {
                verified.cli.is_some()
            };
            Some(spec.descriptor(has_cli, verified.registered))
        })
        .collect()
}

pub fn list_external_apps() -> Vec<ExternalAppDescriptor> {
    descriptors(&discovery::system())
}

pub fn check_url(url: &str) -> Result<(), String> {
    if url.len() > 4096 || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("链接无效".into());
    }
    let lower = url.to_ascii_lowercase();
    let web = (lower.starts_with("https://") || lower.starts_with("http://"))
        && url.split("://").nth(1).is_some_and(|rest| !rest.is_empty() && !rest.starts_with('/'));
    if web || (lower.starts_with("mailto:") && url.len() > 7) {
        Ok(())
    } else {
        Err("只能打开 http、https 与 mailto 链接".into())
    }
}

/// 保留路径中的空格（包括首尾空格）。"." 是显式选择根目录，空字符串不是。
fn resolve_in_root(root_dir: &str, path: &str, missing: &str, escape: &str) -> Result<(PathBuf, PathBuf), String> {
    if path.is_empty() || path.contains('\0') || root_dir.contains('\0') {
        return Err("路径无效".into());
    }
    let root = Path::new(root_dir);
    if !root.is_absolute() {
        return Err("目录路径必须为绝对路径".into());
    }
    let root = root.canonicalize().map_err(|_| missing)?;
    if !root.is_dir() {
        return Err("目标路径不是有效目录".into());
    }
    // join 对绝对路径保留原义，仍按最终的 realpath 做根边界校验。
    let real = root.join(path).canonicalize().map_err(|_| format!("找不到文件：{path}"))?;
    if !real.starts_with(&root) {
        return Err(escape.into());
    }
    Ok((root, real))
}

fn worktree_target(worktree: &str, path: &str) -> Result<(PathBuf, PathBuf), String> {
    let missing = if path == "." {
        "目录尚未创建或不存在于本机（首次创建 Worktree 会话后会自动生成；若连接的是远程核心，则无法直接打开本机 Finder）"
    } else {
        "本机找不到会话的 worktree，请确认核心与 Armil 在同一台电脑上"
    };
    resolve_in_root(worktree, path, missing, "只能打开这次会话 worktree 里的文件")
}

pub fn resolve(worktree: &str, path: &str) -> Result<PathBuf, String> {
    worktree_target(worktree, path).map(|(_, real)| real)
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

// 安装包、可执行 Bundle、系统动作和外部跳转文件即使指定编辑器也只允许 Finder 定位。
const REVEAL_ONLY: &[&str] = &[
    "app",
    "command",
    "tool",
    "terminal",
    "workflow",
    "action",
    "jar",
    "pkg",
    "mpkg",
    "dmg",
    "prefpane",
    "mobileconfig",
    "webloc",
    "inetloc",
    "fileloc",
    "url",
    "shortcut",
    "scpt",
    "scptd",
    "applescript",
    "osax",
    "kext",
    "plugin",
    "bundle",
    "service",
    "saver",
    "qlgenerator",
    "mdimporter",
    "appex",
    "framework",
    "dylib",
    "so",
    "exe",
    "msi",
    "com",
    "appinstaller",
];
const SOURCE_SCRIPTS: &[&str] = &[
    "sh",
    "zsh",
    "bash",
    "csh",
    "tcsh",
    "ksh",
    "fish",
    "py",
    "pyw",
    "rb",
    "pl",
    "php",
    "lua",
    "js",
    "mjs",
    "cjs",
    "jxa",
    "tcl",
    "ps1",
    "bat",
    "cmd",
    "vbs",
    "wsh",
    "osascript",
];

#[derive(Debug, PartialEq, Eq)]
enum Risk {
    Ordinary,
    SourceScript,
    RevealOnly,
}

fn classify(real: &Path) -> Risk {
    let ext = real
        .file_name()
        .and_then(|s| s.to_str())
        .and_then(|s| s.rsplit_once('.'))
        .map(|(_, ext)| ext.trim_end().to_ascii_lowercase())
        .unwrap_or_default();
    if REVEAL_ONLY.contains(&ext.as_str()) {
        return Risk::RevealOnly;
    }
    if real.is_dir() {
        return Risk::Ordinary;
    }
    if !real.is_file() {
        return Risk::RevealOnly;
    }

    // 同时识别无扩展名的 shebang 和伪装成脚本的二进制程序。读不到时保守地仅定位。
    let mut header = [0; 512];
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let Ok(n) = options.open(real).and_then(|mut f| f.read(&mut header)) else {
        return Risk::RevealOnly;
    };
    let head = &header[..n];
    let script = SOURCE_SCRIPTS.contains(&ext.as_str()) || head.starts_with(b"#!");
    if script || discovery::is_executable(real) {
        if head.contains(&0) {
            Risk::RevealOnly
        } else {
            Risk::SourceScript
        }
    } else {
        Risk::Ordinary
    }
}

pub(crate) fn check_terminal_dir(dir: &Path) -> Result<(), String> {
    if !dir.is_dir() || classify(dir) != Risk::Ordinary {
        return Err("只能在普通目录中打开终端".into());
    }
    Ok(())
}

/// 有 .git 不一定是仓库；用 Git 确认真实顶层目录，不能把祖先仓库、裸库或无效 gitfile 当成目标。
fn is_git_root(dir: &Path) -> bool {
    if !dir.is_dir() || !dir.join(".git").symlink_metadata().is_ok_and(|m| m.is_dir() || m.is_file()) {
        return false;
    }
    let Ok(output) = git_in(dir).args(["rev-parse", "--is-inside-work-tree", "--show-toplevel"]).output() else {
        return false;
    };
    output.status.success()
        && output.stdout.strip_prefix(b"true\n").and_then(|s| s.strip_suffix(b"\n"))
            == Some(dir.as_os_str().as_encoded_bytes())
}

fn git_in(dir: &Path) -> Command {
    // 不继承 GIT_DIR、GIT_WORK_TREE、命令行配置等能改写仓库归属的环境变量。
    let mut git = Command::new("/usr/bin/git");
    git.env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("TMPDIR", std::env::temp_dir())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .args(["--no-optional-locks", "-C"])
        .arg(dir);
    git
}

#[derive(Clone, Copy, Debug)]
struct Position {
    line: u32,
    column: Option<u32>,
}

fn position(line: Option<u32>, column: Option<u32>) -> Result<Option<Position>, String> {
    const MAX: u32 = 10_000_000;
    if line.into_iter().chain(column).any(|n| !(1..=MAX).contains(&n)) {
        return Err(format!("行号与列号必须在 1 到 {MAX} 之间"));
    }
    if column.is_some() && line.is_none() {
        return Err("指定列号时必须同时指定行号".into());
    }
    Ok(line.map(|line| Position { line, column }))
}

fn goto_arguments(adapter: Adapter, root: Option<&Path>, path: &Path, pos: Position) -> Vec<OsString> {
    let mut args = Vec::new();
    match adapter {
        Adapter::Code | Adapter::PathLine => {
            if adapter == Adapter::Code {
                if let Some(root) = root {
                    args.push(root.into());
                }
                args.push("--goto".into());
            }
            let mut target = path.as_os_str().to_owned();
            target.push(format!(":{}", pos.line));
            if let Some(column) = pos.column {
                target.push(format!(":{column}"));
            }
            args.push(target);
        }
        Adapter::JetBrains | Adapter::Xcode => {
            args.push("--line".into());
            args.push(pos.line.to_string().into());
            if let (Adapter::JetBrains, Some(column)) = (adapter, pos.column) {
                args.push("--column".into());
                args.push(column.to_string().into());
            }
            args.push(path.into());
        }
        _ => unreachable!("只有编辑器可请求行列跳转"),
    }
    args
}

fn system_xed() -> Result<Option<PathBuf>, String> {
    let xed = Path::new("/usr/bin/xed");
    match xed.symlink_metadata() {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Ok(_) if xed.canonicalize().is_ok_and(|p| p.starts_with("/usr/bin") && discovery::is_executable(&p)) => {
            Ok(Some(xed.to_owned()))
        }
        _ => Err("系统 xed 路径校验失败".into()),
    }
}

/// open 是短命的系统派发器；编辑器/终端 CLI 可能本身就是 GUI 主进程。
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Launch {
    Open(Vec<OsString>),
    Cli(PathBuf, Vec<OsString>),
}

impl VerifiedApp {
    pub(crate) fn open_bundle(&self, path: &Path) -> Launch {
        Launch::Open(vec!["-a".into(), self.bundle.as_os_str().into(), path.into()])
    }
}

impl Launch {
    pub(crate) fn dispatch(self) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            match self {
                Self::Open(args) => {
                    let status = Command::new("/usr/bin/open")
                        .args(args)
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status()
                        .map_err(|e| format!("无法调用系统打开：{e}"))?;
                    if !status.success() {
                        return Err(format!("系统未能打开目标（{status}）"));
                    }
                }
                Self::Cli(program, args) => {
                    let mut child = Command::new(program)
                        .args(args)
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .spawn()
                        .map_err(|e| format!("无法启动外部应用：{e}"))?;
                    // 只派发一次。回收常驻子进程不占用 Tauri IPC 线程，也不因结果不确定重开窗口。
                    std::thread::spawn(move || {
                        let _ = child.wait();
                    });
                }
            }
            Ok(())
        }
        #[cfg(not(target_os = "macos"))]
        {
            Err("外部打开目前仅支持 macOS".into())
        }
    }
}

pub fn open_url(url: &str) -> Result<(), String> {
    check_url(url)?;
    Launch::Open(vec![url.into()]).dispatch()
}

#[derive(Debug, PartialEq, Eq)]
struct OpenPlan {
    launch: Launch,
    revealed: bool,
}

impl OpenPlan {
    fn reveal(real: &Path) -> Self {
        Self { launch: Launch::Open(vec!["-R".into(), real.into()]), revealed: true }
    }

    fn dispatch(self) -> Result<&'static str, String> {
        self.launch.dispatch()?;
        Ok(if self.revealed { "revealed" } else { "opened" })
    }
}

fn plan(
    resolver: &discovery::Resolver<'_>,
    spec: &TrustedAppSpec,
    root: Option<&Path>,
    real: &Path,
    pos: Option<Position>,
) -> Result<OpenPlan, String> {
    let launch = match spec.adapter {
        Adapter::Reveal => return Ok(OpenPlan::reveal(real)),
        Adapter::FinderOpen => {
            if !real.is_dir() || classify(real) != Risk::Ordinary {
                return Ok(OpenPlan::reveal(real));
            }
            Launch::Open(vec!["-b".into(), "com.apple.finder".into(), real.into()])
        }
        Adapter::Default => {
            if classify(real) != Risk::Ordinary {
                return Ok(OpenPlan::reveal(real));
            }
            Launch::Open(vec![real.into()])
        }
        Adapter::Terminal(terminal) => {
            check_terminal_dir(real)?;
            terminal.directory_launch(&resolver.verify(spec)?, real)
        }
        Adapter::Git => {
            if !real.is_dir() || classify(real) != Risk::Ordinary || !is_git_root(real) {
                return Err("只能在有效的 Git 工作区根目录中打开 Git 客户端".into());
            }
            resolver.verify(spec)?.open_bundle(real)
        }
        editor => {
            if classify(real) == Risk::RevealOnly {
                return Ok(OpenPlan::reveal(real));
            }
            let app = resolver.verify(spec)?;
            match pos.filter(|_| real.is_file()) {
                Some(pos) => {
                    let cli = if editor == Adapter::Xcode { system_xed()? } else { app.cli.clone() };
                    match cli {
                        Some(cli) => Launch::Cli(cli, goto_arguments(editor, root, real, pos)),
                        None => app.open_bundle(real),
                    }
                }
                None => app.open_bundle(real),
            }
        }
    };
    Ok(OpenPlan { launch, revealed: false })
}

pub fn open_worktree_target(
    worktree: &str,
    path: &str,
    app: &str,
    line: Option<u32>,
    column: Option<u32>,
) -> Result<&'static str, String> {
    let spec = parse_external_app(app)?;
    let pos = position(line, column)?;
    let (root, real) = worktree_target(worktree, path)?;
    plan(&discovery::system(), spec, Some(&root), &real, pos)?.dispatch()
}

pub fn open_project_with_app(workspace_dir: &str, app: &str) -> Result<&'static str, String> {
    let spec = parse_external_app(app)?;
    let real = resolve_project_dir(workspace_dir)?;
    plan(&discovery::system(), spec, None, &real, None)?.dispatch()
}

pub fn open_path(worktree: &str, path: &str, reveal: bool) -> Result<&'static str, String> {
    open_path_with_app(worktree, path, if reveal { "finder" } else { "default" })
}

pub fn open_path_with_app(worktree: &str, path: &str, app: &str) -> Result<&'static str, String> {
    open_worktree_target(worktree, path, app, None, None)
}

pub fn open_project_in_finder(workspace_dir: &str) -> Result<(), String> {
    open_project_with_app(workspace_dir, "finder-open").map(|_| ())
}

pub fn reveal_skill_path(root: &str, path: &str) -> Result<&'static str, String> {
    let (_, real) = resolve_in_root(
        root,
        path,
        "本机找不到该技能目录，请确认核心与 Armil 在同一台电脑上",
        "路径超出该技能目录范围，已拒绝在 Finder 中显示",
    )?;
    OpenPlan::reveal(&real).dispatch()
}

#[cfg(test)]
mod tests;
