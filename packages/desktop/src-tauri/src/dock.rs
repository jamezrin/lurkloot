//! The macOS Dock icon (#1284): shown while one of the app's windows is open,
//! gone while it farms from the menu bar alone. Other systems have no such
//! switch, and a hidden window already leaves their taskbar.

use std::sync::Mutex;

use tauri::AppHandle;

/// The windows the app has open. A minimised window is open; one hidden to
/// the tray is not. The shell records this itself rather than asking each
/// window whether it is visible, which macOS denies for a minimised one.
#[derive(Default)]
pub struct OpenWindows(Mutex<Vec<&'static str>>);

impl OpenWindows {
    pub fn set(&self, label: &'static str, open: bool) {
        let mut labels = self.0.lock().unwrap();
        labels.retain(|known| *known != label);
        if open {
            labels.push(label);
        }
    }

    pub fn any(&self) -> bool {
        !self.0.lock().unwrap().is_empty()
    }
}

/// Makes the Dock icon match `any_open`, which is read on the main thread when
/// the change is made, so calls from several threads end on the latest state.
/// Call it before showing a window, so the app can come to the front, and
/// after hiding one.
///
/// This sets the activation policy rather than Tauri's `set_dock_visibility`,
/// which ignores a hide within a second of a show and turns off Cmd+H.
#[cfg(target_os = "macos")]
pub fn sync(app: &AppHandle, any_open: impl Fn(&AppHandle) -> bool + Send + 'static) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let policy = if any_open(&handle) {
            tauri::ActivationPolicy::Regular
        } else {
            tauri::ActivationPolicy::Accessory
        };
        let _ = handle.set_activation_policy(policy);
    });
}

#[cfg(not(target_os = "macos"))]
pub fn sync(_app: &AppHandle, _any_open: impl Fn(&AppHandle) -> bool + Send + 'static) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stays_open_until_the_last_window_goes() {
        let windows = OpenWindows::default();
        assert!(!windows.any());
        windows.set("main", true);
        windows.set("main", true);
        windows.set("sign-in", true);
        windows.set("main", false);
        assert!(windows.any());
        windows.set("sign-in", false);
        assert!(!windows.any());
        windows.set("sign-in", false);
        assert!(!windows.any());
    }
}
