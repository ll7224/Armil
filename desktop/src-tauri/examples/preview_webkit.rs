//! macOS 实机冒烟：cargo run --example preview_webkit [-- --noise]。只启动隔离测试窗，不连接核心。
#[cfg(target_os = "macos")]
#[path = "../src/preview_webview/static_html.rs"]
mod static_html;

#[cfg(target_os = "macos")]
fn main() -> tauri::Result<()> {
    use std::{
        ffi::{c_char, c_void, CStr},
        sync::mpsc::{channel, Sender},
        time::Duration,
    };
    use tauri::{webview::PageLoadEvent, WebviewUrl, WebviewWindowBuilder};

    type Image = Option<(&'static str, usize, u32, u32)>;

    fn inspect(data: &[u8], mime: &CStr) -> Image {
        let (kind, w, h) = match mime.to_bytes() {
            b"image/png"
                if data.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
                    && data.ends_with(b"IEND\xaeB\x60\x82") =>
            {
                (
                    "image/png",
                    u32::from_be_bytes(data[16..20].try_into().ok()?),
                    u32::from_be_bytes(data[20..24].try_into().ok()?),
                )
            }
            b"image/jpeg"
                if data.starts_with(&[0xff, 0xd8, 0xff]) && data.ends_with(&[0xff, 0xd9]) =>
            {
                let sof = data
                    .windows(9)
                    .find(|s| s[0] == 0xff && matches!(s[1], 0xc0 | 0xc2))?;
                (
                    "image/jpeg",
                    u16::from_be_bytes([sof[7], sof[8]]) as u32,
                    u16::from_be_bytes([sof[5], sof[6]]) as u32,
                )
            }
            _ => return None,
        };
        ((1..=2400).contains(&w) && (1..=2400).contains(&h)).then_some((kind, data.len(), w, h))
    }

    #[link(name = "agent_os_macos", kind = "static")]
    unsafe extern "C" {
        fn armil_preview_capture(
            view: *mut c_void,
            context: *mut c_void,
            reply: unsafe extern "C" fn(*mut c_void, *const u8, usize, *const c_char),
        );
    }
    unsafe extern "C" fn reply(
        context: *mut c_void,
        bytes: *const u8,
        n: usize,
        mime: *const c_char,
    ) {
        // SAFETY: 和生产桥一样只在回调内借用 NSData。
        let result = unsafe { Box::from_raw(context.cast::<Sender<Image>>()) };
        let image = if bytes.is_null() || mime.is_null() || !(24..=5 * 1024 * 1024).contains(&n) {
            None
        } else {
            unsafe { inspect(std::slice::from_raw_parts(bytes, n), CStr::from_ptr(mime)) }
        };
        let _ = result.send(image);
    }

    fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
        let noise = std::env::args().any(|s| s == "--noise");
        // 密集像素使 PNG 超过上限，实测 JPEG 回退。页面自身不需要运行脚本。
        let content = if noise {
            r#"<style>body{margin:0}</style><svg width="100%" height="100vh">
               <filter id="noise"><feTurbulence baseFrequency=".84" type="fractalNoise"/>
               <feComponentTransfer><feFuncA type="linear" slope="0" intercept="1"/></feComponentTransfer></filter>
               <rect width="100%" height="100%" filter="url(#noise)"/></svg>"#
        } else {
            "<style>body{font:32px system-ui;padding:32px}</style><p>Armil · 静态沙箱预览</p>"
        };
        let html = format!("<!doctype html><title>Sandbox OK</title>{content}<script>document.title='SCRIPT RAN'</script>");
        let doc = static_html::StaticDocument::start(html, None)?;
        let (title_tx, title_rx) = channel();
        let (tx, rx) = channel::<Image>();
        let url = doc.url.clone();
        WebviewWindowBuilder::new(app, "preview-smoke", WebviewUrl::External(url.clone()))
            .incognito(true)
            .title(&doc.title)
            .inner_size(1280., if noise { 1280. } else { 800. })
            .on_navigation(move |target| *target == url)
            .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
            .on_download(|_, _| false)
            .on_document_title_changed(move |_, title| {
                let _ = title_tx.send(title);
            })
            .on_page_load(move |window, event| {
                if event.event() != PageLoadEvent::Finished {
                    return;
                }
                let sender = tx.clone();
                let _ = window.with_webview(move |view| unsafe {
                    armil_preview_capture(
                        view.inner().cast(),
                        Box::into_raw(Box::new(sender)).cast(),
                        reply,
                    );
                });
            })
            .build()?;
        let handle = app.handle().clone();
        std::thread::spawn(move || {
            let image = rx.recv_timeout(Duration::from_secs(15)).ok().flatten();
            let title = title_rx.try_iter().last();
            drop(doc);
            match (title.as_deref(), image) {
                (Some("Sandbox OK"), Some((mime, n, w, h))) => {
                    println!("WKWebView: script blocked, {mime} {w}×{h}, {n} bytes");
                    let expected = if noise { "image/jpeg" } else { "image/png" };
                    if mime != expected {
                        eprintln!("期望 {expected}，请检查屏幕分辨率与渲染结果");
                        handle.exit(1);
                        return;
                    }
                    handle.exit(0);
                }
                _ => {
                    eprintln!("WKWebView: sandbox title or snapshot validation failed");
                    handle.exit(1);
                }
            }
        });
        Ok(())
    }

    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    tauri::Builder::default().setup(setup).run(context)
}

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("此探针仅用于 macOS WKWebView");
}
