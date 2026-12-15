//! Whether a click on a `target="_blank"` link reaches the window's
//! `on_new_window`, which hands it to the system browser. The opener plugin's
//! own click script would cancel the click and call a command no page here may
//! use, so the link would do nothing.
//!
//! A real window on the shell's status page clicks such a link and reports, by
//! a navigation the handler stops, whether anything cancelled the click. A
//! scripted click is no user gesture, so the web view may block the new window
//! itself; the cancelled click is what the plugin's script shows up as.
//!
//! No test harness: macOS and Windows want the event loop on the main thread.
//! On Linux it needs a display (`xvfb-run cargo test`), and is skipped without.

use std::sync::mpsc;
use std::time::Duration;

use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{WebviewUrl, WebviewWindowBuilder};

const CLICK: &str = r#"
function checkLinks() {
  for (const href of ["https://www.twitch.tv/example", "https://kick.com/example"]) {
    const link = document.createElement("a");
    link.href = href;
    link.target = "_blank";
    link.rel = "noreferrer";
    document.body.append(link);
    if (!link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))) {
      location.href = `https://result.invalid/cancelled/${link.hostname}`;
      return;
    }
  }
  location.href = "https://result.invalid/kept";
}
checkLinks();
"#;
const TIMEOUT: Duration = Duration::from_secs(90);

fn main() {
    if cfg!(target_os = "linux")
        && std::env::var_os("DISPLAY").is_none()
        && std::env::var_os("WAYLAND_DISPLAY").is_none()
    {
        println!("blank_links: skipped, no display");
        return;
    }
    let app = tauri::Builder::default()
        .plugin(lurkloot_desktop::opener_plugin())
        .build(tauri::generate_context!())
        .expect("the test app builds");
    let (sender, receiver) = mpsc::channel();
    let _window =
        WebviewWindowBuilder::new(&app, "links", WebviewUrl::App("index.html#starting".into()))
            .visible(false)
            .on_page_load(|window, payload| {
                if payload.event() == PageLoadEvent::Finished {
                    let _ = window.eval(CLICK);
                }
            })
            .on_navigation(move |url| {
                if url.host_str() == Some("result.invalid") {
                    let _ = sender.send(url.path().to_owned());
                    return false;
                }
                true
            })
            .on_new_window(|_url, _features| NewWindowResponse::Deny)
            .build()
            .expect("the window opens");
    std::thread::spawn(move || {
        let outcome = receiver.recv_timeout(TIMEOUT);
        let passed = outcome.as_deref() == Ok("/kept");
        println!(
            "blank_links: {} ({outcome:?})",
            if passed { "ok" } else { "FAILED" }
        );
        std::process::exit(i32::from(!passed));
    });
    app.run(|_app, _event| {});
}
