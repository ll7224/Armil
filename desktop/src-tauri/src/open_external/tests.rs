use super::*;
use std::collections::HashSet;

fn fixture() -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "armil-apps-{}-{}",
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
    ));
    fs::create_dir_all(path.join("Apps")).unwrap();
    path.canonicalize().unwrap()
}

fn resolver(root: &Path) -> discovery::Resolver<'static> {
    discovery::Resolver {
        roots: vec![root.join("Apps")],
        toolbox: Some(root.join("Toolbox")),
        lookup: &|_| None,
        // 跨平台的测试解析器；真实 plist 的 ARC 桥另用 macOS 测试覆盖。
        identity: |path| serde_json::from_slice(&fs::read(path).ok()?).ok(),
    }
}

fn executable(path: &Path) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, "fixture").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }
}

fn install(bundle: &Path, identifier: &str) {
    executable(&bundle.join("Contents/MacOS/main"));
    fs::write(bundle.join("Contents/Info.plist"), serde_json::to_vec(&(identifier, "main")).unwrap()).unwrap();
}

fn spec(id: &str) -> &'static TrustedAppSpec {
    parse_external_app(id).unwrap()
}

fn fs_plan(id: &str, real: &Path) -> OpenPlan {
    plan(&resolver(Path::new(".")), spec(id), None, real, None).unwrap()
}

#[test]
fn only_web_and_mail_links_are_accepted() {
    for ok in ["https://example.com/a?b=1#c", "http://127.0.0.1:1420/", "mailto:someone@example.com"] {
        assert!(check_url(ok).is_ok(), "{ok}");
    }
    for bad in [
        "javascript:alert(1)",
        "file:///etc/passwd",
        "vscode://file/x",
        "https://",
        "https:///etc",
        "https://a b",
        "-a Calculator",
        "smb://host/share",
        "mailto:",
    ] {
        assert!(check_url(bad).is_err(), "{bad}");
    }
}

#[test]
fn paths_stay_inside_the_worktree_and_runnable_files_are_only_revealed() {
    let root = std::env::temp_dir().join(format!(
        "agent-os-open-{}-{}",
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
    ));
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
    assert_eq!(resolve(base, ".").unwrap(), worktree.canonicalize().unwrap());
    assert!(resolve(base, "").is_err());
    assert!(resolve(base, "bad\0name").is_err());
    for name in [" leading", "trailing ", "  ", " . "] {
        let file = worktree.join(name);
        fs::write(&file, "spaces").unwrap();
        assert_eq!(resolve(base, name).unwrap(), file.canonicalize().unwrap());
    }
    let real = resolve(base, "src/a.md").unwrap();
    assert_eq!(fs_plan("default", &real).launch, Launch::Open(vec![real.clone().into()]));
    assert!(fs_plan("finder", &real).revealed);
    let absolute = worktree.join("src/a.md");
    assert!(resolve(base, absolute.to_str().unwrap()).is_ok());
    assert!(fs_plan("default", &resolve(base, "run.command").unwrap()).revealed, ".command 只在 Finder 中显示");
    #[cfg(unix)]
    {
        assert!(fs_plan("default", &resolve(base, "tool").unwrap()).revealed, "可执行文件只在 Finder 中显示");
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
    let root = std::env::temp_dir().join(format!(
        "agent-os-project-finder-{}-{}",
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
    ));
    let project = root.join("my project 中文");
    let app_bundle = root.join("Fake.app");
    let file = root.join("plain.txt");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&app_bundle).unwrap();
    std::fs::write(&file, "x").unwrap();

    let real_project = resolve_project_dir(project.to_str().unwrap()).unwrap();
    assert_eq!(real_project, project.canonicalize().unwrap());
    assert_eq!(
        fs_plan("finder-open", &real_project).launch,
        Launch::Open(vec!["-b".into(), "com.apple.finder".into(), real_project.as_os_str().into()])
    );

    let real_bundle = resolve_project_dir(app_bundle.to_str().unwrap()).unwrap();
    assert_eq!(fs_plan("finder-open", &real_bundle), OpenPlan::reveal(&real_bundle));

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
fn registry_has_unique_ids_and_honest_camel_case_capabilities() {
    let mut all = HashSet::new();
    for (category, ids) in [
        ("filesystem", "finder finder-reveal finder-open default"),
        ("editor", "cursor vscode vscode-insiders zed windsurf antigravity xcode sublime webstorm intellij pycharm goland rustrover"),
        ("terminal", "terminal ghostty iterm warp wezterm kitty alacritty"),
        ("git", "fork tower github-desktop sourcetree"),
    ] {
        for id in ids.split_whitespace() {
            assert!(all.insert(id));
            let app = spec(id);
            assert!(!app.label.is_empty());
            assert_eq!(app.bundle_ids.is_empty(), category == "filesystem");
            assert_eq!(app.app_names.is_empty(), category == "filesystem");
            let d = serde_json::to_value(app.descriptor(true, true)).unwrap();
            assert_eq!(d["id"], id);
            assert_eq!(d["category"], category);
            assert_eq!(d["openDirectory"], true);
            assert_eq!(d["openFile"], matches!(category, "editor" | "filesystem") && id != "finder-open");
            assert_eq!(d["gotoLine"], category == "editor");
            assert_eq!(d["gotoColumn"], category == "editor" && id != "xcode");
            assert_eq!(d["nativeResume"], matches!(id, "terminal" | "iterm"));
            assert_eq!(d["copyOnly"], category == "terminal" && !matches!(id, "terminal" | "iterm"));
            assert_eq!(d["gitRootOnly"], category == "git");
            assert!(!app.descriptor(false, false).goto_line);
            assert!(!app.descriptor(true, false).native_resume);
        }
    }
    assert_eq!(all.len(), TRUSTED_APPS.len());
    assert_eq!(spec("DEFAULT").id, "default");
    for bad in ["", "Safari", "-a Calculator", "vscode;rm -rf /", "sh", "/Applications/Terminal.app"] {
        assert!(parse_external_app(bad).is_err(), "{bad}");
    }
}

#[test]
fn whitelisted_external_apps_enforce_app_and_path_boundaries() {
    let root = fixture();
    let worktree = root.join("wt");
    let apps = root.join("Apps");
    let res = resolver(&root);
    fs::create_dir_all(worktree.join("src")).unwrap();
    fs::create_dir_all(apps.join("Cursor.app")).unwrap();
    fs::write(worktree.join("src/index.ts"), "export {};").unwrap();
    fs::write(root.join("outside.ts"), "outside").unwrap();
    let base = worktree.to_str().unwrap();
    let ts_file = resolve(base, "src/index.ts").unwrap();
    assert_eq!(legacy_apps(&res), ["finder", "default", "cursor"]);
    assert!(res.verify(spec("cursor")).is_err(), "目录存在不代表可执行");
    assert!(!descriptors(&res).iter().any(|d| d.id == "cursor"));
    for id in ["cursor", "vscode"] {
        let app = spec(id);
        let bundle = apps.join(app.app_names[0]);
        install(&bundle, app.bundle_ids[0]);
        let result = plan(&res, app, Some(&worktree), &ts_file, None).unwrap();
        assert_eq!(result.launch, Launch::Open(vec!["-a".into(), bundle.into(), ts_file.clone().into()]));
        assert!(!result.revealed);
    }
    assert_eq!(legacy_apps(&res), ["finder", "default", "vscode", "cursor"]);
    for id in ["finder", "finder-reveal"] {
        assert_eq!(fs_plan(id, &ts_file), OpenPlan::reveal(&ts_file));
        assert_eq!(fs_plan(id, &worktree), OpenPlan::reveal(&worktree));
    }
    assert!(open_path_with_app(base, "src/index.ts", "Calculator").is_err());
    assert!(open_path_with_app(base, "../outside.ts", "vscode").is_err());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(root.join("outside.ts"), worktree.join("escape.ts")).unwrap();
        assert!(open_path_with_app(base, "escape.ts", "cursor").is_err());
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn risk_precedes_all_adapters_but_source_scripts_can_be_edited() {
    let root = fixture();
    let res = resolver(&root);
    let bundle = root.join("Apps/Visual Studio Code.app");
    install(&bundle, "com.microsoft.VSCode");
    let pos = position(Some(17), Some(3)).unwrap();
    for name in ["deploy.sh", "example.py", "script", "untitled.rb", "test.zsh"] {
        let file = root.join(name);
        if name == "deploy.sh" {
            executable(&file);
        }
        fs::write(&file, if name == "script" { "#!/bin/sh\nexit" } else { "text" }).unwrap();
        assert!(fs_plan("default", &file).revealed);
        assert!(!plan(&res, spec("vscode"), Some(&root), &file, pos).unwrap().revealed);
    }
    for name in [
        "Fake.APP",
        "Installer.pKg",
        "bad.MPKG",
        "image.dmg",
        "run.command",
        "test.terminal",
        "library.bundle",
        "bad.py",
    ] {
        let path = root.join(name);
        if name == "Fake.APP" {
            fs::create_dir(&path).unwrap();
        } else {
            fs::write(&path, b"\x7fELF\0").unwrap();
        }
        assert!(fs_plan("default", &path).revealed);
        for editor in TRUSTED_APPS.iter().filter(|s| s.category == Category::Editor) {
            let action = plan(&res, editor, Some(&root), &path, pos).unwrap();
            assert_eq!(action, OpenPlan::reveal(&path), "{} {name}", editor.id);
        }
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn line_column_bounds_and_argv_are_exact_for_every_ide() {
    assert!(position(None, None).unwrap().is_none());
    for (line, col) in [
        (None, Some(1)),
        (Some(0), None),
        (Some(1), Some(0)),
        (Some(10_000_001), None),
        (Some(1), Some(10_000_001)),
        (Some(u32::MAX), Some(1)),
    ] {
        assert!(position(line, col).is_err());
    }
    assert!(position(Some(10_000_000), Some(10_000_000)).is_ok());
    let root = Path::new("/repo ' 工作区:2");
    let file = root.join("-中文 a'b:c 9.ts");
    let full = file.to_str().unwrap();
    let joined = format!("{full}:15:4");
    let pos = Position { line: 15, column: Some(4) };
    for (ids, expected) in [
        ("vscode vscode-insiders cursor windsurf antigravity", vec![root.to_str().unwrap(), "--goto", &joined]),
        ("zed sublime", vec![joined.as_str()]),
        ("webstorm intellij pycharm goland rustrover", vec!["--line", "15", "--column", "4", full]),
        ("xcode", vec!["--line", "15", full]),
    ] {
        for id in ids.split_whitespace() {
            assert_eq!(goto_arguments(spec(id).adapter, Some(root), &file, pos), expected, "{id}");
        }
    }
    let line = Position { line: 1, column: None };
    let suffix = format!("{full}:1");
    assert_eq!(goto_arguments(Adapter::Code, None, &file, line), ["--goto", &suffix]);
    assert_eq!(goto_arguments(Adapter::PathLine, None, &file, line), [suffix.as_str()]);
    assert_eq!(goto_arguments(Adapter::JetBrains, None, &file, line), ["--line", "1", full]);
}

#[test]
fn launch_services_wins_and_missing_cli_opens_that_exact_bundle() {
    let root = fixture();
    let mut res = resolver(&root);
    let app = spec("vscode");
    let duplicate = root.join("Apps/Visual Studio Code.app");
    let chosen = root.join("Apps/Editors/Code 重命名.app");
    for bundle in [&duplicate, &chosen] {
        install(bundle, "com.microsoft.VSCode");
    }
    let lookup = |id: &str| (id == "com.microsoft.VSCode").then(|| chosen.clone());
    res.lookup = &lookup;
    let path = root.join("-示例:1 ' x.ts");
    fs::write(&path, "code").unwrap();
    let make_plan = || plan(&res, app, Some(&root), &path, position(Some(5), Some(9)).unwrap());
    let before = descriptors(&res).into_iter().find(|d| d.id == "vscode").unwrap();
    assert!(!before.goto_line);
    assert_eq!(
        make_plan().unwrap().launch,
        Launch::Open(vec!["-a".into(), chosen.clone().into(), path.clone().into()])
    );
    let cli = chosen.join(app.cli_paths[0]);
    executable(&cli);
    let after = descriptors(&res).into_iter().find(|d| d.id == "vscode").unwrap();
    assert!(after.goto_column);
    assert_eq!(
        make_plan().unwrap().launch,
        Launch::Cli(cli, vec![root.clone().into(), "--goto".into(), format!("{}:5:9", path.display()).into()])
    );

    // 探测后替换身份：不能继续用缓存、改选同名副本或退回系统默认应用。
    install(&chosen, "com.example.forged");
    assert!(make_plan().is_err());
    assert!(plan(&res, app, None, &path, None).is_err());
    fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn bundle_plist_executable_and_cli_must_be_contained_and_executable() {
    use std::os::unix::fs::symlink;
    let root = fixture();
    let res = resolver(&root);
    let install_root = root.join("Apps");
    let outside = root.join("outside.app");
    install(&outside, "com.microsoft.VSCode");
    symlink(&outside, install_root.join("Visual Studio Code.app")).unwrap();
    assert!(res.verify(spec("vscode")).is_err());
    let outside_main = outside.join("Contents/MacOS/main");

    let cursor = install_root.join("Cursor.app");
    install(&cursor, spec("cursor").bundle_ids[0]);
    let cli = cursor.join(spec("cursor").cli_paths[0]);
    fs::create_dir_all(cli.parent().unwrap()).unwrap();
    symlink(&outside_main, &cli).unwrap();
    executable(&cursor.join(spec("cursor").cli_paths[1]));
    assert!(res.verify(spec("cursor")).is_err(), "逃逸后不能选另一个 CLI");

    let zed = install_root.join("Zed.app");
    install(&zed, "dev.zed.Zed");
    symlink("missing", zed.join(spec("zed").cli_paths[0])).unwrap();
    assert!(res.verify(spec("zed")).is_err(), "悬空 CLI 不能当作缺失");

    let storm = install_root.join("WebStorm.app");
    install(&storm, spec("webstorm").bundle_ids[0]);
    fs::write(storm.join(spec("webstorm").cli_paths[0]), "not executable").unwrap();
    assert!(res.verify(spec("webstorm")).is_err());

    let windsurf = install_root.join("Windsurf.app");
    install(&windsurf, spec("windsurf").bundle_ids[0]);
    symlink(outside.join("Contents"), windsurf.join("Contents/Resources")).unwrap();
    assert!(res.verify(spec("windsurf")).is_err(), "CLI 中间目录越界");

    let sublime = install_root.join("Sublime Text.app");
    install(&sublime, spec("sublime").bundle_ids[0]);
    fs::create_dir_all(sublime.join(spec("sublime").cli_paths[0])).unwrap();
    assert!(res.verify(spec("sublime")).is_err(), "目录不是可执行文件");

    let ghostty = install_root.join("Ghostty.app");
    fs::create_dir_all(ghostty.join("Contents/MacOS")).unwrap();
    fs::write(ghostty.join("Contents/Info.plist"), r#"["com.mitchellh.ghostty","main"]"#).unwrap();
    symlink(&outside_main, ghostty.join("Contents/MacOS/main")).unwrap();
    assert!(res.verify(spec("ghostty")).is_err());

    let warp = install_root.join("Warp.app");
    executable(&warp.join("Contents/MacOS/main"));
    fs::write(root.join("Info.plist"), r#"["dev.warp.Warp-Stable","main"]"#).unwrap();
    symlink(root.join("Info.plist"), warp.join("Contents/Info.plist")).unwrap();
    assert!(res.verify(spec("warp")).is_err());

    let kitty = install_root.join("kitty.app");
    install(&kitty, "net.kovidgoyal.kitty");
    symlink("main", kitty.join("Contents/MacOS/kitty")).unwrap();
    assert_eq!(res.verify(spec("kitty")).unwrap().cli, Some(kitty.join("Contents/MacOS/main")));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn toolbox_apps_are_found_by_bundle_not_path_commands() {
    let root = fixture();
    let res = resolver(&root);
    let ide = root.join("Toolbox/IDEA-U/ch-0/261.23/IntelliJ IDEA.app");
    install(&ide, "com.jetbrains.intellij");
    let cli = ide.join("Contents/MacOS/idea");
    executable(&cli);
    let verified = res.verify(spec("intellij")).unwrap();
    assert_eq!(verified.cli, Some(cli));
    assert_eq!(verified.bundle, ide);
    install(&ide, "com.jetbrains.WebStorm");
    assert!(res.verify(spec("intellij")).is_err());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn git_clients_require_a_real_git_root_including_linked_worktrees() {
    let root = fixture();
    let repo = root.join("repo 你好");
    let linked = root.join("linked ' worktree");
    let sub = repo.join("packages");
    fs::create_dir_all(&sub).unwrap();
    let git = |args: &[&str]| {
        let status = git_in(&repo).args(args).status().unwrap();
        assert!(status.success(), "{args:?}");
    };
    git(&["init", "-q"]);
    git(&[
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-q",
        "-m",
        "initial",
    ]);
    git(&["worktree", "add", "-q", "--detach", linked.to_str().unwrap(), "HEAD"]);
    assert!(repo.join(".git").is_dir());
    assert!(linked.join(".git").is_file());
    let res = resolver(&root);
    let fake = root.join("fake");
    fs::create_dir_all(fake.join(".git")).unwrap();
    fs::write(sub.join(".git"), "gitdir: missing").unwrap();
    for id in ["fork", "tower", "github-desktop", "sourcetree"] {
        let app = spec(id);
        let bundle = root.join("Apps").join(app.app_names[0]);
        install(&bundle, app.bundle_ids[0]);
        for target in [&repo, &linked] {
            assert_eq!(
                plan(&res, app, None, target, None).unwrap().launch,
                Launch::Open(vec!["-a".into(), bundle.clone().into(), target.as_os_str().into()])
            );
        }
        for target in [&root, &fake, &sub, &linked.join(".git")] {
            assert!(plan(&res, app, None, target, None).is_err());
        }
    }
    fs::remove_dir_all(root).unwrap();
}
