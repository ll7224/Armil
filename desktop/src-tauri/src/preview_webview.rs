//! 原生预览只能由 main 控制。窗口操作在主线程串行执行，状态锁不跨越
//! 可能同步回调的 WebKit / Tauri 调用；旧实例的迟到事件按 Rust 分配的标签丢弃。
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{
    webview::NewWindowResponse, AppHandle, Emitter, LogicalSize, Manager, Url, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder,
};

mod static_html;
use static_html::StaticDocument;

const INVALID_URL: &str = "请输入有效的 HTTP 或 HTTPS 预览地址";
const UNAVAILABLE: &str = "预览窗已关闭";
const FROZEN: &str = "应用正在更新或退出，暂时无法打开预览窗";
const STALE_CAPTURE: &str = "预览已变化，截图未添加";
const MAX_IMAGE_BYTES: usize = 5 * 1024 * 1024;

fn dev_mode() -> bool {
    cfg!(debug_assertions) && tauri::is_dev()
}

fn check_preview_url(raw: &str, dev_mode: bool) -> Result<Url, &'static str> {
    // URL 解析会折叠反斜杠、空 userinfo 和部分控制字符，必须先检查原串。
    if raw.len() > 4096
        || raw.contains('\\')
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(INVALID_URL);
    }
    let (scheme, rest) = raw.split_once("://").ok_or(INVALID_URL)?;
    let authority = rest.split(['/', '?', '#']).next().ok_or(INVALID_URL)?;
    if !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        || authority.is_empty()
        || authority.contains('@')
    {
        return Err(INVALID_URL);
    }
    let url = Url::parse(raw).map_err(|_| INVALID_URL)?;
    let host = url.host_str().ok_or(INVALID_URL)?.trim_end_matches('.');
    let local = host == "localhost"
        || host.ends_with(".localhost")
        || host
            .trim_matches(['[', ']'])
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.to_canonical().is_loopback() || ip.to_canonical().is_unspecified());
    if !matches!(url.scheme(), "http" | "https")
        || url.as_str().len() > 4096
        || url.port() == Some(0)
        || !url.username().is_empty()
        || url.password().is_some()
        || matches!(host, "" | "tauri.localhost" | "ipc.localhost")
        || (local && url.port() == Some(1420))
        || crate::is_trusted_main_caller("main", url.as_str(), dev_mode)
    {
        return Err(INVALID_URL);
    }
    Ok(url)
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum PreviewViewportPreset {
    #[default]
    Responsive,
    Desktop,
    Tablet,
    Mobile,
}

impl PreviewViewportPreset {
    fn size(self) -> (f64, f64) {
        match self {
            Self::Responsive => (1024., 720.),
            Self::Desktop => (1280., 800.),
            Self::Tablet => (768., 1024.),
            Self::Mobile => (390., 844.),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
enum PreviewMode {
    #[default]
    Http,
    StaticHtml,
}

enum PreviewTarget {
    Http(Url),
    Static(StaticDocument),
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreviewWindowState {
    instance: u64,
    revision: u64,
    open: bool,
    mode: PreviewMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    static_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    viewport: PreviewViewportPreset,
    always_on_top: bool,
    can_go_back: bool,
    can_go_forward: bool,
}

impl PreviewWindowState {
    fn label(&self) -> Option<String> {
        self.open.then(|| format!("preview-{}", self.instance))
    }
}

type Reply = Result<PreviewWindowState, String>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Freeze {
    Update,
    Exit,
}

#[derive(Default)]
struct Registry {
    state: PreviewWindowState,
    frozen: Option<Freeze>,
    document: Option<StaticDocument>,
}

impl Registry {
    fn reserve(
        &mut self,
        target: PreviewTarget,
        viewport: PreviewViewportPreset,
        always_on_top: bool,
    ) -> Result<(String, Url), &'static str> {
        if self.frozen.is_some() {
            return Err(FROZEN);
        }
        if self.state.open {
            return Err("已有预览窗");
        }
        let (url, mode) = match target {
            PreviewTarget::Http(url) => (url, PreviewMode::Http),
            PreviewTarget::Static(doc) => {
                let url = doc.url.clone();
                self.document = Some(doc);
                (url, PreviewMode::StaticHtml)
            }
        };
        self.state = PreviewWindowState {
            open: true,
            instance: self.state.instance + 1,
            revision: self.state.revision + 1,
            mode,
            static_title: self.document.as_ref().map(|d| d.title.clone()),
            url: (mode == PreviewMode::Http).then(|| url.to_string()),
            viewport,
            always_on_top,
            ..Default::default()
        };
        Ok((self.state.label().unwrap(), url))
    }

    fn allows_navigation(&self, label: &str, url: &Url) -> bool {
        if self.frozen.is_some() || self.state.label().as_deref() != Some(label) {
            return false;
        }
        match self.state.mode {
            PreviewMode::StaticHtml => self.document.as_ref().is_some_and(|doc| doc.url == *url),
            PreviewMode::Http => check_preview_url(url.as_str(), dev_mode()).is_ok(),
        }
    }

    fn capture_target(&self, instance: u64, revision: Option<u64>) -> Result<u64, &'static str> {
        if self.frozen.is_some() {
            return Err(FROZEN);
        }
        if !self.state.open
            || self.state.instance != instance
            || (self.state.mode == PreviewMode::StaticHtml && self.document.is_none())
            || revision.is_some_and(|r| self.state.revision != r)
        {
            return Err(STALE_CAPTURE);
        }
        Ok(self.state.revision)
    }

    fn edit(
        &mut self,
        label: &str,
        change: impl FnOnce(&mut PreviewWindowState),
    ) -> Option<PreviewWindowState> {
        if self.state.label().as_deref() != Some(label) {
            return None;
        }
        let previous = self.state.clone();
        change(&mut self.state);
        if self.state == previous {
            return None;
        }
        self.state.revision = previous.revision + 1;
        Some(self.state.clone())
    }

    fn closed(&mut self, label: &str) -> Option<PreviewWindowState> {
        let state = self.edit(label, |s| {
            *s = PreviewWindowState {
                instance: s.instance,
                ..Default::default()
            }
        })?;
        self.document = None;
        Some(state)
    }

    fn freeze(&mut self, why: Freeze) -> Result<(), &'static str> {
        if self.frozen.is_some() && why == Freeze::Update {
            return Err(FROZEN);
        }
        self.frozen = Some(why);
        self.document = None;
        Ok(())
    }

    fn update_failed(&mut self) {
        if self.frozen == Some(Freeze::Update) {
            self.frozen = None;
        }
    }
}

#[derive(Default)]
pub(crate) struct PreviewRegistry(Mutex<Registry>);

fn notify(app: &AppHandle, change: Option<PreviewWindowState>) {
    if let Some(state) = change {
        let _ = app.emit_to("main", "preview-state-changed", &state);
    }
}

impl PreviewRegistry {
    fn lock(&self) -> std::sync::MutexGuard<'_, Registry> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn state(&self) -> PreviewWindowState {
        self.lock().state.clone()
    }

    fn active(&self, app: &AppHandle) -> Result<Option<WebviewWindow>, String> {
        let registry = self.lock();
        if registry.frozen.is_some() {
            return Err(FROZEN.into());
        }
        let Some(label) = registry.state.label() else {
            return Ok(None);
        };
        drop(registry);
        let window = app.get_webview_window(&label);
        // 窗口可能已经从 Tauri 移除，但 Destroyed 还没送达。只释放对应的旧槽位。
        if window.is_none() {
            self.destroyed(app, &label);
        }
        Ok(window)
    }

    pub(crate) fn destroyed(&self, app: &AppHandle, label: &str) {
        let change = self.lock().closed(label);
        notify(app, change);
    }

    fn close(&self, app: &AppHandle) -> Reply {
        if let Some(label) = self.state().label() {
            // 即使窗口销毁失败，也不保留可访问的 HTML 和导航许可。
            self.lock().document = None;
            if let Some(window) = app.get_webview_window(&label) {
                // 不经网页 beforeunload；切机、关主窗和更新不能被预览页阻止。
                window.destroy().map_err(|_| "无法关闭预览窗")?;
            }
            self.destroyed(app, &label);
        }
        Ok(self.state())
    }

    pub(crate) fn freeze_and_close_all(&self, app: &AppHandle, why: Freeze) -> Reply {
        self.lock().freeze(why)?;
        let result = self.close(app);
        if result.is_err() && why == Freeze::Update {
            self.update_failed();
        }
        result
    }

    pub(crate) fn update_failed(&self) {
        self.lock().update_failed();
    }

    fn open(
        &self,
        app: &AppHandle,
        target: PreviewTarget,
        viewport: Option<PreviewViewportPreset>,
        always_on_top: Option<bool>,
    ) -> Reply {
        let current = self.state();
        if let Some(window) = self.active(app)? {
            if let (PreviewMode::Http, PreviewTarget::Http(url)) = (current.mode, &target) {
                if current.url.as_deref() != Some(url.as_str()) {
                    navigate(&window, url.clone())?;
                }
                if let Some(preset) = viewport.filter(|preset| *preset != current.viewport) {
                    resize(&window, preset)?;
                }
                if let Some(enabled) =
                    always_on_top.filter(|enabled| *enabled != current.always_on_top)
                {
                    pin(&window, enabled)?;
                }
                focus(&window)?;
                return Ok(self.state());
            }
            // 跨模式或换文档必须换实例：不继承动态页的历史、脚本环境和网站数据。
            self.close(app)?;
        }
        let viewport = viewport.unwrap_or(current.viewport);
        let pinned = always_on_top.unwrap_or(current.always_on_top);
        let (label, url) = self.lock().reserve(target, viewport, pinned)?;
        let (width, height) = viewport.size();
        let owner = app.clone();
        let instance_label = label.clone();
        let dynamic = self.state().mode == PreviewMode::Http;
        let result = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url))
            .title("Armil · 预览")
            .incognito(true)
            .disable_drag_drop_handler()
            .inner_size(width, height)
            .always_on_top(pinned)
            .on_navigation(move |url| {
                owner
                    .state::<PreviewRegistry>()
                    .lock()
                    .allows_navigation(&instance_label, url)
            })
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .on_download(|_, _| false)
            .on_page_load(move |window, payload| {
                if !dynamic {
                    return;
                }
                if let Ok(url) = check_preview_url(payload.url().as_str(), dev_mode()) {
                    sync_location(&window, url);
                }
            })
            .build();
        let Ok(window) = result else {
            self.destroyed(app, &label);
            return Err("无法创建独立预览窗".into());
        };
        #[cfg(target_os = "macos")]
        // SAFETY: 仅在预览实例的主线程回调内借用 WKWebView；不启用 Tauri 私有 DevTools。
        if dynamic {
            let _ = window
                .with_webview(|view| unsafe { armil_preview_inspectable(view.inner().cast()) });
        }
        let state = self.state();
        notify(app, Some(state.clone()));
        Ok(state)
    }
}

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn armil_preview_inspectable(view: *mut std::ffi::c_void);
    fn armil_preview_history(view: *mut std::ffi::c_void, forward: bool);
    fn armil_preview_can_go(view: *mut std::ffi::c_void, forward: bool) -> bool;
    fn armil_preview_capture(
        view: *mut std::ffi::c_void,
        context: *mut std::ffi::c_void,
        reply: unsafe extern "C" fn(
            *mut std::ffi::c_void,
            *const u8,
            usize,
            *const std::ffi::c_char,
        ),
    );
}

#[cfg(target_os = "macos")]
struct Capture {
    instance: u64,
    revision: u64,
    sender: tauri::async_runtime::Sender<Result<Vec<u8>, &'static str>>,
}

fn check_capture_size(size: usize) -> Result<(), &'static str> {
    match size {
        0 => Err("无法截取预览画面，请在页面加载后重试"),
        1..=MAX_IMAGE_BYTES => Ok(()),
        _ => Err("预览截图超过 5 MiB，请缩小预览窗后重试"),
    }
}

#[cfg(target_os = "macos")]
unsafe extern "C" fn captured(
    context: *mut std::ffi::c_void,
    bytes: *const u8,
    length: usize,
    mime: *const std::ffi::c_char,
) {
    // SAFETY: 每次 with_webview 只移交一个 Box，ObjC 成功/失败均只回调一次。
    let capture = unsafe { Box::from_raw(context.cast::<Capture>()) };
    let packet = check_capture_size(length).and_then(|()| {
        if bytes.is_null() || mime.is_null() {
            return Err("未能生成预览截图");
        }
        // SAFETY: MIME 为 ObjC 的 NUL 结尾常量，NSData 在回调期间持有 length 个字节。
        let format = match unsafe { std::ffi::CStr::from_ptr(mime) }.to_bytes() {
            b"image/png" => 1,
            b"image/jpeg" => 2,
            _ => return Err("预览截图格式无效"),
        };
        // 与 preview-bridge.ts 配对的二进制 IPC：两个小端 u64 + 格式字节 + 图片，避免 5 MiB 转 JSON 数组。
        let mut packet = Vec::with_capacity(17 + length);
        packet.extend_from_slice(&capture.instance.to_le_bytes());
        packet.extend_from_slice(&capture.revision.to_le_bytes());
        packet.push(format);
        packet.extend_from_slice(unsafe { std::slice::from_raw_parts(bytes, length) });
        Ok(packet)
    });
    let _ = capture.sender.try_send(packet);
}

#[tauri::command]
pub(crate) async fn preview_capture_screenshot(
    app: AppHandle,
    expected_instance: u64,
    expected_revision: Option<u64>,
) -> Result<tauri::ipc::Response, String> {
    let registry = app.state::<PreviewRegistry>();
    let revision = registry
        .lock()
        .capture_target(expected_instance, expected_revision)?;
    #[cfg(not(target_os = "macos"))]
    {
        let _ = revision;
        Err("当前系统不支持预览截图".into())
    }
    #[cfg(target_os = "macos")]
    {
        let window = app
            .get_webview_window(&format!("preview-{expected_instance}"))
            .ok_or(STALE_CAPTURE)?;
        let (sender, mut receiver) = tauri::async_runtime::channel(1);
        let owner = app.clone();
        window
            .with_webview(move |view| {
                if let Err(err) = owner
                    .state::<PreviewRegistry>()
                    .lock()
                    .capture_target(expected_instance, Some(revision))
                {
                    let _ = sender.try_send(Err(err));
                    return;
                }
                let context = Box::new(Capture {
                    instance: expected_instance,
                    revision,
                    sender,
                });
                // SAFETY: WKWebView 只借到本次主线程回调结束。后台只回传独立的图片字节。
                unsafe {
                    armil_preview_capture(
                        view.inner().cast(),
                        Box::into_raw(context).cast(),
                        captured,
                    )
                };
            })
            .map_err(|_| "无法调度预览截图")?;
        let packet = receiver.recv().await.ok_or("预览截图已取消")??;
        registry
            .lock()
            .capture_target(expected_instance, Some(revision))?;
        Ok(tauri::ipc::Response::new(packet))
    }
}

fn update(window: &WebviewWindow, change: impl FnOnce(&mut PreviewWindowState)) {
    let app = window.app_handle();
    let changed = app
        .state::<PreviewRegistry>()
        .lock()
        .edit(window.label(), change);
    notify(app, changed);
}

fn sync_location(window: &WebviewWindow, url: Url) {
    #[cfg(target_os = "macos")]
    {
        let target = window.clone();
        let _ = window.with_webview(move |view| {
            // SAFETY: with_webview 在主线程执行，原生指针仅在本回调内使用。
            let ptr = view.inner().cast();
            let (back, forward) = unsafe {
                (
                    armil_preview_can_go(ptr, false),
                    armil_preview_can_go(ptr, true),
                )
            };
            update(&target, |s| {
                s.url = Some(url.to_string());
                s.can_go_back = back;
                s.can_go_forward = forward;
            });
        });
    }
    #[cfg(not(target_os = "macos"))]
    update(window, |s| s.url = Some(url.to_string()));
}

fn navigate(window: &WebviewWindow, url: Url) -> Result<(), String> {
    window
        .navigate(url.clone())
        .map_err(|_| "无法导航到该地址")?;
    update(window, |s| s.url = Some(url.to_string()));
    Ok(())
}

fn resize(window: &WebviewWindow, preset: PreviewViewportPreset) -> Result<(), String> {
    let (width, height) = preset.size();
    window
        .set_size(LogicalSize::new(width, height))
        .map_err(|_| "无法设置预览尺寸")?;
    update(window, |s| s.viewport = preset);
    Ok(())
}

fn pin(window: &WebviewWindow, enabled: bool) -> Result<(), String> {
    window
        .set_always_on_top(enabled)
        .map_err(|_| "无法设置预览窗置顶")?;
    update(window, |s| s.always_on_top = enabled);
    Ok(())
}

fn focus(window: &WebviewWindow) -> Result<(), String> {
    window
        .unminimize()
        .and_then(|_| window.show())
        .and_then(|_| window.set_focus())
        .map_err(|_| "无法聚焦预览窗".into())
}

#[cfg(target_os = "macos")]
fn history(window: &WebviewWindow, forward: bool) -> Result<(), String> {
    if window.app_handle().state::<PreviewRegistry>().state().mode == PreviewMode::StaticHtml {
        return Err("静态沙箱预览不支持浏览记录".into());
    }
    window
        .with_webview(move |view| {
            // SAFETY: WebKit 原生历史记录，绝不在页面环境中执行 JS。
            unsafe { armil_preview_history(view.inner().cast(), forward) }
        })
        .map_err(|_| "无法切换浏览记录".into())
}

#[cfg(not(target_os = "macos"))]
fn history(_: &WebviewWindow, _: bool) -> Result<(), String> {
    Err("当前系统不支持预览历史记录".into())
}

/// 不能在异步 IPC 工作线程持锁等待主线程创建/销毁窗口；将整个操作（含分配标签）放在主线程。
pub(crate) async fn on_main(
    app: AppHandle,
    operation: impl FnOnce(&AppHandle, &PreviewRegistry) -> Reply + Send + 'static,
) -> Reply {
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = tx.try_send(operation(&handle, &handle.state::<PreviewRegistry>()));
    })
    .map_err(|_| "无法调度预览窗操作")?;
    rx.recv().await.ok_or("预览窗操作已中断")?
}

async fn control(
    app: AppHandle,
    operation: impl FnOnce(&WebviewWindow) -> Result<(), String> + Send + 'static,
) -> Reply {
    on_main(app, move |app, registry| {
        operation(&registry.active(app)?.ok_or(UNAVAILABLE)?)?;
        Ok(registry.state())
    })
    .await
}

#[tauri::command]
pub(crate) async fn preview_open(
    app: AppHandle,
    url: String,
    viewport: Option<PreviewViewportPreset>,
    always_on_top: Option<bool>,
) -> Reply {
    let url = check_preview_url(&url, dev_mode())?;
    on_main(app, move |app, registry| {
        registry.open(app, PreviewTarget::Http(url), viewport, always_on_top)
    })
    .await
}

#[tauri::command]
pub(crate) async fn preview_open_static_html(
    app: AppHandle,
    html: String,
    title: Option<String>,
    viewport: Option<PreviewViewportPreset>,
    always_on_top: Option<bool>,
) -> Reply {
    on_main(app, move |app, registry| {
        if registry.lock().frozen.is_some() {
            return Err(FROZEN.into());
        }
        let document = StaticDocument::start(html, title)?;
        registry.open(
            app,
            PreviewTarget::Static(document),
            viewport,
            always_on_top,
        )
    })
    .await
}

#[tauri::command]
pub(crate) async fn preview_navigate(app: AppHandle, url: String) -> Reply {
    let url = check_preview_url(&url, dev_mode())?;
    on_main(app, move |app, registry| {
        if registry.state().mode == PreviewMode::StaticHtml {
            return registry.open(app, PreviewTarget::Http(url), None, None);
        }
        navigate(&registry.active(app)?.ok_or(UNAVAILABLE)?, url)?;
        Ok(registry.state())
    })
    .await
}

#[tauri::command]
pub(crate) async fn preview_go_back(app: AppHandle) -> Reply {
    control(app, |w| history(w, false)).await
}

#[tauri::command]
pub(crate) async fn preview_go_forward(app: AppHandle) -> Reply {
    control(app, |w| history(w, true)).await
}

#[tauri::command]
pub(crate) async fn preview_reload(app: AppHandle) -> Reply {
    control(app, |w| w.reload().map_err(|_| "无法刷新预览".into())).await
}

#[tauri::command]
pub(crate) async fn preview_set_viewport(app: AppHandle, preset: PreviewViewportPreset) -> Reply {
    control(app, move |w| resize(w, preset)).await
}

#[tauri::command]
pub(crate) async fn preview_set_always_on_top(app: AppHandle, enabled: bool) -> Reply {
    control(app, move |w| pin(w, enabled)).await
}

#[tauri::command]
pub(crate) async fn preview_focus(app: AppHandle) -> Reply {
    control(app, focus).await
}

#[tauri::command]
pub(crate) async fn preview_close(app: AppHandle) -> Reply {
    on_main(app, |app, registry| registry.close(app)).await
}

#[tauri::command]
pub(crate) async fn preview_status(app: AppHandle) -> Reply {
    on_main(app, |app, registry| {
        // SPA 的 pushState / hash 变化不一定触发 page_load。主界面恢复焦点、地址栏失焦时读取真实 URL。
        if let Ok(Some(window)) = registry.active(app) {
            if registry.state().mode == PreviewMode::StaticHtml {
                return Ok(registry.state());
            }
            if let Some(url) = window
                .url()
                .ok()
                .and_then(|u| check_preview_url(u.as_str(), dev_mode()).ok())
            {
                sync_location(&window, url);
            }
        }
        Ok(registry.state())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_policy_is_identical_for_commands_and_page_requests() {
        for dev in [false, true] {
            for raw in [
                "http://localhost:5173/",
                "https://[::1]:3000/path?x=1#hero",
                "HTTPS://example.org/",
                "https://example.org/@user?ref=armil://session",
                "https://localhost.example.org:1420/",
            ] {
                assert!(check_preview_url(raw, dev).is_ok(), "{raw}");
            }
            for raw in [
                "tauri://localhost/",
                "ipc://localhost",
                "armil://session/abc",
                "agent-os://task/abc",
                "file:///tmp/index.html",
                "javascript:void(0)",
                "DATA:text/plain,test",
                "mailto:example",
                "about:blank",
                "blob:https://localhost/id",
                "ftp://localhost",
                "http://",
                "http:///localhost",
                "http:example.org",
                "http://:3000",
                "https://example.org:0/",
                "https://example.org:65536",
                "http://@localhost:3000",
                "http://user@example.org/",
                "https://user:@example.org/",
                "http://localhost\\@example.org",
                " http://localhost:3000",
                "http://localhost:3000/\u{1f}",
                "http://local\nhost:3000",
                "http://tauri.localhost",
                "https://ipc.localhost/",
                "http://localhost:1420/",
                "http://localhost.:1420/",
                "https://127.0.0.1:1420/app",
                "http://127.1:1420",
                "http://2130706433:1420",
                "http://[::1]:1420",
                "https://[::ffff:127.0.0.1]:1420/",
                "http://0.0.0.0:1420/",
                "http://[::]:1420/",
                "http://armil.localhost:1420/",
            ] {
                assert!(check_preview_url(raw, dev).is_err(), "{raw}");
            }
        }
        assert!(check_preview_url(&format!("https://x/{}", "a".repeat(4096)), false).is_err());
        assert!(check_preview_url(&format!("https://x/{}", "文".repeat(600)), true).is_err());
    }

    fn reserve(r: &mut Registry) -> Result<String, &'static str> {
        r.reserve(
            PreviewTarget::Http(Url::parse("http://localhost:5173/a?tab=1#b").unwrap()),
            PreviewViewportPreset::Mobile,
            true,
        )
        .map(|(label, _)| label)
    }

    fn reserve_html(r: &mut Registry) -> (String, Url) {
        let doc =
            StaticDocument::start("document".into(), Some("secret/草稿.html".into())).unwrap();
        r.reserve(
            PreviewTarget::Static(doc),
            PreviewViewportPreset::Tablet,
            true,
        )
        .unwrap()
    }

    #[test]
    fn static_navigation_is_exact_and_the_private_url_never_enters_ipc() {
        let mut r = Registry::default();
        let (label, url) = reserve_html(&mut r);
        let payload = serde_json::to_value(&r.state).unwrap();
        assert_eq!(payload["mode"], "static-html");
        assert_eq!(payload["staticTitle"], "草稿.html");
        assert!(payload.get("url").is_none());
        assert!(!r.state.can_go_back && !r.state.can_go_forward);
        assert!(r.allows_navigation(&label, &url));
        assert!(!r.allows_navigation("main", &url));
        for other in [
            url.join("?next").unwrap(),
            url.join("#jump").unwrap(),
            url.join("/").unwrap(),
            Url::parse("file:///index.html").unwrap(),
            Url::parse("tauri://localhost").unwrap(),
            Url::parse("http://localhost:5173").unwrap(),
            Url::parse("https://example.org/").unwrap(),
        ] {
            assert!(!r.allows_navigation(&label, &other));
        }
        let mut other_port = url.clone();
        other_port.set_port(Some(5173)).unwrap();
        assert!(!r.allows_navigation(&label, &other_port));
        assert!(r.closed("preview-999").is_none());
        assert!(r.allows_navigation(&label, &url));
        r.closed(&label).unwrap();
        assert!(r.document.is_none());
        assert!(std::net::TcpStream::connect(url.socket_addrs(|| None).unwrap()[0]).is_err());
        let next = reserve(&mut r).unwrap();
        assert!(!r.allows_navigation(&label, &url));
        assert!(r.allows_navigation(&next, &Url::parse("https://example.org").unwrap()));
        let payload = serde_json::to_value(&r.state).unwrap();
        assert_eq!(payload["mode"], "http");
        assert!(payload.get("staticTitle").is_none());
        assert!(!payload.to_string().contains(url.path()));
    }

    #[test]
    fn both_freezes_revoke_static_html_even_before_the_window_is_destroyed() {
        for reason in [Freeze::Update, Freeze::Exit] {
            let mut r = Registry::default();
            let (label, url) = reserve_html(&mut r);
            r.freeze(reason).unwrap();
            assert!(r.document.is_none());
            assert!(!r.allows_navigation(&label, &url));
            assert!(std::net::TcpStream::connect(url.socket_addrs(|| None).unwrap()[0]).is_err());
            r.closed(&label).unwrap();
        }
    }

    #[test]
    fn screenshot_requires_a_live_matching_instance_and_revision_at_both_ends() {
        let mut r = Registry::default();
        assert_eq!(r.capture_target(0, None), Err(STALE_CAPTURE));
        let label = reserve(&mut r).unwrap();
        let revision = r.capture_target(1, None).unwrap();
        assert_eq!(r.capture_target(1, Some(revision)), Ok(revision));
        assert_eq!(r.capture_target(2, None), Err(STALE_CAPTURE));
        r.edit(&label, |s| s.url = Some("http://localhost:4444".into()));
        assert_eq!(r.capture_target(1, Some(revision)), Err(STALE_CAPTURE));
        r.closed(&label).unwrap();
        assert_eq!(r.capture_target(1, None), Err(STALE_CAPTURE));
        reserve_html(&mut r);
        assert!(r.capture_target(2, None).is_ok());
        assert_eq!(r.capture_target(1, None), Err(STALE_CAPTURE));
        r.freeze(Freeze::Update).unwrap();
        assert_eq!(r.capture_target(2, None), Err(FROZEN));
        assert!(check_capture_size(0).is_err());
        assert!(check_capture_size(5 * 1024 * 1024).is_ok());
        assert!(check_capture_size(5 * 1024 * 1024 + 1).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn snapshot_callback_copies_only_bounded_images_with_their_actual_identity_and_mime() {
        for (mime, code) in [(c"image/png", 1), (c"image/jpeg", 2), (c"image/svg+xml", 0)] {
            let (sender, mut receiver) = tauri::async_runtime::channel(1);
            let context = Box::new(Capture {
                instance: 42,
                revision: 97,
                sender,
            });
            let bytes = [9, 8, 7];
            unsafe {
                captured(
                    Box::into_raw(context).cast(),
                    bytes.as_ptr(),
                    bytes.len(),
                    mime.as_ptr(),
                );
            }
            let result = receiver.try_recv().unwrap();
            if code == 0 {
                assert!(result.is_err());
            } else {
                let packet = result.unwrap();
                assert_eq!(&packet[..8], &42u64.to_le_bytes());
                assert_eq!(&packet[8..16], &97u64.to_le_bytes());
                assert_eq!(&packet[16..], &[code, 9, 8, 7]);
            }
        }
    }

    #[test]
    fn single_window_allocates_own_labels_and_rejects_late_destruction_and_load() {
        let mut r = Registry::default();
        assert_eq!(r.state.label(), None);
        let label = reserve(&mut r).unwrap();
        assert_eq!(label, "preview-1");
        assert!(reserve(&mut r).is_err());
        assert!(r.closed("main").is_none());
        let change = r.edit(&label, |s| s.can_go_back = true).unwrap();
        assert_eq!(change.revision, 2);
        assert!(r.edit(&label, |s| s.can_go_back = true).is_none());
        let state = r.closed(&label).unwrap();
        assert!(!state.open && state.url.is_none() && !state.can_go_back && !state.always_on_top);
        assert!(r.closed(&label).is_none());
        let next = reserve(&mut r).unwrap();
        assert_eq!(next, "preview-2");
        assert!(r.edit(&label, |s| s.url = None).is_none());
        assert!(r.closed(&label).is_none());
        assert_eq!(r.state.label(), Some(next));
        assert_eq!(r.state.revision, 4);
    }

    #[test]
    fn freeze_precedes_cleanup_and_only_a_failed_update_thaws_it() {
        let mut r = Registry::default();
        let first = reserve(&mut r).unwrap();
        r.freeze(Freeze::Update).unwrap();
        assert_eq!(reserve(&mut r), Err(FROZEN));
        assert!(r.closed(&first).is_some());
        assert_eq!(reserve(&mut r), Err(FROZEN));
        assert!(r.freeze(Freeze::Update).is_err());
        r.update_failed();
        let second = reserve(&mut r).unwrap();
        r.freeze(Freeze::Update).unwrap();
        r.freeze(Freeze::Exit).unwrap();
        r.closed(&second).unwrap();
        r.update_failed();
        assert_eq!(reserve(&mut r), Err(FROZEN));
        assert!(r.freeze(Freeze::Exit).is_ok());
    }

    #[test]
    fn preset_names_and_logical_inner_sizes_are_closed_and_stable() {
        for (name, size) in [
            ("responsive", (1024., 720.)),
            ("desktop", (1280., 800.)),
            ("tablet", (768., 1024.)),
            ("mobile", (390., 844.)),
        ] {
            let preset: PreviewViewportPreset = serde_json::from_value(name.into()).unwrap();
            assert_eq!(preset.size(), size);
            assert_eq!(serde_json::to_value(preset).unwrap(), name);
        }
        assert!(serde_json::from_str::<PreviewViewportPreset>("\"fullscreen\"").is_err());
    }
}
