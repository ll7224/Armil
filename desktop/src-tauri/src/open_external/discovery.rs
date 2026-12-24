//! LaunchServices 只提供候选位置。每次派发都从磁盘重新核验 Bundle 及其内嵌程序。
use super::{Adapter, TrustedAppSpec};
use std::fs;
use std::path::{Component, Path, PathBuf};

#[cfg(target_os = "macos")]
mod native {
    use super::*;
    use std::ffi::{c_char, CStr, CString};

    unsafe extern "C" {
        fn agent_os_application_path(bundle_id: *const c_char) -> *mut c_char;
        fn agent_os_bundle_identity(plist: *const c_char) -> *mut c_char;
    }

    fn query(value: &str, lookup: unsafe extern "C" fn(*const c_char) -> *mut c_char) -> Option<String> {
        let value = CString::new(value).ok()?;
        // 桥返回 NULL 或 strdup/strndup 分配的字符串；复制后即释放。
        unsafe {
            let ptr = lookup(value.as_ptr());
            if ptr.is_null() {
                return None;
            }
            let result = CStr::from_ptr(ptr).to_str().ok().map(str::to_owned);
            libc::free(ptr.cast());
            result
        }
    }

    pub(super) fn lookup(id: &str) -> Option<PathBuf> {
        query(id, agent_os_application_path).map(PathBuf::from)
    }

    pub(super) fn identity(plist: &Path) -> Option<(String, String)> {
        let json = query(plist.to_str()?, agent_os_bundle_identity)?;
        serde_json::from_str(&json).ok()
    }

    #[test]
    fn reads_plist_identity_without_a_running_desktop_or_bundle_cache() {
        let path = std::env::temp_dir().join(format!("armil-plist-{}.plist", std::process::id()));
        for id in ["com.microsoft.VSCode", "com.example.replacement"] {
            fs::write(
                &path,
                format!(
                    r#"<?xml version="1.0" encoding="UTF-8"?>
                <plist version="1.0"><dict>
                <key>CFBundleIdentifier</key><string>{id}</string>
                <key>CFBundleExecutable</key><string>Editor 中文</string>
                </dict></plist>"#
                ),
            )
            .unwrap();
            assert_eq!(identity(&path), Some((id.into(), "Editor 中文".into())));
        }
        fs::write(&path, "invalid plist").unwrap();
        assert_eq!(identity(&path), None);
        fs::remove_file(path).unwrap();
    }
}

#[cfg(not(target_os = "macos"))]
mod native {
    use super::*;
    pub(super) fn lookup(_: &str) -> Option<PathBuf> {
        None
    }
    pub(super) fn identity(_: &Path) -> Option<(String, String)> {
        None
    }
}

/// 仅这两个系统查询需注入；测试与真实派发共用所有路径、文件类型、身份和执行权限检查。
pub(super) struct Resolver<'a> {
    pub(super) roots: Vec<PathBuf>,
    pub(super) toolbox: Option<PathBuf>,
    pub(super) lookup: &'a dyn Fn(&str) -> Option<PathBuf>,
    pub(super) identity: fn(&Path) -> Option<(String, String)>,
}

pub(crate) struct VerifiedApp {
    pub(crate) bundle: PathBuf,
    pub(crate) bundle_id: &'static str,
    pub(crate) registered: bool,
    pub(crate) cli: Option<PathBuf>,
}

struct Candidate {
    path: PathBuf,
    registered_id: Option<&'static str>,
}

pub(super) fn system() -> Resolver<'static> {
    let mut roots = vec![PathBuf::from("/Applications"), PathBuf::from("/System/Applications/Utilities")];
    let home = std::env::var_os("HOME").map(PathBuf::from).filter(|p| p.is_absolute());
    if let Some(home) = &home {
        roots.push(home.join("Applications"));
        roots.push(home.join("Applications/JetBrains Toolbox"));
    }
    Resolver {
        roots,
        toolbox: home.map(|h| h.join("Library/Application Support/JetBrains/Toolbox/apps")),
        lookup: &native::lookup,
        identity: native::identity,
    }
}

impl Resolver<'_> {
    fn discover(&self, spec: &TrustedAppSpec) -> Option<Candidate> {
        for &id in spec.bundle_ids {
            if let Some(path) = (self.lookup)(id) {
                return Some(Candidate { path, registered_id: Some(id) });
            }
        }
        for dir in &self.roots {
            for name in spec.app_names {
                let path = dir.join(name);
                if path.symlink_metadata().is_ok() {
                    return Some(Candidate { path, registered_id: None });
                }
            }
        }
        // 旧版 Toolbox 使用 apps/<产品>/<频道>/<构建>/<IDE>.app；不跟随目录软链。
        if spec.adapter == Adapter::JetBrains {
            let path = toolbox_candidate(self.toolbox.as_deref()?, spec.app_names, 3)?;
            return Some(Candidate { path, registered_id: None });
        }
        None
    }

    pub(super) fn detected(&self, spec: &TrustedAppSpec) -> bool {
        spec.bundle_ids.is_empty() || self.discover(spec).is_some()
    }

    pub(super) fn verify(&self, spec: &TrustedAppSpec) -> Result<VerifiedApp, String> {
        let candidate = self.discover(spec).ok_or_else(|| format!("本机未找到 {}", spec.label))?;
        let invalid = || format!("{} 的应用包路径或身份校验失败，已拒绝打开", spec.label);
        if !candidate.path.is_absolute() {
            return Err(invalid());
        }
        let bundle = candidate.path.canonicalize().map_err(|_| invalid())?;
        let installed = self.roots.iter().any(|root| bundle.starts_with(root))
            || (spec.adapter == Adapter::JetBrains
                && self.toolbox.as_ref().is_some_and(|root| bundle.starts_with(root)));
        if !installed || !bundle.is_dir() || bundle.extension().is_none_or(|ext| !ext.eq_ignore_ascii_case("app")) {
            return Err(invalid());
        }
        let plist = inside(&bundle, "Contents/Info.plist")?.ok_or_else(invalid)?;
        if !plist.is_file() {
            return Err(invalid());
        }
        let (id, executable) = (self.identity)(&plist).ok_or_else(invalid)?;
        let bundle_id = spec.bundle_ids.iter().copied().find(|&allowed| allowed == id).ok_or_else(invalid)?;
        if candidate.registered_id.is_some_and(|registered| registered != bundle_id)
            || Path::new(&executable).file_name() != Some(executable.as_ref())
        {
            return Err(invalid());
        }
        // 一个同名空目录，甚至只有匹配的 Info.plist，都不能作为可执行的应用包。
        let main = inside(&bundle, &format!("Contents/MacOS/{executable}"))?.ok_or_else(invalid)?;
        if !is_executable(&main) {
            return Err(invalid());
        }

        let mut cli = None;
        for relative in spec.cli_paths {
            if let Some(path) = inside(&bundle, relative)? {
                if !is_executable(&path) {
                    return Err(invalid());
                }
                cli = Some(path);
                break;
            }
        }
        Ok(VerifiedApp { bundle, bundle_id, registered: candidate.registered_id.is_some(), cli })
    }
}

/// 只有真实缺失的组件才允许回退。同名悬空链接、越界链接（包括中间目录）和不可读文件一律报错。
fn inside(bundle: &Path, relative: &str) -> Result<Option<PathBuf>, String> {
    let mut current = bundle.to_path_buf();
    for part in Path::new(relative).components() {
        let Component::Normal(name) = part else { return Err("非法的应用包内路径".into()) };
        current.push(name);
        match current.symlink_metadata() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("无法核验应用包内路径".into()),
            Ok(_) => {
                current = current.canonicalize().map_err(|_| "应用包内链接无效")?;
                if !current.starts_with(bundle) || current == bundle {
                    return Err("应用包内路径越界，已拒绝执行".into());
                }
            }
        }
    }
    Ok(Some(current))
}

pub(super) fn is_executable(path: &Path) -> bool {
    let Ok(meta) = path.symlink_metadata() else { return false };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

fn toolbox_candidate(root: &Path, names: &[&str], depth: u8) -> Option<PathBuf> {
    for name in names {
        let path = root.join(name);
        if path.symlink_metadata().is_ok() {
            return Some(path);
        }
    }
    if depth == 0 {
        return None;
    }
    let mut dirs: Vec<_> = fs::read_dir(root)
        .ok()?
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path())
        .filter(|path| !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("app")))
        .collect();
    dirs.sort_unstable();
    dirs.into_iter().rev().find_map(|dir| toolbox_candidate(&dir, names, depth - 1))
}
