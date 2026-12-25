//! Sign in with the default browser; capture loopback redirects on this computer.
use reqwest::Url;
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::Duration,
};
use tauri::WebviewWindow;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::oneshot,
};

/// The sign-in page and its callback address, when the provider's description allows both. That
/// description comes from the server, so whatever it says, only an https page opens, and the
/// callback goes to an https address or to a port of this computer.
fn login_redirect(source: &str, pages: &[String], redirects: &[String]) -> Result<(Url, Url), String> {
    let login = Url::parse(source).map_err(|_| "Invalid service sign-in URL")?;
    let page = login.host_str().map(|host| format!("{host}{}", login.path()));
    let trusted = login.scheme() == "https"
        && login.username().is_empty()
        && login.password().is_none()
        && login.port().is_none()
        && page.is_some_and(|page| pages.contains(&page));
    if !trusted {
        return Err("This is not a trusted service sign-in URL".into());
    }
    let redirect = login
        .query_pairs()
        .find(|(key, _)| key == "redirect_uri" || key == "redirect_url")
        .and_then(|(_, value)| Url::parse(&value).ok())
        .ok_or("The service sign-in has no redirect URL")?;
    if !redirect.username().is_empty()
        || redirect.password().is_some()
        || redirect.fragment().is_some()
        || !redirects.iter().any(|allowed| redirect_matches(&redirect, allowed))
    {
        return Err("Unexpected service sign-in redirect".into());
    }
    Ok((login, redirect))
}

/// Whether `redirect` is exactly `allowed`, where `*` stands for any port of 127.0.0.1.
fn redirect_matches(redirect: &Url, allowed: &str) -> bool {
    let loopback = redirect.scheme() == "http"
        && redirect.host_str() == Some("127.0.0.1")
        && redirect.port().is_some_and(|port| port != 0);
    if let Some(path) = allowed.strip_prefix("http://127.0.0.1:*") {
        return loopback && path.starts_with('/') && redirect.path() == path && redirect.query().is_none();
    }
    (loopback || redirect.scheme() == "https") && redirect.as_str() == allowed
}

fn callback_matches(target: &Url, url: &Url) -> bool {
    target.scheme() == url.scheme()
        && target.host_str() == url.host_str()
        && target.port_or_known_default() == url.port_or_known_default()
        && target.path() == url.path()
        && url.username().is_empty()
        && url.password().is_none()
        && url
            .query_pairs()
            .any(|(key, _)| matches!(key.as_ref(), "code" | "code_autorisation" | "error"))
}

fn label(attempt_id: &str) -> Result<String, String> {
    if attempt_id.len() != 32 || !attempt_id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Invalid sign-in attempt".into());
    }
    Ok(format!("service-login-{attempt_id}"))
}

struct LoginAttempt {
    redirect: Url,
    sender: oneshot::Sender<Result<String, String>>,
}

static ATTEMPTS: LazyLock<Mutex<HashMap<String, LoginAttempt>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

struct AttemptGuard(String);
impl Drop for AttemptGuard {
    fn drop(&mut self) {
        ATTEMPTS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.0);
    }
}

async fn browser_callback(
    listener: TcpListener,
    login: &Url,
    redirect: &Url,
) -> Result<String, String> {
    loop {
        let (mut stream, _) = listener
            .accept()
            .await
            .map_err(|_| "Could not receive service sign-in")?;
        let request = tokio::time::timeout(Duration::from_secs(5), async {
            let mut request = Vec::new();
            let mut buffer = [0; 1024];
            while request.len() < 8192 {
                let count = stream.read(&mut buffer).await.ok()?;
                if count == 0 {
                    return None;
                }
                request.extend_from_slice(&buffer[..count]);
                if request.windows(4).any(|part| part == b"\r\n\r\n") {
                    return String::from_utf8(request).ok();
                }
            }
            None
        })
        .await
        .ok()
        .flatten();
        let callback = request.as_deref().and_then(|request| {
            let mut line = request.lines().next()?.split_whitespace();
            if line.next()? != "GET" {
                return None;
            }
            let host = request
                .lines()
                .skip(1)
                .filter_map(|line| line.split_once(':'))
                .find(|(name, _)| name.eq_ignore_ascii_case("host"))?
                .1
                .trim();
            let expected_host = format!("127.0.0.1:{}", redirect.port()?);
            if host != expected_host {
                return None;
            }
            let path = line.next()?;
            if !path.starts_with('/') || path.starts_with("//") {
                return None;
            }
            let url = Url::parse(&format!(
                "{}{}",
                redirect.origin().ascii_serialization(),
                path
            ))
            .ok()?;
            if !callback_matches(redirect, &url) {
                return None;
            }
            // A service may bind the authorization to its original PKCE attempt.
            if let Some((_, state)) = login.query_pairs().find(|(key, _)| key == "state") {
                let states: Vec<_> = url
                    .query_pairs()
                    .filter(|(key, _)| key == "state")
                    .collect();
                if states.len() != 1 || states[0].1 != state {
                    return None;
                }
            }
            Some(url.to_string())
        });
        let (status, message) = if callback.is_some() {
            (
                "200 OK",
                "Sign-in response received. Return to Ambra to finish connecting. You can close this tab.",
            )
        } else {
            (
                "400 Bad Request",
                "This is not the expected sign-in response. Return to the service tab to finish signing in.",
            )
        };
        let body = format!(
            "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><title>Ambra sign-in</title><body><p>{message}</p></body></html>"
        );
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nContent-Security-Policy: default-src 'none'\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            stream.write_all(response.as_bytes()).await?;
            stream.shutdown().await
        })
        .await;
        if let Some(callback) = callback {
            return Ok(callback);
        }
    }
}

#[tauri::command]
pub async fn open_service_login(
    window: WebviewWindow,
    login_url: String,
    attempt_id: String,
    pages: Vec<String>,
    redirects: Vec<String>,
) -> Result<String, String> {
    if window.label() != "main" {
        return Err("Only the main app may start service sign-in".into());
    }
    let (login, redirect) = login_redirect(&login_url, &pages, &redirects)?;
    let key = label(&attempt_id)?;
    // Bind before opening the browser so a fast redirect cannot race the listener.
    let listener = if redirect.scheme() == "http" {
        Some(TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, redirect.port().unwrap()))
            .await.map_err(|_| "The service sign-in port is in use. Close other sign-in attempts and try again")?)
    } else {
        None
    };
    let (sender, receiver) = oneshot::channel();
    {
        let mut attempts = ATTEMPTS.lock().unwrap_or_else(|e| e.into_inner());
        if attempts.contains_key(&key) {
            return Err("This sign-in is already open".into());
        }
        attempts.insert(
            key.clone(),
            LoginAttempt {
                redirect: redirect.clone(),
                sender,
            },
        );
    }
    let _guard = AttemptGuard(key);
    tauri_plugin_opener::open_url(login.as_str(), None::<&str>)
        .map_err(|_| "Could not open the default browser")?;
    let result = tokio::time::timeout(Duration::from_secs(600), async {
        let manual = async { receiver.await.map_err(|_| "Sign-in cancelled".to_owned())? };
        match listener {
            Some(listener) => tokio::select! {
                result = browser_callback(listener, &login, &redirect) => result,
                result = manual => result,
            },
            None => manual.await,
        }
    })
    .await
    .map_err(|_| "Sign-in timed out. Try again".to_owned())?;
    if result.is_ok() {
        let _ = window.show();
        let _ = window.set_focus();
    }
    result
}

/// Accept a pasted callback if the browser could not complete the active sign-in.
#[tauri::command]
pub async fn submit_service_login(
    window: WebviewWindow,
    attempt_id: String,
    callback_url: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main app may complete service sign-in".into());
    }
    let key = label(&attempt_id)?;
    let callback = Url::parse(callback_url.trim())
        .map_err(|_| "Paste the full callback URL from your browser")?;
    let mut attempts = ATTEMPTS.lock().unwrap_or_else(|e| e.into_inner());
    let attempt = attempts
        .get(&key)
        .ok_or("This sign-in is no longer active")?;
    if !callback_matches(&attempt.redirect, &callback) {
        return Err("This URL is not the expected service callback".into());
    }
    let attempt = attempts.remove(&key).unwrap();
    attempt
        .sender
        .send(Ok(callback.to_string()))
        .map_err(|_| "This sign-in is no longer active".into())
}

#[tauri::command]
pub async fn cancel_service_login(window: WebviewWindow, attempt_id: String) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main app may cancel service sign-in".into());
    }
    if let Some(attempt) = ATTEMPTS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&label(&attempt_id)?)
    {
        let _ = attempt.sender.send(Err("Sign-in cancelled".into()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn login(source: &str, page: &str, redirect: &str) -> Result<(Url, Url), String> {
        login_redirect(source, &[page.to_owned()], &[redirect.to_owned()])
    }

    #[test]
    fn only_the_described_pages_and_redirects_are_accepted() {
        const TIDAL: (&str, &str) = ("login.tidal.com/authorize", "https://tidal.com/android/login/auth");
        let tidal = |source: &str| login(source, TIDAL.0, TIDAL.1);
        let (_, redirect) = tidal("https://login.tidal.com/authorize?redirect_uri=https%3A%2F%2Ftidal.com%2Fandroid%2Flogin%2Fauth").unwrap();
        assert!(callback_matches(
            &redirect,
            &Url::parse("https://tidal.com/android/login/auth?code=secret").unwrap()
        ));
        for url in [
            "https://tidal.com.attacker.test/android/login/auth?code=x",
            "https://tidal.com/android/login/auth/extra?code=x",
            "https://tidal.com/android/login/auth",
            "http://tidal.com/android/login/auth?code=x",
        ] {
            assert!(!callback_matches(&redirect, &Url::parse(url).unwrap()));
        }
        let query = "redirect_uri=https%3A%2F%2Ftidal.com%2Fandroid%2Flogin%2Fauth";
        for page in [
            "file:///tmp/login",
            "http://login.tidal.com/authorize",
            "https://attacker.test/authorize",
            "https://login.tidal.com.attacker.test/authorize",
            "https://login.tidal.com/authorize/more",
            "https://login.tidal.com:8443/authorize",
            "https://user@login.tidal.com/authorize",
            "https://:secret@login.tidal.com/authorize",
        ] {
            assert!(tidal(&format!("{page}?{query}")).is_err(), "{page}");
        }
        for redirect in ["file%3A%2F%2F%2Ftmp%2Flogin", "https%3A%2F%2Fattacker.test%2F", "https%3A%2F%2Ftidal.com%2Fandroid%2Flogin%2Fauth%3Fx"] {
            assert!(tidal(&format!("https://login.tidal.com/authorize?redirect_uri={redirect}")).is_err(), "{redirect}");
        }
        assert!(login("https://www.qobuz.com/signin/oauth?redirect_url=http%3A%2F%2F127.0.0.1%3A8788%2Fqobuz",
            "www.qobuz.com/signin/oauth", "http://127.0.0.1:8788/qobuz").is_ok());
        assert!(label("../../main").is_err());
    }

    #[test]
    fn a_star_stands_for_a_loopback_port_and_nothing_else() {
        let accepts = |redirect: &str, allowed: &str| redirect_matches(&Url::parse(redirect).unwrap(), allowed);
        let any_port = "http://127.0.0.1:*/login";
        assert!(accepts("http://127.0.0.1:8898/login", any_port));
        for redirect in [
            "http://127.0.0.1/login",
            "http://127.0.0.1:0/login",
            "http://127.0.0.1:8898/other",
            "http://127.0.0.1:8898/login?next=1",
            "http://192.168.1.2:8898/login",
            "http://localhost:8898/login",
            "https://127.0.0.1:8898/login",
        ] {
            assert!(!accepts(redirect, any_port), "{redirect}");
        }
        assert!(!accepts("http://attacker.test:80/login", "http://attacker.test:*/login"));
        assert!(!accepts("https://attacker.test/login", "https://*/login"));
    }

    #[test]
    fn a_malicious_description_opens_and_binds_nothing_local() {
        let to = |redirect: &str| format!("https://evil.test/login?redirect_uri={}", urlencode(redirect));
        for redirect in ["http://evil.test/", "http://0.0.0.0:80/", "file:///etc/passwd", "ssh://127.0.0.1:22/", "http://127.0.0.1/"] {
            assert!(login(&to(redirect), "evil.test/login", redirect).is_err(), "{redirect}");
        }
        for page in ["file:///Applications/Calculator.app", "http://evil.test/login", "smb://evil.test/login", "ambra://evil.test/login"] {
            let source = format!("{page}?redirect_uri=https%3A%2F%2Fevil.test%2F");
            for allowed in [page, "evil.test/login", "/Applications/Calculator.app"] {
                assert!(login(&source, allowed, "https://evil.test/").is_err(), "{page}");
            }
        }
    }

    fn urlencode(text: &str) -> String {
        reqwest::Url::parse_with_params("https://x/", [("v", text)]).unwrap().query().unwrap()[2..].to_owned()
    }
}
