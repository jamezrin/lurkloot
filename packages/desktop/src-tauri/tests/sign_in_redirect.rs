//! Whether this OS's web view shows the sign-in window's navigation handler
//! the fragment of the redirect URI (#1026). Twitch's token comes back in it,
//! so a web view that hid it would leave the desktop app on the paste steps.
//!
//! It opens a real private window, built as the shell's sign-in window is, on a
//! local page that sends it to `https://www.twitch.tv/#access_token=…` with a
//! fake token. The handler stops that navigation, so Twitch is never contacted.
//!
//! No test harness: macOS and Windows want the event loop on the main thread.
//! On Linux it needs a display (`xvfb-run cargo test`), and is skipped without.

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::mpsc;
use std::time::Duration;

use lurkloot_desktop::twitch_sign_in::{read_navigation, Redirect};
use tauri::{RunEvent, WebviewUrl, WebviewWindowBuilder};

const STATE: &str = "this-sign-in";
const REDIRECT: &str =
    "https://www.twitch.tv/#access_token=fake-token&scope=&state=this-sign-in&token_type=bearer";
/// The ways a page can send the window on: an HTTP redirect, a script, and a
/// submitted form answered with a redirect.
const CASES: [&str; 3] = ["redirect", "script", "form"];
const TIMEOUT: Duration = Duration::from_secs(90);

fn response(path: &str) -> String {
    let page = |body: &str| {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    };
    match path {
        "/redirect" | "/submitted" => format!(
            "HTTP/1.1 302 Found\r\nLocation: {REDIRECT}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        ),
        "/script" => page(&format!("<script>location.href = {REDIRECT:?};</script>")),
        "/form" => page(
            "<form method=post action=/submitted></form><script>document.forms[0].submit();</script>",
        ),
        _ => "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_owned(),
    }
}

/// Serves the pages above on a free port, and returns it.
fn start_server() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a free port");
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            // One thread each: a web view may open a connection it never uses.
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stream);
                let mut request = String::new();
                if reader.read_line(&mut request).is_err() {
                    return;
                }
                let mut header = String::new();
                while reader.read_line(&mut header).is_ok_and(|read| read > 2) {
                    header.clear();
                }
                let path = request.split_whitespace().nth(1).unwrap_or("/");
                let _ = reader.get_mut().write_all(response(path).as_bytes());
            });
        }
    });
    port
}

fn main() {
    if cfg!(target_os = "linux")
        && std::env::var_os("DISPLAY").is_none()
        && std::env::var_os("WAYLAND_DISPLAY").is_none()
    {
        println!("sign_in_redirect: skipped, no display");
        return;
    }
    let port = start_server();
    let app = tauri::Builder::default()
        .build(tauri::generate_context!())
        .expect("the test app builds");
    let handle = app.handle().clone();
    std::thread::spawn(move || {
        let mut failed = false;
        for case in CASES {
            let (sender, receiver) = mpsc::channel();
            let link = format!("http://127.0.0.1:{port}/{case}").parse().unwrap();
            let window = WebviewWindowBuilder::new(&handle, case, WebviewUrl::External(link))
                .visible(false)
                .incognito(true)
                .on_navigation(move |url| match read_navigation(url, STATE) {
                    Redirect::Elsewhere => {
                        url.host_str() == Some("127.0.0.1") || url.as_str() == "about:blank"
                    }
                    outcome => {
                        let _ = sender.send(outcome);
                        false
                    }
                })
                .build()
                .expect("the sign-in window opens");
            let outcome = receiver.recv_timeout(TIMEOUT);
            let passed = matches!(&outcome, Ok(Redirect::Answer(address)) if address == REDIRECT);
            println!(
                "sign_in_redirect: {case} {} ({outcome:?})",
                if passed { "ok" } else { "FAILED" }
            );
            failed |= !passed;
            let _ = window.destroy();
        }
        std::process::exit(i32::from(failed));
    });
    app.run(|_app, event| {
        // Closing one case's window must not end the app before the next.
        if let RunEvent::ExitRequested { api, .. } = event {
            api.prevent_exit();
        }
    });
}
