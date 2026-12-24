//! 一个预览实例只服务一份内存文档。资源由 Registry 独占，URL 不进入可序列化状态。
use std::{
    io::{self, Read, Write},
    net::{Shutdown, TcpListener, TcpStream},
    os::{fd::AsRawFd, unix::net::UnixStream},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use tauri::Url;

const MAX_HTML_BYTES: usize = 2 * 1024 * 1024;
const SERVER_ERROR: &str = "无法启动静态沙箱预览";
const CSP: &str = "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";

pub(super) struct StaticDocument {
    pub(super) url: Url,
    pub(super) title: String,
    cancel: UnixStream,
    worker: Option<JoinHandle<()>>,
}

fn file_name(title: Option<String>) -> String {
    let name: String = title
        .as_deref()
        .unwrap_or_default()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .chars()
        .filter(|c| {
            !c.is_control() && !matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        .take(128)
        .collect();
    match name.trim() {
        "" | "." | ".." => "预览.html".into(),
        name => name.to_owned(),
    }
}

impl StaticDocument {
    pub(super) fn start(html: String, title: Option<String>) -> Result<Self, &'static str> {
        if html.len() > MAX_HTML_BYTES {
            return Err("静态预览仅支持 2 MiB 以内的 HTML，请启动本地开发服务预览");
        }
        let mut token = [0u8; 24];
        // SAFETY: 系统随机源直接填充固定长度的可写缓冲区；失败时不生成可预测的替代地址。
        if unsafe { libc::getentropy(token.as_mut_ptr().cast(), token.len()) } != 0 {
            return Err(SERVER_ERROR);
        }
        let listener = TcpListener::bind("127.0.0.1:0").map_err(|_| SERVER_ERROR)?;
        listener.set_nonblocking(true).map_err(|_| SERVER_ERROR)?;
        let host = listener.local_addr().map_err(|_| SERVER_ERROR)?.to_string();
        let path = format!("/s/{}", hex::encode(token));
        let url = Url::parse(&format!("http://{host}{path}")).map_err(|_| SERVER_ERROR)?;
        let (cancel, stop) = UnixStream::pair().map_err(|_| SERVER_ERROR)?;
        let worker = thread::Builder::new()
            .name("preview-html".into())
            .spawn(move || {
                while ready(&stop, &listener, libc::POLLIN, None) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let _ = respond(stream, &stop, &host, &path, &html);
                        }
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => continue,
                        Err(_) => break,
                    }
                }
            })
            .map_err(|_| SERVER_ERROR)?;
        Ok(Self {
            url,
            title: file_name(title),
            cancel,
            worker: Some(worker),
        })
    }
}

impl Drop for StaticDocument {
    fn drop(&mut self) {
        // 同时唤醒 accept、半包读取和慢客户端写入；回收后没有旧监听、token 或正文。
        let _ = self.cancel.shutdown(Shutdown::Write);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

// 所有 TCP 操作均非阻塞。空闲时不轮询，取消信号优先于网络事件。
fn ready(stop: &UnixStream, socket: &impl AsRawFd, events: i16, deadline: Option<Instant>) -> bool {
    let mut fds = [
        libc::pollfd {
            fd: stop.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        },
        libc::pollfd {
            fd: socket.as_raw_fd(),
            events,
            revents: 0,
        },
    ];
    loop {
        let timeout = deadline.map_or(-1, |end| {
            end.saturating_duration_since(Instant::now()).as_millis() as i32
        });
        if timeout == 0 {
            return false;
        }
        // SAFETY: 两个借用的文件描述符在 poll 返回前都存活，数组长度即传入的 nfds。
        let n = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as _, timeout) };
        if n < 0 && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
            continue;
        }
        return n > 0 && fds[0].revents == 0 && fds[1].revents & events != 0;
    }
}

fn respond(
    mut stream: TcpStream,
    stop: &UnixStream,
    host: &str,
    path: &str,
    html: &str,
) -> io::Result<()> {
    stream.set_nonblocking(true)?;
    let deadline = Some(Instant::now() + Duration::from_secs(2));
    let mut request = [0; 16 * 1024];
    let mut used = 0;
    while used < request.len() && ready(stop, &stream, libc::POLLIN, deadline) {
        let n = stream.read(&mut request[used..])?;
        if n == 0 {
            return Ok(());
        }
        let start = used.saturating_sub(3);
        used += n;
        if request[start..used].windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    let request = std::str::from_utf8(&request[..used]).unwrap_or_default();
    let (headers, body) = response(request, host, path, html);
    for mut bytes in [headers.as_bytes(), body.as_bytes()] {
        while !bytes.is_empty() {
            if !ready(stop, &stream, libc::POLLOUT, deadline) {
                return Ok(());
            }
            let n = stream.write(bytes)?;
            if n == 0 {
                return Ok(());
            }
            bytes = &bytes[n..];
        }
    }
    Ok(())
}

fn response<'a>(request: &str, host: &str, path: &str, html: &'a str) -> (String, &'a str) {
    let mut lines = request
        .split_once("\r\n\r\n")
        .map_or("", |(head, _)| head)
        .split("\r\n");
    let line = lines.next().unwrap_or_default();
    if !line.starts_with("GET ") {
        return ("HTTP/1.1 405 Method Not Allowed\r\nAllow: GET\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into(), "");
    }
    // 不规范化路径、不接受 query 或代理形式，且拒绝其它域名解析到本机的请求。
    let mut hosts = lines
        .filter_map(|line| line.split_once(':'))
        .filter(|(key, _)| key.eq_ignore_ascii_case("Host"))
        .map(|(_, value)| value.trim());
    if !matches!(line.strip_prefix("GET ").and_then(|s| s.split_once(' ')),
        Some((p, "HTTP/1.1" | "HTTP/1.0")) if p == path)
        || hosts.next() != Some(host)
        || hosts.next().is_some()
    {
        return (
            "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into(),
            "",
        );
    }
    (
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n\
        Content-Security-Policy: {CSP}\r\nX-Content-Type-Options: nosniff\r\n\
        Cache-Control: no-store\r\nReferrer-Policy: no-referrer\r\n\
        X-Frame-Options: DENY\r\nX-DNS-Prefetch-Control: off\r\n\
        Content-Length: {}\r\nConnection: close\r\n\r\n",
            html.len()
        ),
        html,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn get(doc: &StaticDocument, method: &str, path: &str, host: Option<&str>) -> String {
        let address = doc.url.socket_addrs(|| None).unwrap()[0];
        let mut stream = TcpStream::connect(address).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let authority = address.to_string();
        let host = host.unwrap_or(&authority);
        write!(stream, "{method} {path} HTTP/1.1\r\nHost: {host}\r\n\r\n").unwrap();
        let mut reply = String::new();
        stream.read_to_string(&mut reply).unwrap();
        reply
    }

    #[test]
    fn only_the_exact_random_get_serves_the_in_memory_document_with_real_sandbox_headers() {
        let html = "<meta charset=utf-8><p>草稿</p><script>document.title = 'ran'</script>";
        let doc = StaticDocument::start(html.into(), None).unwrap();
        let other = StaticDocument::start("second".into(), None).unwrap();
        assert_eq!(doc.url.host_str(), Some("127.0.0.1"));
        let path = doc.url.path();
        let token = path.strip_prefix("/s/").unwrap();
        assert!(token.len() >= 32 && token.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(path, other.url.path());
        for bad in [
            "/",
            "/favicon.ico",
            "/s/invalid",
            other.url.path(),
            &format!("{path}?a=1"),
            &format!("{path}/"),
        ] {
            let reply = get(&doc, "GET", bad, None);
            assert!(reply.starts_with("HTTP/1.1 404 ") && reply.ends_with("\r\n\r\n"));
        }
        for method in ["HEAD", "POST", "PUT", "OPTIONS", "DELETE"] {
            let reply = get(&doc, method, path, None);
            assert!(reply.starts_with("HTTP/1.1 405 ") && reply.ends_with("\r\n\r\n"));
        }
        assert!(get(&doc, "GET", path, Some("example.org")).starts_with("HTTP/1.1 404 "));
        let reply = get(&doc, "GET", path, None);
        let (headers, body) = reply.split_once("\r\n\r\n").unwrap();
        assert_eq!(body, html);
        for value in [
            "HTTP/1.1 200 OK",
            "Content-Type: text/html; charset=utf-8",
            "Content-Security-Policy: sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:",
            "X-Content-Type-Options: nosniff",
            "Cache-Control: no-store",
            "Referrer-Policy: no-referrer",
            &format!("Content-Length: {}", html.len()),
        ] {
            assert!(headers.lines().any(|line| line == value), "{value}");
        }
        assert!(!headers.contains("Access-Control-Allow-Origin"));
    }

    #[test]
    fn limit_counts_utf8_bytes_and_disposal_interrupts_a_partial_request() {
        let html = "é".repeat(MAX_HTML_BYTES / 2);
        assert!(StaticDocument::start(format!("{html}a"), None).is_err());
        let doc =
            StaticDocument::start(html.clone(), Some("dir\\child/预览\u{202e}\r\n.htm".into()))
                .unwrap();
        assert_eq!(doc.title, "预览.htm");
        assert_eq!(
            get(&doc, "GET", doc.url.path(), None)
                .split_once("\r\n\r\n")
                .unwrap()
                .1,
            html
        );
        let address = doc.url.socket_addrs(|| None).unwrap()[0];
        let mut client = TcpStream::connect(address).unwrap();
        client.write_all(b"GET /s/").unwrap();
        let start = Instant::now();
        drop(doc);
        assert!(start.elapsed() < Duration::from_secs(1));
        assert!(TcpStream::connect(address).is_err());
    }
}
