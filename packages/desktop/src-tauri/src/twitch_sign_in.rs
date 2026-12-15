//! Twitch sign-in without pasting the redirect (#1026). The app UI's "Sign in
//! to Twitch" link is caught by the shell, which opens Twitch's sign-in page in
//! a private window of its own. When that window is sent to the redirect URI
//! with the token in its fragment, the shell stops the navigation, closes the
//! window and posts the address to serve's browser-login route, the same one
//! the paste flow uses. Nothing here knows about Tauri.
//!
//! The token never reaches the main window, the logs or the disk outside the
//! CLI's auth store: only the redirect address goes to serve, and the page is
//! told the outcome (signed in as whom, cancelled, or why it failed).

use url::{Host, Url};

/// The property the main window's initialization script defines, which tells
/// the app UI it runs inside the desktop app (`DESKTOP_HOST_PROPERTY` in
/// packages/app-ui/src/desktopHost.ts).
pub const DESKTOP_HOST_PROPERTY: &str = "lurklootDesktop";

/// The event the shell dispatches on the main window with the outcome
/// (`TWITCH_SIGN_IN_EVENT` in packages/app-ui/src/desktopHost.ts).
pub const TWITCH_SIGN_IN_EVENT: &str = "lurkloot:twitch-sign-in";

/// The route that gives the sign-in link and takes the address back
/// (packages/cli/src/runtime/controlPlaneAuth.ts).
pub const BROWSER_LOGIN_PATH: &str = "/v1/accounts/sign-in/twitch/browser-login";

/// The fragment the app UI adds to the sign-in link to ask for the sign-in
/// window (`SIGN_IN_WINDOW_FRAGMENT` in packages/app-ui/src/desktopHost.ts).
/// The unmarked link, from the paste steps, goes to the system browser.
pub const SIGN_IN_WINDOW_FRAGMENT: &str = "lurkloot-sign-in-window";

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Target {
    #[default]
    Add,
    Copy(String),
    Existing(String),
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SignInRequest {
    pub id: String,
    pub target: Target,
}

fn twitch_id(value: &str) -> bool {
    value == "twitch"
        || value.strip_prefix("twitch-").is_some_and(|n| {
            !n.is_empty() && !n.starts_with('0') && n.bytes().all(|b| b.is_ascii_digit())
        })
}

impl SignInRequest {
    pub fn parse(url: &Url) -> Option<Self> {
        let mut fields = url.fragment()?.split('&');
        if !is_authorize_url(url) || fields.next()? != SIGN_IN_WINDOW_FRAGMENT {
            return None;
        }
        let mut request = Self::default();
        for field in fields {
            let (key, value) = field.split_once('=')?;
            match key {
                "request"
                    if request.id.is_empty()
                        && value.len() == 32
                        && value.bytes().all(|b| b.is_ascii_hexdigit()) =>
                {
                    request.id = value.into()
                }
                "account" | "copy-from" if request.target == Target::Add && twitch_id(value) => {
                    request.target = if key == "account" {
                        Target::Existing(value.into())
                    } else {
                        Target::Copy(value.into())
                    };
                }
                _ => return None,
            }
        }
        Some(request)
    }
}

/// Whether a link is Twitch's sign-in page.
pub fn is_authorize_url(url: &Url) -> bool {
    url.scheme() == "https"
        && url.host() == Some(Host::Domain("id.twitch.tv"))
        && url.port().is_none()
        && url.path() == "/oauth2/authorize"
}

/// The sign-in link with this sign-in's own `state`, replacing any it had.
/// Twitch returns `state` in the redirect, and only a redirect that carries
/// it back is taken: anything else that sends the window to the redirect URI
/// (a frame, a page Twitch's sign-in links to) cannot sign the app in to an
/// account of its choosing.
pub fn with_state(link: &Url, state: &str) -> Url {
    let mut link = link.clone();
    let kept: Vec<(String, String)> = link
        .query_pairs()
        .filter(|(key, _)| key != "state")
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    link.query_pairs_mut()
        .clear()
        .extend_pairs(kept)
        .append_pair("state", state);
    link
}

/// What a navigation of the sign-in window means.
#[derive(Debug, PartialEq, Eq)]
pub enum Redirect {
    /// Not the redirect URI: let the window go there.
    Elsewhere,
    /// The redirect URI with Twitch's answer (a token or a refusal) for this
    /// sign-in: this whole address is what serve's route reads, and the only
    /// thing posted.
    Answer(String),
    /// The redirect URI with an answer that does not carry this sign-in's
    /// `state`: never posted.
    Unverified,
    /// The redirect URI, but this web view did not show the fragment, so the
    /// answer cannot be read here and the paste flow has to be used.
    Unreadable,
}

/// Reads a navigation of the sign-in window. The redirect URI is exactly
/// `https://www.twitch.tv/` (TWITCH_BROWSER_LOGIN_REDIRECT_URI in
/// packages/cli/src/auth/twitchBrowserLogin.ts); every navigation there is
/// stopped, so twitch.tv never loads with the token in its address. `state`
/// is this sign-in's own (with_state).
pub fn read_navigation(url: &Url, state: &str) -> Redirect {
    let is_redirect_uri = url.scheme() == "https"
        && url.host() == Some(Host::Domain("www.twitch.tv"))
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/";
    if !is_redirect_uri {
        return Redirect::Elsewhere;
    }
    let get = |part: Option<&str>, key: &str| {
        part.and_then(|part| {
            url::form_urlencoded::parse(part.as_bytes())
                .find(|(k, _)| k == key)
                .map(|(_, value)| value.into_owned())
        })
    };
    // A token comes in the fragment; Twitch can report a refusal in either part.
    let answer = if get(url.fragment(), "access_token").is_some()
        || get(url.fragment(), "error").is_some()
    {
        url.fragment()
    } else if get(url.query(), "error").is_some() {
        url.query()
    } else {
        return Redirect::Unreadable;
    };
    if !state.is_empty() && get(answer, "state").as_deref() == Some(state) {
        Redirect::Answer(url.as_str().to_owned())
    } else {
        Redirect::Unverified
    }
}

/// Whether the sign-in window may load a page: Twitch's sign-in runs over
/// https across several hosts (id.twitch.tv, www.twitch.tv/login, its CDN's
/// frames), and frames start at about:blank. Nothing else.
pub fn sign_in_window_may_load(url: &Url) -> bool {
    url.scheme() == "https" || url.as_str() == "about:blank"
}

/// The outcome the app UI is told. It never carries the token or the address.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum SignInResult {
    #[serde(rename_all = "camelCase")]
    SignedIn {
        account_id: String,
        outcome: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        login: Option<String>,
        environment_override: bool,
    },
    Cancelled,
    /// `error` is serve's `{ code, message }` with the HTTP status when serve
    /// answered; the shell's own failures use the codes below.
    Failed {
        error: SignInError,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct SignInError {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login: Option<String>,
}

impl SignInResult {
    pub fn failed(status: Option<u16>, code: &str, message: impl Into<String>) -> Self {
        SignInResult::Failed {
            error: SignInError {
                status,
                code: code.to_owned(),
                message: message.into(),
                login: None,
            },
        }
    }

    /// An answer for another sign-in, or with no `state`: never posted. The UI
    /// falls back to pasting.
    pub fn unverified() -> Self {
        SignInResult::failed(
            None,
            "redirect_unverified",
            "The sign-in window got an answer that was not for this sign-in; paste the address instead",
        )
    }

    /// The web view did not show Twitch's answer: the UI falls back to pasting.
    pub fn unreadable() -> Self {
        SignInResult::failed(
            None,
            "redirect_unreadable",
            "The sign-in window could not read Twitch's answer; paste the address instead",
        )
    }
}

/// The script that tells the main window the outcome.
pub fn result_script(result: &SignInResult, request_id: &str) -> String {
    let event = serde_json::to_string(TWITCH_SIGN_IN_EVENT).expect("a string serializes");
    #[derive(serde::Serialize)]
    struct Detail<'a> {
        #[serde(rename = "requestId")]
        request_id: &'a str,
        #[serde(flatten)]
        result: &'a SignInResult,
    }
    let detail =
        serde_json::to_string(&Detail { request_id, result }).expect("a result serializes");
    format!("window.dispatchEvent(new CustomEvent({event}, {{ detail: {detail} }}));")
}

/// Reads the account ID, outcome, optional login and environment override
/// on success, `{ error: { code, message } }` otherwise.
pub fn read_completion(status: u16, body: &str) -> SignInResult {
    let value: serde_json::Value = serde_json::from_str(body).unwrap_or(serde_json::Value::Null);
    if (200..300).contains(&status) {
        let (Some(account_id), Some(outcome)) = (
            value["accountId"].as_str().filter(|id| twitch_id(id)),
            value["outcome"]
                .as_str()
                .filter(|s| matches!(*s, "added" | "refreshed")),
        ) else {
            return SignInResult::failed(Some(status), "internal_error", "Invalid sign-in result");
        };
        return SignInResult::SignedIn {
            account_id: account_id.into(),
            outcome: outcome.into(),
            login: value
                .get("login")
                .and_then(|v| v.as_str())
                .map(str::to_owned),
            environment_override: value
                .get("environmentOverride")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
        };
    }
    let error = value.get("error");
    let text = |key: &str| error.and_then(|e| e.get(key)).and_then(|v| v.as_str());
    let mut result = SignInResult::failed(
        Some(status),
        text("code").unwrap_or("internal_error"),
        text("message").unwrap_or("lurkloot serve refused the sign-in"),
    );
    if let SignInResult::Failed { error } = &mut result {
        if error.code == "other_user" {
            error.login = text("login").map(str::to_owned);
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wants_sign_in_window(url: &Url) -> bool {
        SignInRequest::parse(url).is_some()
    }

    fn url(value: &str) -> Url {
        Url::parse(value).unwrap()
    }

    #[test]
    fn rejects_ambiguous_or_invalid_sign_in_targets() {
        for suffix in [
            "account=kick",
            "account=twitch-0",
            "copy-from=twitch-01",
            "account=twitch-",
            "account=twitch-1/abc",
            "account=twitch&copy-from=twitch",
            "account=twitch&account=twitch",
            "other=twitch",
            "request=bad",
        ] {
            assert!(SignInRequest::parse(&url(&format!(
                "https://id.twitch.tv/oauth2/authorize#lurkloot-sign-in-window&{suffix}"
            )))
            .is_none());
        }
    }

    #[test]
    fn recognises_twitchs_sign_in_link() {
        assert!(is_authorize_url(&url(
            "https://id.twitch.tv/oauth2/authorize?client_id=x&response_type=token&redirect_uri=https%3A%2F%2Fwww.twitch.tv%2F"
        )));
        for other in [
            "http://id.twitch.tv/oauth2/authorize",
            "https://id.twitch.tv.evil.example/oauth2/authorize",
            "https://id.twitch.tv:8443/oauth2/authorize",
            "https://id.twitch.tv/oauth2/token",
            "https://www.twitch.tv/",
        ] {
            assert!(!is_authorize_url(&url(other)), "{other}");
        }
    }

    #[test]
    fn opens_the_window_only_for_the_marked_link() {
        let link = "https://id.twitch.tv/oauth2/authorize?client_id=x";
        assert!(wants_sign_in_window(&url(&format!(
            "{link}#lurkloot-sign-in-window"
        ))));
        // The paste steps' unmarked link goes to the system browser.
        assert!(!wants_sign_in_window(&url(link)));
        assert!(!wants_sign_in_window(&url(&format!("{link}#other"))));
        assert!(!wants_sign_in_window(&url(
            "https://evil.example/oauth2/authorize#lurkloot-sign-in-window"
        )));
    }

    const STATE: &str = "s7a8e9";

    #[test]
    fn adds_this_sign_ins_state_to_the_link() {
        let link =
            url("https://id.twitch.tv/oauth2/authorize?client_id=x&state=old&response_type=token");
        let signed = with_state(&link, STATE);
        let pairs: Vec<(String, String)> = signed
            .query_pairs()
            .map(|(k, v)| (k.into(), v.into()))
            .collect();
        assert_eq!(
            pairs,
            [
                ("client_id", "x"),
                ("response_type", "token"),
                ("state", STATE)
            ]
            .map(|(k, v)| (k.to_owned(), v.to_owned()))
        );
        assert!(is_authorize_url(&signed));
    }

    #[test]
    fn takes_the_redirect_with_a_token_or_a_refusal_for_this_sign_in() {
        for answer in [
            "https://www.twitch.tv/#access_token=abc123&scope=&state=s7a8e9&token_type=bearer",
            "https://www.twitch.tv/#error=access_denied&error_description=The+user+denied&state=s7a8e9",
            "https://www.twitch.tv/?error=redirect_mismatch&error_description=x&state=s7a8e9",
        ] {
            assert_eq!(
                read_navigation(&url(answer), STATE),
                Redirect::Answer(url(answer).to_string()),
                "{answer}"
            );
        }
    }

    #[test]
    fn never_takes_an_answer_for_another_sign_in() {
        for other in [
            // Someone else's token sent to the redirect URI without our state.
            "https://www.twitch.tv/#access_token=theirs",
            "https://www.twitch.tv/#access_token=theirs&state=guessed",
            "https://www.twitch.tv/#access_token=theirs&state=",
            // The state in the other part of the address.
            "https://www.twitch.tv/?state=s7a8e9#access_token=theirs",
            "https://www.twitch.tv/?error=x#state=s7a8e9",
        ] {
            assert_eq!(
                read_navigation(&url(other), STATE),
                Redirect::Unverified,
                "{other}"
            );
        }
        // With no state of our own, nothing is ever taken.
        assert_eq!(
            read_navigation(&url("https://www.twitch.tv/#access_token=abc&state="), ""),
            Redirect::Unverified
        );
    }

    #[test]
    fn stops_the_redirect_uri_even_when_its_answer_cannot_be_read() {
        for unreadable in ["https://www.twitch.tv/", "https://www.twitch.tv/#scope="] {
            assert_eq!(
                read_navigation(&url(unreadable), STATE),
                Redirect::Unreadable
            );
        }
    }

    #[test]
    fn leaves_every_other_address_alone() {
        for other in [
            // Twitch's own sign-in steps.
            "https://id.twitch.tv/oauth2/authorize?client_id=x",
            "https://www.twitch.tv/login?client_id=x&redirect_params=y",
            "https://passport.twitch.tv/login",
            // Lookalikes of the redirect URI.
            "https://www.twitch.tv/directory#access_token=abc",
            "https://twitch.tv/#access_token=abc",
            "https://www.twitch.tv.evil.example/#access_token=abc",
            "https://evil.example/www.twitch.tv/#access_token=abc",
            "https://www.twitch.tv:444/#access_token=abc",
            "https://user:pass@www.twitch.tv/#access_token=abc",
            "http://www.twitch.tv/#access_token=abc",
        ] {
            assert_eq!(
                read_navigation(&url(other), STATE),
                Redirect::Elsewhere,
                "{other}"
            );
        }
    }

    #[test]
    fn the_sign_in_window_loads_only_https_and_blank_frames() {
        assert!(sign_in_window_may_load(&url(
            "https://id.twitch.tv/oauth2/authorize"
        )));
        assert!(sign_in_window_may_load(&url(
            "https://k.twitchcdn.net/x/fp"
        )));
        assert!(sign_in_window_may_load(&url("about:blank")));
        for other in [
            "http://example.com/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,x",
        ] {
            assert!(!sign_in_window_may_load(&url(other)), "{other}");
        }
    }

    #[test]
    fn tells_the_page_the_outcome_and_never_the_token() {
        let signed_in = SignInResult::SignedIn {
            account_id: "twitch".into(),
            outcome: "added".into(),
            login: Some("viewer".into()),
            environment_override: false,
        };
        assert_eq!(
            result_script(&signed_in, "test"),
            r#"window.dispatchEvent(new CustomEvent("lurkloot:twitch-sign-in", { detail: {"requestId":"test","status":"signedIn","accountId":"twitch","outcome":"added","login":"viewer","environmentOverride":false} }));"#
        );
        assert!(result_script(&SignInResult::Cancelled, "test")
            .contains(r#"{"requestId":"test","status":"cancelled"}"#));
        let failed = result_script(&SignInResult::unreadable(), "test");
        assert!(failed.contains(r#""status":"failed","error":{"code":"redirect_unreadable""#));
        // Text from serve stays one JSON string value, never code.
        let message = "\"}); alert(1); ({\"";
        let script = result_script(&SignInResult::failed(Some(400), "x", message), "test");
        let detail = script
            .strip_prefix(
                r#"window.dispatchEvent(new CustomEvent("lurkloot:twitch-sign-in", { detail: "#,
            )
            .and_then(|rest| rest.strip_suffix(" }));"))
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(detail).unwrap();
        assert_eq!(parsed["error"]["message"], message);
    }

    #[test]
    fn reads_serves_answer() {
        let refusal = read_completion(
            409,
            r#"{"error":{"code":"other_user","login":"owl","address":"private"}}"#,
        );
        let script = result_script(&refusal, "test");
        assert!(script.contains(r#""login":"owl""#));
        assert!(!script.contains("private"));
        assert!(matches!(
            read_completion(200, "{}"),
            SignInResult::Failed { .. }
        ));
        assert_eq!(
            read_completion(
                200,
                r#"{"accountId":"twitch","outcome":"added","platform":"twitch","environmentOverride":true,"login":"viewer"}"#
            ),
            SignInResult::SignedIn {
                account_id: "twitch".into(),
                outcome: "added".into(),
                login: Some("viewer".into()),
                environment_override: true
            }
        );
        assert_eq!(
            read_completion(
                400,
                r#"{"error":{"code":"invalid_redirect","message":"Twitch refused the sign-in"}}"#
            ),
            SignInResult::failed(Some(400), "invalid_redirect", "Twitch refused the sign-in")
        );
        assert_eq!(
            read_completion(502, "not json"),
            SignInResult::failed(
                Some(502),
                "internal_error",
                "lurkloot serve refused the sign-in"
            )
        );
    }
}
