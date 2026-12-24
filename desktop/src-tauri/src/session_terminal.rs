//! 打开目录只做一次应用派发。终端续接单独校验引擎、会话、cwd 和终端能力。
use crate::open_external::{self, Adapter, Launch, TrustedAppSpec, VerifiedApp};
use serde::Serialize;
use std::path::{Component, Path, PathBuf};

const TERMINAL_SCRIPT: &str = r#"on run argv
    tell application id "com.apple.Terminal"
        activate
        do script (item 1 of argv)
    end tell
end run"#;

const ITERM_SCRIPT: &str = r#"on run argv
    set resumeLine to item 1 of argv
    tell application id "com.googlecode.iterm2"
        activate
        set resumeWindow to (create window with default profile)
        tell current session of resumeWindow to write text resumeLine
    end tell
end run"#;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TerminalApp {
    Terminal,
    Ghostty,
    Iterm,
    Warp,
    Wezterm,
    Kitty,
    Alacritty,
}

impl TerminalApp {
    fn parse(id: Option<&str>) -> Result<(Self, &'static TrustedAppSpec), String> {
        let spec = open_external::parse_external_app(id.unwrap_or("terminal"))?;
        match spec.adapter {
            Adapter::Terminal(app) => Ok((app, spec)),
            _ => Err("请选择支持的终端应用".into()),
        }
    }

    fn resume_script(self) -> Option<&'static str> {
        match self {
            Self::Terminal => Some(TERMINAL_SCRIPT),
            Self::Iterm => Some(ITERM_SCRIPT),
            _ => None,
        }
    }

    pub(crate) fn native_resume(self) -> bool {
        self.resume_script().is_some()
    }

    pub(crate) fn directory_launch(self, app: &VerifiedApp, dir: &Path) -> Launch {
        if let Some(cli) = &app.cli {
            let args = match self {
                Self::Wezterm => vec!["start".into(), "--cwd".into(), dir.into()],
                Self::Kitty => vec!["--directory".into(), dir.into()],
                Self::Alacritty => vec!["--working-directory".into(), dir.into()],
                _ => unreachable!("仅 WezTerm、kitty、Alacritty 允许直调终端 CLI"),
            };
            return Launch::Cli(cli.clone(), args);
        }
        // 仅在 LaunchServices 解析的就是本次核验对象时使用 -b。兜底发现的应用按真实路径打开。
        if app.registered {
            Launch::Open(vec!["-b".into(), app.bundle_id.into(), dir.into()])
        } else {
            app.open_bundle(dir)
        }
    }
}

fn worktree_directory(worktree: &str, relative: Option<&str>) -> Result<PathBuf, String> {
    let relative = relative.unwrap_or(".");
    if Path::new(relative).components().any(|c| !matches!(c, Component::Normal(_) | Component::CurDir)) {
        return Err("终端工作目录必须是 worktree 内的相对路径".into());
    }
    let directory = open_external::resolve(worktree, relative)?;
    open_external::check_terminal_dir(&directory)?;
    Ok(directory)
}

fn open_directory(directory: &Path, terminal_app: Option<&str>) -> Result<(), String> {
    let (terminal, spec) = TerminalApp::parse(terminal_app)?;
    terminal.directory_launch(&spec.verify()?, directory).dispatch()
}

pub fn open_project(workspace_dir: &str, terminal_app: Option<&str>) -> Result<(), String> {
    let directory = open_external::resolve_project_dir(workspace_dir)?;
    open_external::check_terminal_dir(&directory)?;
    open_directory(&directory, terminal_app)
}

pub fn open_worktree(worktree: &str, relative_path: Option<&str>, terminal_app: Option<&str>) -> Result<(), String> {
    open_directory(&worktree_directory(worktree, relative_path)?, terminal_app)
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn resume_command(engine: &str, directory: &Path, session_id: &str) -> Result<String, String> {
    let command = match engine {
        "claude-code" => "claude --resume",
        "codex" => "codex resume",
        "agy" => "agy --conversation",
        _ => return Err("这个 Agent 不支持终端续接".into()),
    };
    if session_id.len() > 200
        || !session_id.as_bytes().first().is_some_and(|c| c.is_ascii_alphanumeric())
        || !session_id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        return Err("会话标识无效，请刷新驾驶舱后重试".into());
    }
    if !directory.is_absolute() || !directory.is_dir() {
        return Err("本机找不到会话目录，请确认核心与 Armil 在同一台电脑上".into());
    }
    let directory = directory.to_str().ok_or("会话目录不是有效的 UTF-8 路径")?;
    if directory.chars().any(char::is_control) {
        return Err("会话目录含有终端控制字符，不能安全续接".into());
    }
    Ok(format!("cd -- {} && {command} {}", shell_quote(directory), shell_quote(session_id)))
}

fn run_resume_script(script: &str, command: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        // 仅短命的 osascript 返回 AppleEvents 的授权结果。命令是独立参数，绝不插值到脚本内。
        let output = std::process::Command::new("/usr/bin/osascript")
            .args(["-e", script, "--", command])
            .output()
            .map_err(|e| format!("无法打开终端：{e}。可复制续接命令手动运行。"))?;
        if output.status.success() {
            return Ok(());
        }
        if String::from_utf8_lossy(&output.stderr).contains("-1743") {
            return Err(
                "macOS 未允许 Armil 控制终端；请在系统设置 → 隐私与安全性 → 自动化中允许后重试，也可复制续接命令。"
                    .into(),
            );
        }
        Err("未能确认终端续接结果，请先检查终端，或复制续接命令手动运行。".into())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (script, command);
        Err("自动打开终端目前仅支持 macOS，请复制续接命令手动运行。".into())
    }
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum TerminalResult {
    NativeResume,
    CopyOnly { command: String, message: &'static str },
}

fn resume_in(
    terminal: TerminalApp,
    app: &VerifiedApp,
    directory: &Path,
    command: String,
    run_script: impl FnOnce(&str, &str) -> Result<(), String>,
    launch: impl FnOnce(Launch) -> Result<(), String>,
) -> Result<TerminalResult, String> {
    // AppleScript 按 ID 寻址，无法确认系统注册归属时只按已验证的包路径打开目录。
    if let Some(script) = terminal.resume_script().filter(|_| app.registered) {
        run_script(script, &command)?;
        Ok(TerminalResult::NativeResume)
    } else {
        launch(terminal.directory_launch(app, directory))?;
        Ok(TerminalResult::CopyOnly {
            command, message: "已请求打开会话目录，请复制续接命令到终端运行。"
        })
    }
}

pub fn open(
    engine: &str,
    worktree: &str,
    session_id: &str,
    cwd_relative: Option<&str>,
    terminal_app: Option<&str>,
) -> Result<TerminalResult, String> {
    let (terminal, spec) = TerminalApp::parse(terminal_app)?;
    let dir = worktree_directory(worktree, cwd_relative)?;
    let command = resume_command(engine, &dir, session_id)?;
    resume_in(terminal, &spec.verify()?, &dir, command, run_resume_script, Launch::dispatch)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_commands_preserve_the_directory_and_arguments_without_shell_expansion() {
        let root = std::env::temp_dir().join(format!(
            "agent-os-terminal-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let directory = root.join("work ' 中文 $USER `pwd` $(pwd)");
        std::fs::create_dir_all(&directory).unwrap();
        let expected = directory.canonicalize().unwrap();
        for (engine, executable, arguments) in [
            ("claude-code", "claude", vec!["--resume", "session-123_abc"]),
            ("codex", "codex", vec!["resume", "session-123_abc"]),
            ("agy", "agy", vec!["--conversation", "session-123_abc"]),
        ] {
            let line = resume_command(engine, &expected, "session-123_abc").unwrap();
            // A shell function records argv instead of invoking any real model or CLI.
            let script = format!("{executable}() {{ printf '%s\\n' \"$PWD\" \"$@\"; }}\n{line}");
            let result = std::process::Command::new("/bin/sh").args(["-c", &script]).output().unwrap();
            assert!(result.status.success());
            let text = String::from_utf8(result.stdout).unwrap();
            let lines: Vec<_> = text.lines().collect();
            assert_eq!(lines[0], expected.to_str().unwrap());
            assert_eq!(&lines[1..], &arguments);
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn terminal_commands_reject_arbitrary_programs_ids_and_missing_directories() {
        let directory = std::env::temp_dir();
        assert!(resume_command("sh", &directory, "session-id").is_err());
        for id in ["", "id;touch marker", "$(pwd)", "--help", "id\ncommand"] {
            assert!(resume_command("claude-code", &directory, id).is_err());
        }
        assert!(resume_command("codex", Path::new("relative"), "session-id").is_err());
        assert!(resume_command("agy", &directory.join("agent-os-terminal-missing/no-worktree"), "session-id").is_err());
    }

    #[test]
    fn project_terminal_passes_special_characters_as_one_argument_without_automation() {
        let root = std::env::temp_dir().join(format!(
            "agent-os-project-terminal-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let directory = root.join("proj ' 空格 中文 $HOME `id` $(touch injected)");
        let file = root.join("not-a-dir.txt");
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(&file, "x").unwrap();
        let expected = directory.canonicalize().unwrap();

        let dir = open_external::resolve_project_dir(directory.to_str().unwrap()).unwrap();
        let (terminal, spec) = TerminalApp::parse(None).unwrap();
        assert_eq!(spec.id, "terminal");
        let launch = terminal.directory_launch(&fixture_app("com.apple.Terminal", None), &dir);
        assert_eq!(launch, Launch::Open(vec!["-b".into(), "com.apple.Terminal".into(), expected.into()]));
        assert!(!directory.join("injected").exists(), "shell command substitution must never execute");

        assert!(open_project("", None).is_err());
        assert!(open_project("relative/dir", None).is_err());
        assert!(open_project(&format!("{}\0x", directory.display()), None).is_err());
        assert!(open_project(file.to_str().unwrap(), None).is_err());
        assert!(open_project(root.join("missing").to_str().unwrap(), None).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    fn fixture_app(bundle_id: &'static str, cli: Option<PathBuf>) -> VerifiedApp {
        VerifiedApp { bundle_id, registered: true, bundle: "/Apps/Verified.app".into(), cli }
    }

    #[test]
    fn seven_terminal_adapters_separate_directory_opening_native_resume_and_copy_only() {
        use std::ffi::OsString;
        let path = Path::new("/work/-new ' 中文:folder");
        let cli = Path::new("/Apps/Verified.app/Contents/MacOS/cli");
        for (id, bundle_id, flags, native) in [
            ("terminal", "com.apple.Terminal", vec![], true),
            ("ghostty", "com.mitchellh.ghostty", vec![], false),
            ("iterm", "com.googlecode.iterm2", vec![], true),
            ("warp", "dev.warp.Warp-Stable", vec![], false),
            ("wezterm", "com.github.wez.wezterm", vec!["start", "--cwd"], false),
            ("kitty", "net.kovidgoyal.kitty", vec!["--directory"], false),
            ("alacritty", "org.alacritty", vec!["--working-directory"], false),
        ] {
            let (terminal, _) = TerminalApp::parse(Some(id)).unwrap();
            let mut app = fixture_app(bundle_id, None);
            assert_eq!(terminal.native_resume(), native);
            let via_open = Launch::Open(vec!["-b".into(), bundle_id.into(), path.into()]);
            assert_eq!(terminal.directory_launch(&app, path), via_open);
            app.registered = false;
            assert_eq!(terminal.directory_launch(&app, path), app.open_bundle(path));
            if native {
                let fallback = resume_in(
                    terminal,
                    &app,
                    path,
                    "fixture".into(),
                    |_, _| panic!("unregistered bundle must not be addressed by AppleScript ID"),
                    |launch| {
                        assert_eq!(launch, app.open_bundle(path));
                        Ok(())
                    },
                )
                .unwrap();
                assert!(matches!(fallback, TerminalResult::CopyOnly { .. }));
            }
            app.registered = true;
            let expected = if flags.is_empty() {
                via_open
            } else {
                app.cli = Some(cli.into());
                let mut args: Vec<OsString> = flags.into_iter().map(Into::into).collect();
                args.push(path.into());
                Launch::Cli(cli.into(), args)
            };
            assert_eq!(terminal.directory_launch(&app, path), expected, "{id}");
            let command = "cd -- 'safe' && codex resume 'abc'";
            let result = resume_in(
                terminal,
                &app,
                path,
                command.into(),
                |script, input| {
                    assert!(native);
                    assert!(script.contains(bundle_id));
                    assert!(script.contains("item 1 of argv"));
                    assert!(!script.contains(command));
                    assert_eq!(input, command);
                    Ok(())
                },
                |launch| {
                    assert!(!native);
                    assert_eq!(launch, expected);
                    Ok(())
                },
            )
            .unwrap();
            let json = serde_json::to_value(result).unwrap();
            if native {
                assert_eq!(json, serde_json::json!({ "status": "nativeResume" }));
            } else {
                assert_eq!(json["status"], "copyOnly");
                assert_eq!(json["command"], command);
                assert!(json["message"].as_str().unwrap().contains("复制"));
            }
        }
        for invalid in ["finder", "cursor", "default", "fork", "sh", "", "-n"] {
            assert!(TerminalApp::parse(Some(invalid)).is_err());
        }
    }

    #[test]
    fn uncertain_dispatch_never_falls_back_to_a_second_launch() {
        let path = Path::new("/work");
        let app = fixture_app("com.apple.Terminal", None);
        let native = resume_in(
            TerminalApp::Terminal,
            &app,
            path,
            "fixture".into(),
            |_, _| Err("unknown".into()),
            |_| panic!("must not retry after AppleEvents failure"),
        );
        assert_eq!(native.unwrap_err(), "unknown");
        let cli = fixture_app("net.kovidgoyal.kitty", Some("/Apps/Verified.app/Contents/MacOS/kitty".into()));
        let copy = resume_in(
            TerminalApp::Kitty,
            &cli,
            path,
            "fixture".into(),
            |_, _| panic!("must not automate copy-only terminals"),
            |_| Err("unknown".into()),
        );
        assert_eq!(copy.unwrap_err(), "unknown");
    }

    #[test]
    fn resume_uses_real_monorepo_cwd_and_rejects_escapes_files_and_control_characters() {
        let root = std::env::temp_dir().join(format!(
            "armil-terminal-cwd-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let worktree = root.join("workspace");
        let sub = worktree.join("packages/web ' 中文 ");
        let outside = root.join("outside");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir(&outside).unwrap();
        std::fs::create_dir(worktree.join("Unsafe.app")).unwrap();
        std::fs::create_dir(worktree.join("break\nline")).unwrap();
        std::fs::write(worktree.join("file.txt"), "text").unwrap();
        let base = worktree.to_str().unwrap();
        assert_eq!(worktree_directory(base, None).unwrap(), worktree.canonicalize().unwrap());
        assert_eq!(worktree_directory(base, Some(".")).unwrap(), worktree.canonicalize().unwrap());
        let dir = worktree_directory(base, Some("packages/web ' 中文 ")).unwrap();
        assert_eq!(dir, sub.canonicalize().unwrap());
        assert_eq!(
            resume_command("codex", &dir, "session-123").unwrap(),
            format!("cd -- {} && codex resume 'session-123'", shell_quote(dir.to_str().unwrap()))
        );
        for bad in [
            "",
            "../outside",
            "packages/..",
            "file.txt",
            "missing",
            "Unsafe.app",
            "bad\0name",
            sub.to_str().unwrap(),
            outside.to_str().unwrap(),
        ] {
            assert!(worktree_directory(base, Some(bad)).is_err(), "{bad}");
        }
        assert!(resume_command("codex", &worktree.join("break\nline"), "abc").is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, worktree.join("escape")).unwrap();
            std::os::unix::fs::symlink(&sub, worktree.join("inside")).unwrap();
            assert!(worktree_directory(base, Some("escape")).is_err());
            assert_eq!(worktree_directory(base, Some("inside")).unwrap(), dir);
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}
