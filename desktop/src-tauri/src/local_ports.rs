//! 仅用于用户主动预览的开发服务提示，不参与 Sidecar 身份判断，也不探活端口。
//! 缓存的是进程采样；每位调用者用自己的 worktree 和排除端口投影，绝不共享归属结论。
use serde::Serialize;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    net::IpAddr,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const TTL: Duration = Duration::from_secs(12);
const MIN_REFRESH: Duration = Duration::from_secs(2);
const SCAN_TIMEOUT: Duration = Duration::from_millis(2300);
const OUTPUT_LIMIT: usize = 512 * 1024;
// 短进程名只含无需 JSON 转义的 ASCII；最长回环 URL、字段名与分隔符合计每项不到 160 字节。
const MAX_EXPORTED_PORTS: usize = OUTPUT_LIMIT / 160;
const MAX_PIDS: usize = 1024;
const PARENT_DEPTH: usize = 5;
const DEV_PORT: u16 = 1420;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
enum Confidence {
    Unknown,
    Medium,
    High,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalPort {
    port: u16,
    url: String,
    listening: bool,
    confidence: Confidence,
    #[serde(skip_serializing_if = "Option::is_none")]
    process_name: Option<String>,
}

#[derive(Debug)]
struct Socket {
    pid: u32,
    name: Option<String>,
    port: u16,
    host: String,
}

#[derive(Default)]
struct Snapshot {
    sockets: Vec<Socket>,
    parents: HashMap<u32, u32>,
    directories: HashMap<u32, PathBuf>,
    shared: BTreeSet<u32>,
}

fn short_name(text: &str) -> Option<String> {
    // lsof 的 c 字段而非 argv；连路径、空白与控制符都不接受。
    (!text.is_empty()
        && text.len() <= 32
        && text
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-._+".contains(&c)))
    .then(|| text.to_owned())
}

fn shared_process(name: &str) -> bool {
    // Darwin 的进程名可能在 com.docker.backend 中间被截断。
    let name = name.to_ascii_lowercase();
    name.starts_with("com.dock")
        || name.starts_with("docker")
        || name.starts_with("pnpm")
        || matches!(name.as_str(), "turbo" | "turbod" | "turbo-daemon")
}

// -F0 在字段间用 NUL、在进程/文件组之间另加换行。只解析完整字段，
// 即使达到输出上限、路径内含换行或工具因权限提前退出，也不能串到下一个 PID。
fn fields(output: &[u8]) -> impl Iterator<Item = (u8, &str)> {
    output.split_inclusive(|b| *b == 0).filter_map(|raw| {
        let field = raw.strip_suffix(&[0])?;
        let (key, value) = field.strip_prefix(b"\n").unwrap_or(field).split_first()?;
        Some((*key, std::str::from_utf8(value).ok()?))
    })
}

fn socket_address(value: &str, ipv6: bool) -> Option<(String, u16)> {
    let (host, port) = value.rsplit_once(':')?;
    let port = port.parse::<u16>().ok()?;
    if port == 0 || port == DEV_PORT {
        return None;
    }
    // 仅返回本机回环可达的绑定。不要将只绑定某张网卡的服务伪装成 localhost。
    let host = match host {
        "*" if ipv6 => "[::1]".to_owned(),
        "*" => "127.0.0.1".to_owned(),
        _ => match host.trim_matches(['[', ']']).parse::<IpAddr>().ok()? {
            IpAddr::V4(ip) if ip.is_loopback() => ip.to_string(),
            IpAddr::V4(ip) if ip.is_unspecified() => "127.0.0.1".to_owned(),
            IpAddr::V6(ip) if ip.is_unspecified() || ip.is_loopback() => "[::1]".to_owned(),
            IpAddr::V6(ip) => ip
                .to_ipv4_mapped()
                .filter(|v4| v4.is_loopback())?
                .to_string(),
            _ => return None,
        },
    };
    Some((host, port))
}

impl Snapshot {
    fn listeners(output: &[u8]) -> Self {
        let mut scan = Self::default();
        let (mut pid, mut name, mut ipv6) = (None, None, false);
        for (key, value) in fields(output) {
            match key {
                b'p' => {
                    pid = value.parse::<u32>().ok().filter(|p| *p > 1);
                    name = None;
                    ipv6 = false;
                }
                b'c' => {
                    name = short_name(value);
                    if let Some(id) = pid.filter(|_| shared_process(value)) {
                        scan.shared.insert(id);
                    }
                }
                b't' => ipv6 = value == "IPv6",
                b'n' => {
                    if let (Some(pid), Some((host, port))) = (pid, socket_address(value, ipv6)) {
                        scan.sockets.push(Socket {
                            pid,
                            name: name.clone(),
                            port,
                            host,
                        });
                    }
                }
                _ => {}
            }
        }
        scan
    }

    fn add_parents(&mut self, output: &[u8], requested: &BTreeSet<u32>) {
        for row in output.split_inclusive(|b| *b == b'\n') {
            let Some(line) = row
                .strip_suffix(b"\n")
                .and_then(|s| std::str::from_utf8(s).ok())
            else {
                continue;
            };
            let mut pair = line.split_whitespace().map(str::parse::<u32>);
            if let (Some(Ok(pid)), Some(Ok(parent)), None) = (pair.next(), pair.next(), pair.next())
            {
                if requested.contains(&pid) && parent > 1 && pid != parent {
                    self.parents.insert(pid, parent);
                }
            }
        }
    }

    fn add_directories(&mut self, output: &[u8], requested: &BTreeSet<u32>) {
        let mut pid = None;
        for (key, value) in fields(output) {
            if key == b'p' {
                pid = value.parse::<u32>().ok().filter(|p| requested.contains(p));
            } else if let Some(pid) = pid {
                if key == b'c' && shared_process(value) {
                    self.shared.insert(pid);
                } else if key == b'n' && Path::new(value).is_absolute() {
                    self.directories.insert(pid, PathBuf::from(value));
                }
            }
        }
    }

    fn confidence(&self, mut pid: u32, root: Option<&Path>) -> Confidence {
        let Some(root) = root else {
            return Confidence::Unknown;
        };
        for depth in 0..=PARENT_DEPTH {
            if self.shared.contains(&pid) {
                break;
            }
            let Some(cwd) = self.directories.get(&pid) else {
                break;
            };
            // lsof 给出内核 cwd。只对根内的候选做 realpath 复核，避免访问无关目录。
            if cwd.starts_with(root)
                && cwd
                    .canonicalize()
                    .is_ok_and(|real| real.starts_with(root) && real.is_dir())
            {
                return if depth == 0 {
                    Confidence::High
                } else {
                    Confidence::Medium
                };
            }
            let Some(parent) = self.parents.get(&pid) else {
                break;
            };
            pid = *parent;
        }
        Confidence::Unknown
    }

    fn project(&self, worktree: Option<&str>, excluded: &[u16]) -> Vec<LocalPort> {
        let root = worktree
            .map(Path::new)
            .filter(|p| p.is_absolute())
            .and_then(|p| p.canonicalize().ok())
            .filter(|p| p.parent().is_some() && p.is_dir());
        let mut ports = BTreeMap::<u16, LocalPort>::new();
        let mut confidence = HashMap::new();
        for socket in &self.sockets {
            if excluded.contains(&socket.port) {
                continue;
            }
            let rank = *confidence
                .entry(socket.pid)
                .or_insert_with(|| self.confidence(socket.pid, root.as_deref()));
            // IPv4/IPv6 双栈与共享监听按端口去重，优先归属更明确的进程。
            if ports
                .get(&socket.port)
                .is_some_and(|old| old.confidence >= rank)
            {
                continue;
            }
            ports.insert(
                socket.port,
                LocalPort {
                    port: socket.port,
                    url: format!("http://{}:{}/", socket.host, socket.port),
                    listening: true,
                    confidence: rank,
                    process_name: socket.name.clone(),
                },
            );
        }
        let mut ports: Vec<_> = ports.into_values().collect();
        if ports.len() > MAX_EXPORTED_PORTS {
            // 同一个进程可监听大量端口。限制 IPC 载荷时优先保留能归入会话的服务。
            ports.sort_by_key(|p| std::cmp::Reverse(p.confidence));
            ports.truncate(MAX_EXPORTED_PORTS);
        }
        ports
    }
}

/// 一次采样的所有子命令共用同一个时间和字节预算。非阻塞读取避免管道满或无输出时卡在 read。
struct Budget {
    deadline: Instant,
    remaining: usize,
}

impl Budget {
    fn new() -> Self {
        Self {
            deadline: Instant::now() + SCAN_TIMEOUT,
            remaining: OUTPUT_LIMIT,
        }
    }

    fn available(&self) -> bool {
        self.remaining > 0 && Instant::now() < self.deadline
    }

    #[cfg(unix)]
    fn read(&mut self, cmd: &mut Command) -> Vec<u8> {
        use std::{
            io::{ErrorKind, Read},
            os::{fd::AsRawFd, unix::process::CommandExt},
            process::Stdio,
        };

        let mut out = Vec::new();
        if !self.available() {
            return out;
        }
        let Ok(mut child) = cmd
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()
        else {
            return out;
        };
        let mut pipe = child.stdout.take().expect("piped stdout");
        // SAFETY: pipe 在整个调用期间持有此 fd；只修改子进程标准输出的本地读端。
        let nonblocking =
            unsafe { libc::fcntl(pipe.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) } == 0;
        let mut buf = [0u8; 8192];
        while nonblocking && self.available() {
            let limit = self.remaining.min(buf.len());
            match pipe.read(&mut buf[..limit]) {
                Ok(0) => match child.try_wait() {
                    Ok(Some(_)) => return out,
                    Ok(None) => {}
                    Err(_) => break,
                },
                Ok(n) => {
                    self.remaining -= n;
                    out.extend_from_slice(&buf[..n]);
                    continue;
                }
                Err(e) if e.kind() == ErrorKind::WouldBlock => {}
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
            std::thread::sleep(Duration::from_millis(4));
        }
        // 未 wait 的直系子进程占着 PID；独立进程组同时覆盖 lsof 派生的辅助进程。
        // SAFETY: process_group(0) 令新组的 PGID 恰为这个 child 的 PID。
        unsafe {
            libc::killpg(child.id() as libc::pid_t, libc::SIGKILL);
        }
        let _ = child.kill();
        let _ = child.wait();
        out
    }
}

#[cfg(target_os = "macos")]
fn user_lsof() -> Command {
    // SAFETY: geteuid 不接收指针。只看当前用户，不读取命令行、环境、远端连接或文件列表。
    let uid = unsafe { libc::geteuid() }.to_string();
    let mut cmd = Command::new("/usr/sbin/lsof");
    cmd.args(["-nP", "-a", "-u", &uid]);
    cmd
}

#[cfg(target_os = "macos")]
fn sample() -> Snapshot {
    let mut budget = Budget::new();
    let output = budget.read(user_lsof().args(["-iTCP", "-sTCP:LISTEN", "-F0pcnt"]));
    let mut scan = Snapshot::listeners(&output);
    // 本进程的临时 HTML 响应器不是开发服务，不可进入候选或单飞缓存。
    scan.sockets.retain(|s| s.pid != std::process::id());
    let mut pids: BTreeSet<_> = scan.sockets.iter().map(|s| s.pid).take(MAX_PIDS).collect();
    if pids.is_empty() {
        return scan;
    }
    let list = |set: &BTreeSet<u32>| set.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
    let mut layer = pids.clone();
    for _ in 0..PARENT_DEPTH {
        if layer.is_empty() || !budget.available() {
            break;
        }
        let pairs =
            budget.read(Command::new("/bin/ps").args(["-o", "pid=,ppid=", "-p", &list(&layer)]));
        scan.add_parents(&pairs, &layer);
        layer = layer
            .iter()
            .filter_map(|p| scan.parents.get(p).copied())
            .filter(|parent| !pids.contains(parent))
            .take(MAX_PIDS - pids.len())
            .collect();
        pids.extend(&layer);
    }
    let dirs = budget.read(user_lsof().args(["-p", &list(&pids), "-d", "cwd", "-F0pcn"]));
    scan.add_directories(&dirs, &pids);
    scan
}

#[cfg(not(target_os = "macos"))]
fn sample() -> Snapshot {
    Snapshot::default()
}

#[derive(Clone, Default)]
pub(crate) struct LocalPorts(Arc<Mutex<Option<(Instant, Arc<Snapshot>)>>>);

impl LocalPorts {
    // 锁只在独立阻塞线程上获取。等待中的 force 请求也复用刚完成的采样，不再起第二批 lsof。
    fn snapshot(&self, force: bool, scan: impl FnOnce() -> Snapshot) -> Arc<Snapshot> {
        let mut cache = self.0.lock().unwrap_or_else(|poison| poison.into_inner());
        let max_age = if force { MIN_REFRESH } else { TTL };
        if let Some((at, snapshot)) = &*cache {
            if at.elapsed() < max_age {
                return snapshot.clone();
            }
        }
        let snapshot = Arc::new(scan());
        *cache = Some((Instant::now(), snapshot.clone()));
        snapshot
    }
}

#[tauri::command]
pub(crate) async fn list_local_ports(
    scanner: tauri::State<'_, LocalPorts>,
    worktree: Option<String>,
    excluded_ports: Vec<u16>,
    force: Option<bool>,
) -> Result<Vec<LocalPort>, String> {
    let scanner = scanner.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        scanner
            .snapshot(force.unwrap_or(false), sample)
            .project(worktree.as_deref(), &excluded_ports)
    })
    .await
    .map_err(|_| "本机端口采样已中断".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_tools_recognize_our_own_ephemeral_listener_and_worktree() {
        // 只枚举本测试 PID，不依赖开发机已有服务，也不打印进程、路径或端口清单。
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let pid = std::process::id();
        let ids = BTreeSet::from([pid]);
        let mut budget = Budget::new();
        let sockets = budget.read(user_lsof().args([
            "-p",
            &pid.to_string(),
            "-iTCP",
            "-sTCP:LISTEN",
            "-F0pcnt",
        ]));
        let mut scan = Snapshot::listeners(&sockets);
        let parents =
            budget.read(Command::new("/bin/ps").args(["-o", "pid=,ppid=", "-p", &pid.to_string()]));
        scan.add_parents(&parents, &ids);
        assert!(scan.parents.contains_key(&pid));
        let cwd = budget.read(user_lsof().args(["-p", &pid.to_string(), "-d", "cwd", "-F0pcn"]));
        scan.add_directories(&cwd, &ids);
        let root = std::env::current_dir().unwrap();
        let ports = scan.project(root.to_str(), &[]);
        assert!(ports
            .iter()
            .any(|p| p.port == port && p.confidence == Confidence::High));
        assert!(scan
            .project(root.to_str(), &[port])
            .iter()
            .all(|p| p.port != port));
    }

    #[test]
    fn parses_complete_listeners_and_only_projects_sanitized_loopback_fields() {
        let scan = Snapshot::listeners(
            b"p12\0cnode\0\ntIPv6\0n[::1]:5173\0\ntIPv4\0n*:5173\0\n\
              p13\0c/path/bad --args\0\ntIPv4\0n*:3010\0\nn192.168.1.3:3200\0\n\
              n127.0.0.1:0\0\nn127.0.0.1:99999\0\nn*:7420\0\nn*:17441\0\nn*:1420\0\n\
              p14\0cnot\np555\0\ntIPv6\0n*:8080\0\nn[::]:4500\0\nn[::1]:33",
        );
        let ports = scan.project(None, &[7420, 17441]);
        assert_eq!(
            ports.iter().map(|p| p.port).collect::<Vec<_>>(),
            [3010, 4500, 5173, 8080]
        );
        assert_eq!(ports[1].url, "http://[::1]:4500/");
        assert_eq!(ports[3].url, "http://[::1]:8080/");
        assert_eq!(ports[3].process_name, None);
        assert_eq!(
            serde_json::to_value(&ports[0]).unwrap(),
            serde_json::json!({
                "port": 3010, "url": "http://127.0.0.1:3010/", "confidence": "unknown", "listening": true
            })
        );
        assert_eq!(
            serde_json::to_value(&ports[2]).unwrap(),
            serde_json::json!({
                "port": 5173, "url": "http://[::1]:5173/", "confidence": "unknown", "listening": true, "processName": "node"
            })
        );
        assert_eq!(scan.project(None, &[5173]).len(), 5);
        assert!(short_name(&"x".repeat(33)).is_none());
        assert!(short_name("abc@private").is_none());
        assert!(Snapshot::listeners(b"").project(None, &[]).is_empty());
    }

    #[test]
    fn many_sockets_also_fit_the_ipc_budget_without_crowding_out_the_worktree() {
        let here = std::env::current_dir().unwrap();
        let mut scan = Snapshot::default();
        for port in 10_000..=10_000 + MAX_EXPORTED_PORTS as u16 {
            scan.sockets.push(Socket {
                pid: 2,
                name: short_name(&"n".repeat(32)),
                host: "127.255.255.255".into(),
                port,
            });
        }
        scan.sockets.last_mut().unwrap().pid = 3;
        scan.directories.insert(3, here.clone());
        let result = scan.project(here.to_str(), &[]);
        assert_eq!(result.len(), MAX_EXPORTED_PORTS);
        assert_eq!(result[0].confidence, Confidence::High);
        assert!(serde_json::to_vec(&result).unwrap().len() <= OUTPUT_LIMIT);
    }

    #[test]
    fn attribution_is_recomputed_under_each_real_root_and_stops_at_shared_daemons() {
        let here = std::env::current_dir().unwrap().canonicalize().unwrap();
        let root = here.join("src");
        let mono = root.join("open_external");
        let other = here.join("objc");
        let mut scan = Snapshot::listeners(
            b"p21\0cnode\0\nn*:3010\0\np22\0cPython\0\nn*:3011\0\n\
              p23\0ccom.docker.backend\0\nn*:3012\0\np24\0cpnpm\0\nn*:3013\0\n\
              p25\0cnode\0\nn*:3014\0\np26\0cnode\0\nn*:3015\0\np27\0cnode\0\nn*:3016\0\n\
              p28\0cnode\0\nn*:3017\0\np29\0cnode\0\nn*:3018\0",
        );
        let ids = (21..=35).collect();
        scan.add_parents(
            b"22 30\n30 31\n25 31\n26 32\n27 27\n28 29\n29 28\n3 31\n",
            &ids,
        );
        let cwd = |id, path: &Path| format!("p{id}\0\nn{}\0\n", path.display());
        let text = [
            cwd(21, &mono),
            cwd(22, &other),
            cwd(23, &mono),
            cwd(24, &root),
            cwd(26, &other),
            cwd(27, &root.join("../objc")),
            cwd(28, &other),
            cwd(29, &other),
            cwd(30, &other),
            cwd(31, &root),
            format!("p32\0cturbod\0\nn{}\0\n", root.display()),
        ]
        .join("");
        scan.add_directories(text.as_bytes(), &ids);
        assert_eq!(scan.parents.get(&3), None);
        let ports = scan.project(root.to_str(), &[]);
        assert_eq!(ports[0].confidence, Confidence::High);
        assert_eq!(ports[1].confidence, Confidence::Medium);
        assert!(ports[2..]
            .iter()
            .all(|p| p.confidence == Confidence::Unknown));
        assert!(!serde_json::to_string(&ports)
            .unwrap()
            .contains(&here.to_string_lossy().to_string()));
        let other_ports = scan.project(other.to_str(), &[3014]);
        assert_eq!(other_ports[0].confidence, Confidence::Unknown);
        assert_eq!(other_ports[1].confidence, Confidence::High);
        for invalid in [
            None,
            Some(""),
            Some("src"),
            Some("/"),
            here.join("Cargo.toml").to_str(),
        ] {
            assert!(scan
                .project(invalid, &[])
                .iter()
                .all(|p| p.confidence == Confidence::Unknown));
        }
    }

    #[test]
    fn shared_inflight_result_force_debounce_and_cache_expiry() {
        let cache = LocalPorts::default();
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let sample = || {
            calls.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            std::thread::sleep(Duration::from_millis(10));
            Snapshot::default()
        };
        std::thread::scope(|s| {
            for i in 0..8 {
                let cache = cache.clone();
                let scan = &sample;
                s.spawn(move || cache.snapshot(i % 2 == 0, scan));
            }
        });
        cache.snapshot(true, sample);
        assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 1);
        cache.0.lock().unwrap().as_mut().unwrap().0 -= MIN_REFRESH;
        cache.snapshot(false, sample);
        assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 1);
        cache.snapshot(true, sample);
        cache.0.lock().unwrap().as_mut().unwrap().0 -= TTL;
        cache.snapshot(false, sample);
        assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 3);
    }

    #[cfg(unix)]
    #[test]
    fn byte_limit_and_deadline_stop_and_reap_children_without_waiting_for_eof() {
        let start = Instant::now();
        let mut budget = Budget {
            deadline: start + Duration::from_secs(1),
            remaining: 32,
        };
        assert_eq!(budget.read(&mut Command::new("/usr/bin/yes")).len(), 32);
        assert!(!budget.available());
        let mut budget = Budget {
            deadline: Instant::now() + Duration::from_millis(60),
            remaining: OUTPUT_LIMIT,
        };
        assert!(budget.read(Command::new("/bin/sleep").arg("5")).is_empty());
        assert!(!budget.available());
        assert!(start.elapsed() < SCAN_TIMEOUT);
    }
}
