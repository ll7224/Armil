//! Open a handed-off session in the user's login shell, in its original worktree.
use std::path::Path;

#[cfg(target_os = "macos")]
const TERMINAL_SCRIPT: &str = r#"on run argv
    tell application id "com.apple.Terminal"
        activate
        do script (item 1 of argv)
    end tell
end run"#;

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn resume_command(engine: &str, worktree: &Path, session_id: &str) -> Result<String, String> {
    let command = match engine {
        "claude-code" => "claude --resume",
        "codex" => "codex resume",
        "agy" => "agy --conversation",
        _ => return Err("这个 Agent 不支持终端续接".into()),
    };
    if session_id.len() > 200 || !session_id.as_bytes().first().is_some_and(|c| c.is_ascii_alphanumeric())
        || !session_id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_') {
        return Err("会话标识无效，请刷新驾驶舱后重试".into());
    }
    if !worktree.is_absolute() || !worktree.is_dir() {
        return Err("本机找不到会话的 worktree，请确认核心与 Armil 在同一台电脑上".into());
    }
    let directory = worktree.canonicalize().map_err(|e| format!("无法读取会话目录：{e}"))?;
    let directory = directory.to_str().ok_or("会话目录不是有效的 UTF-8 路径")?;
    Ok(format!("cd -- {} && {command} {}", shell_quote(directory), shell_quote(session_id)))
}

fn project_directory_command(workspace_dir: &str) -> Result<String, String> {
    let directory = crate::open_external::resolve_project_dir(workspace_dir)?;
    let directory = directory.to_str().ok_or("项目目录不是有效的 UTF-8 路径")?;
    Ok(format!("cd -- {}", shell_quote(directory)))
}

fn run_terminal_command(command: &str, with_resume_hint: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        // Pass the complete quoted shell command as argv, never interpolate it into AppleScript.
        let output = std::process::Command::new("/usr/bin/osascript")
            .args(["-e", TERMINAL_SCRIPT, "--", command])
            .output()
            .map_err(|e| {
                if with_resume_hint {
                    format!("无法打开终端：{e}。可复制续接命令手动运行。")
                } else {
                    format!("无法打开终端：{e}")
                }
            })?;
        if output.status.success() { return Ok(()); }
        let error = String::from_utf8_lossy(&output.stderr);
        if error.contains("-1743") {
            return Err(if with_resume_hint {
                "macOS 未允许 Armil 控制终端；请在系统设置 → 隐私与安全性 → 自动化中允许后重试，也可复制续接命令。".into()
            } else {
                "macOS 未允许 Armil 控制终端；请在系统设置 → 隐私与安全性 → 自动化中允许后重试。".into()
            });
        }
        Err(if with_resume_hint {
            format!("打开终端失败：{}。可复制续接命令手动运行。", error.trim())
        } else {
            format!("打开终端失败：{}", error.trim())
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = command;
        Err(if with_resume_hint {
            "自动打开终端目前仅支持 macOS，请复制续接命令手动运行。".into()
        } else {
            "自动打开终端目前仅支持 macOS。".into()
        })
    }
}

pub fn open(engine: &str, worktree: &str, session_id: &str) -> Result<(), String> {
    let command = resume_command(engine, Path::new(worktree), session_id)?;
    run_terminal_command(&command, true)
}

pub fn open_project(workspace_dir: &str) -> Result<(), String> {
    let command = project_directory_command(workspace_dir)?;
    run_terminal_command(&command, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_commands_preserve_the_directory_and_arguments_without_shell_expansion() {
        let root = std::env::temp_dir().join(format!("agent-os-terminal-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let directory = root.join("work ' 中文 $USER `pwd` $(pwd)");
        std::fs::create_dir_all(&directory).unwrap();
        let expected = directory.canonicalize().unwrap();
        for (engine, executable, arguments) in [
            ("claude-code", "claude", vec!["--resume", "session-123_abc"]),
            ("codex", "codex", vec!["resume", "session-123_abc"]),
            ("agy", "agy", vec!["--conversation", "session-123_abc"]),
        ] {
            let line = resume_command(engine, &directory, "session-123_abc").unwrap();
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
    fn project_terminal_command_quotes_special_characters_and_rejects_invalid_paths() {
        let root = std::env::temp_dir().join(format!("agent-os-project-terminal-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let directory = root.join("proj ' 空格 中文 $HOME `id` $(touch injected)");
        let file = root.join("not-a-dir.txt");
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(&file, "x").unwrap();
        let expected = directory.canonicalize().unwrap();

        let line = project_directory_command(directory.to_str().unwrap()).unwrap();
        let script = format!("{line} && printf '%s\\n' \"$PWD\"");
        let result = std::process::Command::new("/bin/sh").args(["-c", &script]).output().unwrap();
        assert!(result.status.success());
        assert_eq!(String::from_utf8(result.stdout).unwrap().trim_end_matches('\n'), expected.to_str().unwrap());
        assert!(!directory.join("injected").exists(), "shell command substitution must never execute");

        assert!(project_directory_command("").is_err());
        assert!(project_directory_command("relative/dir").is_err());
        assert!(project_directory_command(&format!("{}\0x", directory.to_str().unwrap())).is_err());
        assert!(project_directory_command(file.to_str().unwrap()).is_err());
        assert!(project_directory_command(root.join("missing").to_str().unwrap()).is_err());

        std::fs::remove_dir_all(root).unwrap();
    }
}
