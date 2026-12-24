//! Native macOS `UNUserNotificationCenter` bridge for cockpit waiting alerts.
use serde::{Deserialize, Serialize};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex, OnceLock,
};
use tauri::{AppHandle, Emitter, Manager};

const CLICKED_EVENT: &str = "cockpit-notification-clicked";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeNotificationPayload {
    pub title: String,
    pub body: String,
    pub group: String,
    pub extra: NativeNotificationExtra,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeNotificationExtra {
    pub work_item_id: String,
    pub key: String,
    #[serde(default)]
    pub host_id: Option<String>,
    #[serde(default)]
    pub delegation_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationClickTarget {
    pub work_item_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegation_id: Option<String>,
}

static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();
static PENDING_TASK: Mutex<Option<NotificationClickTarget>> = Mutex::new(None);
static LISTENER_READY: AtomicBool = AtomicBool::new(false);

pub fn is_valid_work_item_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

pub fn is_valid_scoped_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn handle_notification_click(raw_id: &str, raw_host_id: Option<&str>, raw_delegation_id: Option<&str>) {
    if !is_valid_work_item_id(raw_id) {
        return;
    }
    let host_id = match raw_host_id {
        Some(value) if !value.is_empty() => {
            if !is_valid_scoped_id(value) {
                return;
            }
            Some(value.to_string())
        }
        _ => None,
    };
    let delegation_id = raw_delegation_id
        .filter(|value| is_valid_scoped_id(value))
        .map(|value| value.to_string());
    let target = NotificationClickTarget {
        work_item_id: raw_id.to_string(),
        host_id,
        delegation_id,
    };
    if let Some(app) = APP_HANDLE.get() {
        let focus_app = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(window) = focus_app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        });
        if LISTENER_READY.load(Ordering::Acquire) {
            let _ = app.emit_to("main", CLICKED_EVENT, &target);
            return;
        }
    }
    if let Ok(mut pending) = PENDING_TASK.lock() {
        *pending = Some(target);
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::{CStr, CString};
    use std::os::raw::{c_char, c_void};
    use std::sync::mpsc;

    type StatusCallback = extern "C" fn(*mut c_void, i32, *const c_char);
    type ClickCallback = extern "C" fn(*const c_char, *const c_char, *const c_char);

    unsafe extern "C" {
        fn agent_os_un_init(click_callback: ClickCallback);
        fn agent_os_un_permission_state(ctx: *mut c_void, callback: StatusCallback);
        fn agent_os_un_request_permission(ctx: *mut c_void, callback: StatusCallback);
        fn agent_os_un_send(
            identifier: *const c_char,
            title: *const c_char,
            body: *const c_char,
            group: *const c_char,
            work_item_id: *const c_char,
            host_id: *const c_char,
            delegation_id: *const c_char,
            ctx: *mut c_void,
            callback: StatusCallback,
        );
    }

    extern "C" fn on_click(
        work_item_id: *const c_char,
        host_id: *const c_char,
        delegation_id: *const c_char,
    ) {
        if work_item_id.is_null() {
            return;
        }
        let raw = unsafe { CStr::from_ptr(work_item_id) };
        let host = if host_id.is_null() {
            None
        } else {
            unsafe { CStr::from_ptr(host_id) }.to_str().ok()
        };
        let delegation = if delegation_id.is_null() {
            None
        } else {
            unsafe { CStr::from_ptr(delegation_id) }.to_str().ok()
        };
        if let Ok(id) = raw.to_str() {
            super::handle_notification_click(id, host, delegation);
        }
    }

    extern "C" fn on_status(ctx: *mut c_void, status: i32, error_utf8: *const c_char) {
        let tx = unsafe { Box::from_raw(ctx as *mut mpsc::SyncSender<(i32, Option<String>)>) };
        let error = if error_utf8.is_null() {
            None
        } else {
            Some(unsafe { CStr::from_ptr(error_utf8) }.to_string_lossy().into_owned())
        };
        let _ = tx.send((status, error));
    }

    pub fn init() {
        unsafe { agent_os_un_init(on_click) };
    }

    async fn await_status(start: impl FnOnce(*mut c_void, StatusCallback)) -> Result<(i32, Option<String>), String> {
        let (tx, rx) = mpsc::sync_channel::<(i32, Option<String>)>(1);
        let ctx = Box::into_raw(Box::new(tx)) as *mut c_void;
        start(ctx, on_status);
        tauri::async_runtime::spawn_blocking(move || {
            rx.recv().map_err(|_| "系统通知请求已中断".to_string())
        })
        .await
        .map_err(|_| "系统通知任务已中断".to_string())?
    }

    fn code_to_state(status: i32, err: Option<String>) -> Result<String, String> {
        match status {
            1 => Ok("granted".into()),
            2 => Ok("denied".into()),
            0 => Ok("prompt".into()),
            -2 => Ok("unavailable".into()),
            _ => Err(err.unwrap_or_else(|| "检查系统通知权限失败".into())),
        }
    }

    pub async fn permission_state() -> Result<String, String> {
        let (status, err) = await_status(|ctx, cb| unsafe { agent_os_un_permission_state(ctx, cb) }).await?;
        code_to_state(status, err)
    }

    pub async fn request_permission() -> Result<String, String> {
        let (status, err) = await_status(|ctx, cb| unsafe { agent_os_un_request_permission(ctx, cb) }).await?;
        code_to_state(status, err)
    }

    pub async fn send(payload: super::NativeNotificationPayload) -> Result<String, String> {
        if !super::is_valid_work_item_id(&payload.extra.work_item_id) {
            return Err("无效的工作项标识".into());
        }
        let identifier = CString::new(payload.extra.key.replace('\0', ""))
            .map_err(|_| "通知标识无效".to_string())?;
        let title = CString::new(payload.title.replace('\0', ""))
            .map_err(|_| "通知标题无效".to_string())?;
        let body = CString::new(payload.body.replace('\0', ""))
            .map_err(|_| "通知内容无效".to_string())?;
        let group = CString::new(payload.group.replace('\0', ""))
            .map_err(|_| "通知分组无效".to_string())?;
        let work_item_id = CString::new(payload.extra.work_item_id.as_str())
            .map_err(|_| "工作项标识无效".to_string())?;
        let host_id_c = match payload.extra.host_id.as_deref() {
            Some(value) if !value.is_empty() => {
                if !super::is_valid_scoped_id(value) {
                    return Err("无效的主机标识".into());
                }
                Some(CString::new(value).map_err(|_| "主机标识无效".to_string())?)
            }
            _ => None,
        };
        let delegation_id_c = match payload.extra.delegation_id.as_deref() {
            Some(value) if super::is_valid_scoped_id(value) => Some(
                CString::new(value).map_err(|_| "子任务标识无效".to_string())?,
            ),
            _ => None,
        };
        let (status, err) = await_status(|ctx, cb| unsafe {
            agent_os_un_send(
                identifier.as_ptr(),
                title.as_ptr(),
                body.as_ptr(),
                group.as_ptr(),
                work_item_id.as_ptr(),
                host_id_c.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
                delegation_id_c.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
                ctx,
                cb,
            )
        })
        .await?;
        match status {
            1 => Ok("sent".into()),
            -2 => Ok("unavailable".into()),
            _ => Err(err.unwrap_or_else(|| "发送系统通知失败".into())),
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod macos {
    pub fn init() {}
    pub async fn permission_state() -> Result<String, String> { Ok("unavailable".into()) }
    pub async fn request_permission() -> Result<String, String> { Ok("unavailable".into()) }
    pub async fn send(_payload: super::NativeNotificationPayload) -> Result<String, String> { Ok("unavailable".into()) }
}

pub fn init(app: &AppHandle) {
    let _ = APP_HANDLE.set(app.clone());
    macos::init();
}

#[tauri::command]
pub async fn notification_permission_state() -> Result<String, String> {
    macos::permission_state().await
}

#[tauri::command]
pub async fn request_notification_permission() -> Result<String, String> {
    macos::request_permission().await
}

#[tauri::command]
pub async fn send_native_notification(payload: NativeNotificationPayload) -> Result<String, String> {
    macos::send(payload).await
}

#[tauri::command]
pub fn take_pending_notification_task() -> Option<NotificationClickTarget> {
    LISTENER_READY.store(true, Ordering::Release);
    PENDING_TASK.lock().ok().and_then(|mut slot| slot.take())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_work_item_ids_for_notification_clicks() {
        assert!(is_valid_work_item_id("b58ed9af-6dc0-496f-aea9-0071ac4b1eab"));
        assert!(!is_valid_work_item_id(""));
        assert!(!is_valid_work_item_id("<script>"));
        assert!(!is_valid_work_item_id(&"a".repeat(65)));
    }

    #[test]
    fn unbundled_test_process_reports_unavailable_without_crashing() {
        tauri::async_runtime::block_on(async {
            assert_eq!(notification_permission_state().await.unwrap(), "unavailable");
            assert_eq!(request_notification_permission().await.unwrap(), "unavailable");
            let payload = NativeNotificationPayload {
                title: "title".into(),
                body: "body".into(),
                group: "agent-os-cockpit".into(),
                extra: NativeNotificationExtra {
                    work_item_id: "task-1".into(),
                    key: "key-1".into(),
                    host_id: Some("host_mac_01".into()),
                    delegation_id: Some("d_123".into()),
                },
            };
            assert_eq!(send_native_notification(payload).await.unwrap(), "unavailable");
        });
    }

    #[test]
    fn pending_notification_task_is_delivered_once_and_cleared() {
        LISTENER_READY.store(false, Ordering::Release);
        handle_notification_click("<invalid>", None, None);
        assert_eq!(take_pending_notification_task(), None);

        LISTENER_READY.store(false, Ordering::Release);
        handle_notification_click("task-abc-123", Some("../evil"), None);
        assert_eq!(take_pending_notification_task(), None);

        LISTENER_READY.store(false, Ordering::Release);
        handle_notification_click("task-abc-123", Some("host_company"), Some("d_99"));
        assert_eq!(
            take_pending_notification_task(),
            Some(NotificationClickTarget {
                work_item_id: "task-abc-123".into(),
                host_id: Some("host_company".into()),
                delegation_id: Some("d_99".into()),
            })
        );
        assert_eq!(take_pending_notification_task(), None);
    }
}
