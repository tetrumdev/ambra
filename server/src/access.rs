//! Decides who may use the server.
//!
//! The server holds signed-in provider sessions and serves decrypted audio, so:
//!
//! * a web page in the user's browser must not drive it: browsers attach `Origin` to
//!   cross-origin calls, and only the app's own origins are accepted, plus pages this server
//!   served itself (the phone remote), which still need a token like any other device;
//! * the server machine itself is trusted, but only when the request both comes from a
//!   loopback address and names a loopback host, so a DNS-rebinding page that reaches the
//!   port under its own host name is not mistaken for the local app;
//! * any other device must be paired and send its token, as `Authorization: Bearer …` or,
//!   for media elements that can't set headers, a version-prefixed `access_token`. Paired
//!   devices on the encrypted transport may also administer the server, except stopping it.
//!   Unpaired devices may only ask what the server is and ask to pair.

use std::{env, net::SocketAddr, sync::Arc};

use axum::{
    extract::{ConnectInfo, Request, State},
    http::{HeaderValue, Method, StatusCode, Uri, header::AUTHORIZATION, header::HOST, header::ORIGIN},
    middleware::Next,
    response::{IntoResponse, Response},
};

use crate::network::SharedNetwork;
use ambra_net::{API_VERSION, API_VERSION_HEADER};

/// The app's own webview origins: macOS/Linux, Windows (WebView2), and the Vite dev server.
const APP_ORIGINS: &[&str] = &[
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
    "http://localhost:1420",
    "http://127.0.0.1:1420",
];
/// Pairing approval and server settings: the server machine, and paired devices over the
/// encrypted transport (never plain-HTTP LAN clients, whose token anyone on the network can read).
pub const LOCAL_ONLY_PREFIX: &str = "/api/local/";
const STOP_PATH: &str = "/api/local/stop";
const UNVERSIONED_PATHS: &[&str] = &["/api/health", "/api/server/info", crate::remote::PATH];
const PAIRING_PATH: &str = "/api/pair/request";
const TOKEN_PARAMETER: &str = "access_token";

pub fn media_query(token: &str) -> String {
    format!("?{TOKEN_PARAMETER}={API_VERSION}.{}", urlencoding::encode(token))
}

/// A validated paired-device credential, for media manifests whose child requests
/// cannot inherit the original request's authorization header or query string.
#[derive(Clone)]
pub struct MediaAccessToken(pub String);

#[derive(Clone)]
pub struct Caller { pub client_id: Option<String> }

/// Developer switch for clients without the native encrypted transport (Expo Go):
/// `AMBRA_ALLOW_LAN_HTTP=1` lets devices on private networks pair and use their token over
/// plain HTTP. Off by default: anyone on that network could then read the token and audio.
pub fn lan_http_allowed(ip: std::net::IpAddr) -> bool {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ENABLED.get_or_init(|| env::var("AMBRA_ALLOW_LAN_HTTP").is_ok_and(|value| value == "1")) && private_lan(ip)
}

/// Developer switch on top of `AMBRA_ALLOW_LAN_HTTP`: `AMBRA_AUTO_APPROVE_LAN_PAIRING=1` pairs
/// devices on private networks without approving their code. Off by default: with it on, anyone
/// on that network can pair.
pub fn lan_pairing_auto_approved(ip: std::net::IpAddr) -> bool {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    lan_http_allowed(ip) && *ENABLED.get_or_init(|| env::var("AMBRA_AUTO_APPROVE_LAN_PAIRING").is_ok_and(|value| value == "1"))
}

fn private_lan(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(ip) => ip.is_private() || ip.is_link_local(),
        std::net::IpAddr::V6(ip) => ip.to_ipv4_mapped().is_some_and(|ip| ip.is_private() || ip.is_link_local()) || ip.is_unique_local() || ip.is_unicast_link_local(),
    }
}

#[derive(Clone)]
pub struct AccessPolicy {
    origins: Arc<Vec<String>>,
    network: SharedNetwork,
}

impl AccessPolicy {
    /// `AMBRA_ALLOWED_ORIGINS` (comma-separated) admits additional front ends.
    pub fn from_env(network: SharedNetwork) -> Self {
        let mut origins = APP_ORIGINS
            .iter()
            .map(|origin| (*origin).to_owned())
            .collect::<Vec<_>>();
        if let Ok(extra) = env::var("AMBRA_ALLOWED_ORIGINS") {
            origins.extend(
                extra
                    .split(',')
                    .map(|origin| origin.trim().trim_end_matches('/').to_owned())
                    .filter(|origin| !origin.is_empty()),
            );
        }
        Self {
            origins: Arc::new(origins),
            network,
        }
    }

    pub fn origin_values(&self) -> Vec<HeaderValue> {
        self.origins
            .iter()
            .filter_map(|origin| HeaderValue::from_str(origin).ok())
            .collect()
    }

    fn allows_origin(&self, origin: &[u8]) -> bool {
        self.origins.iter().any(|allowed| allowed.as_bytes() == origin)
    }
}

fn loopback_host(host: &[u8]) -> bool {
    let Ok(host) = std::str::from_utf8(host) else {
        return false;
    };
    let name = match host.strip_prefix('[') {
        Some(bracketed) => bracketed.split(']').next().unwrap_or_default(),
        None => host.split(':').next().unwrap_or_default(),
    };
    matches!(
        name.to_ascii_lowercase().as_str(),
        "127.0.0.1" | "localhost" | "::1"
    )
}

/// A page this server served calling back to it. A DNS-rebinding page can pass this too, under
/// its own host name, but never counts as local and has no paired token.
fn same_origin(origin: &[u8], host: Option<&HeaderValue>) -> bool {
    host.is_some_and(|host| origin.strip_prefix(b"http://") == Some(host.as_bytes()))
}

fn path_matches(path: &str, prefix: &str) -> bool {
    path == prefix || path.strip_prefix(prefix).is_some_and(|rest| rest.starts_with('/'))
}

/// Sign-in is open to paired apps on any transport; other provider administration is admin-only.
fn browser_sign_in_path(path: &str) -> bool {
    matches!(path.strip_prefix("/api/auth/").and_then(|path| path.split_once('/')),
        Some((provider, "start" | "complete" | "cancel")) if provider.parse::<ambra_provider_api::ProviderId>().is_ok())
}

/// The token, API version, and URI without transport parameters.
fn request_credentials(request: &Request, lan_http: bool) -> (Option<String>, bool, Option<Uri>) {
    let header = request
        .headers()
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(|token| token.trim().to_owned());
    let mut current = request.headers().get(API_VERSION_HEADER).is_some_and(|value| value == API_VERSION);
    let uri = request.uri();
    let Some(query) = uri.query() else {
        return (header, current, None);
    };
    let mut token = None;
    let mut stripped = false;
    let kept = query
        .split('&')
        .filter(|pair| match pair.split_once('=') {
            Some((TOKEN_PARAMETER, value)) => {
                if let Some((API_VERSION, credential)) = value.split_once('.') {
                    token = urlencoding::decode(credential).ok().map(|value| value.into_owned());
                    current |= lan_http && matches!(*request.method(), Method::GET | Method::HEAD);
                }
                stripped = true;
                false
            }
            _ => true,
        })
        .collect::<Vec<_>>()
        .join("&");
    if !stripped {
        return (header, current, None);
    }
    let path_and_query = if kept.is_empty() { uri.path().to_owned() } else { format!("{}?{kept}", uri.path()) };
    let mut parts = uri.clone().into_parts();
    parts.path_and_query = path_and_query.parse().ok();
    (header.or(token), current, Uri::from_parts(parts).ok())
}

pub async fn enforce(State(policy): State<AccessPolicy>, mut request: Request, next: Next) -> Response {
    let headers = request.headers();
    if let Some(origin) = headers.get(ORIGIN)
        && !policy.allows_origin(origin.as_bytes())
        && !same_origin(origin.as_bytes(), headers.get(HOST))
    {
        return (StatusCode::FORBIDDEN, "Origin is not allowed").into_response();
    }
    let peer_ip = request.extensions().get::<ConnectInfo<SocketAddr>>().map(|ConnectInfo(peer)| peer.ip());
    let peer_is_loopback = peer_ip.is_some_and(|ip| ip.is_loopback());
    let remote_peer = request.extensions().get::<ambra_net::transport::RemotePeer>().cloned();
    let lan_http = remote_peer.is_none() && peer_ip.is_some_and(lan_http_allowed);
    let local = remote_peer.is_none() && peer_is_loopback && headers.get(HOST).is_none_or(|host| loopback_host(host.as_bytes()));
    let path = request.uri().path().to_owned();

    let admin = path.starts_with(LOCAL_ONLY_PREFIX) || (path.starts_with("/api/auth/") && path != "/api/auth/status" && !browser_sign_in_path(&path));
    // Stopping leaves no way back in from another device, so only the server machine may.
    if admin && !local && (path == STOP_PATH || remote_peer.is_none()) {
        return (StatusCode::FORBIDDEN, "Only the server machine can do this").into_response();
    }
    // Preflights carry no credentials; CORS answers them, and the real request is checked.
    if local { request.extensions_mut().insert(Caller { client_id: None }); }
    if local || request.method() == Method::OPTIONS || UNVERSIONED_PATHS.iter().any(|prefix| path_matches(&path, prefix)) {
        return next.run(request).await;
    }
    if remote_peer.is_none() && !lan_http {
        return (StatusCode::FORBIDDEN, "Use Ambra native encrypted networking").into_response();
    }
    let (token, current, stripped) = request_credentials(&request, lan_http);
    if !current {
        return (StatusCode::UPGRADE_REQUIRED, axum::Json(serde_json::json!({
            "error": "Update Ambra on both devices to use the same server API version"
        }))).into_response();
    }
    if let Some(uri) = stripped {
        *request.uri_mut() = uri;
    }
    if path == ambra_net::pairing::LOCAL_DESKTOP_PATH || path_matches(&path, PAIRING_PATH) {
        return next.run(request).await;
    }
    let authenticated = token.and_then(|token| {
        policy.network.paired_client_id(&token, remote_peer.as_ref().map(|peer| peer.public_key))
            .map(|client_id| (token, client_id))
    });
    let Some((token, client_id)) = authenticated else {
        return (StatusCode::UNAUTHORIZED, "Pair this device with the server first").into_response();
    };
    if let Some(peer) = &remote_peer {
        let Ok(mut sessions) = policy.network.authenticated_sessions.write() else {
            return (StatusCode::SERVICE_UNAVAILABLE, "Session registry unavailable").into_response();
        };
        let generation = peer.session.generation();
        if peer.session.is_closed() || sessions.get(&client_id).is_some_and(|(current, _)| *current > generation) {
            return (StatusCode::CONFLICT, "Encrypted session superseded; reconnect").into_response();
        }
        if let Some((_, previous)) = sessions.insert(client_id.clone(), (generation, Arc::downgrade(&peer.session))) {
            if let Some(previous) = previous.upgrade() {
                if !Arc::ptr_eq(&previous, &peer.session) { retire(previous); }
            }
        }
    }
    request.extensions_mut().insert(Caller { client_id: Some(client_id) });
    // Native bridges authenticate child media requests; never put the device bearer in a manifest,
    // except for plain-HTTP LAN clients, whose players can't add it to segment requests themselves.
    if lan_http { request.extensions_mut().insert(MediaAccessToken(token)); }
    next.run(request).await
}

/// How long a superseded session may finish what it already carries: a song streaming, a
/// long poll. It takes no new requests meanwhile (they get 409), so switching between the LAN
/// and the Internet never cuts playback off mid-request.
const SUPERSEDED_DRAIN: std::time::Duration = std::time::Duration::from_secs(30);

fn retire(session: Arc<ambra_net::transport::Session>) {
    tokio::spawn(async move {
        tokio::time::sleep(SUPERSEDED_DRAIN).await;
        session.close();
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_http_is_only_ever_considered_for_private_networks() {
        for lan in ["192.168.50.20", "10.0.0.5", "172.16.1.1", "169.254.1.1", "fd7a::1", "fe80::1", "::ffff:192.168.1.2"] {
            assert!(private_lan(lan.parse().unwrap()), "{lan}");
        }
        for public in ["8.8.8.8", "100.64.1.1", "2606:4700::1111", "127.0.0.1"] {
            assert!(!private_lan(public.parse().unwrap()), "{public}");
        }
    }

    #[test]
    fn only_loopback_host_names_count_as_local() {
        assert!(loopback_host(b"127.0.0.1:38147"));
        assert!(loopback_host(b"localhost:38147"));
        assert!(loopback_host(b"[::1]:38147"));
        assert!(!loopback_host(b"attacker.example:38147"));
        assert!(!loopback_host(b"127.0.0.1.attacker.example"));
        assert!(!loopback_host(b"192.168.1.20:38147"));
    }

    #[test]
    fn path_prefixes_match_whole_segments() {
        assert!(path_matches("/api/pair/request", PAIRING_PATH));
        assert!(path_matches("/api/pair/request/abc", PAIRING_PATH));
        assert!(!path_matches("/api/pair/requests", PAIRING_PATH));
        assert!(path_matches("/remote/assets/index.js", crate::remote::PATH));
        assert!(!path_matches("/remoteness", crate::remote::PATH));
    }

    #[test]
    fn same_origin_needs_a_matching_host() {
        let host = HeaderValue::from_static("192.168.1.20:38147");
        assert!(same_origin(b"http://192.168.1.20:38147", Some(&host)));
        assert!(!same_origin(b"http://evil.example", Some(&host)));
        assert!(!same_origin(b"https://192.168.1.20:38147", Some(&host)));
        assert!(!same_origin(b"http://192.168.1.20:38147", None));
    }

    #[test]
    fn the_query_token_is_read_and_removed() {
        let request = Request::builder()
            .uri(format!("/api/artwork/thumbnail?url=x&access_token={API_VERSION}.abc%2Bd&size=3"))
            .body(axum::body::Body::empty())
            .unwrap();
        let (token, current, uri) = request_credentials(&request, true);
        assert!(current);
        assert!(!request_credentials(&request, false).1);
        assert_eq!(token.as_deref(), Some("abc+d"));
        assert_eq!(uri.unwrap().to_string(), "/api/artwork/thumbnail?url=x&size=3");
        for old_token in ["abc%2Bd", "1.abc%2Bd"] {
            let request = Request::builder()
                .uri(format!("/api/artwork/thumbnail?access_token={old_token}"))
                .body(axum::body::Body::empty())
                .unwrap();
            let (token, current, _) = request_credentials(&request, true);
            assert!(!current);
            assert!(token.is_none());
        }
    }

    #[tokio::test]
    async fn only_validated_credentials_reach_media_handlers() {
        use axum::{Extension, Json, Router, middleware, routing::get};
        let mut config = crate::server_config::ServerConfig::load_default_for_tests();
        config.paired_clients.push(crate::server_config::PairedClient {
            id: "phone".into(), name: "Phone".into(),
            token_sha256: crate::server_config::token_hash("test+token"), paired_at_ms: 0, public_key: None,
        });
        let policy = AccessPolicy::from_env(crate::network::Network::new(config));
        let router = Router::new().route("/protected", get(
            |uri: Uri, credential: Option<Extension<MediaAccessToken>>, caller: Extension<Caller>| async move {
                Json(serde_json::json!({ "uri": uri.to_string(), "token": credential.map(|Extension(token)| token.0), "client_id": caller.0.client_id }))
            },
        )).layer(middleware::from_fn_with_state(policy, enforce))
            .layer(Extension(ambra_net::transport::RemotePeer { public_key: ambra_net::Identity::generate().unwrap().public_key(), address: "192.0.2.2:1".parse().unwrap(), session: std::sync::Arc::new(ambra_net::transport::Session::default()) }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>()).await.unwrap();
        });
        let client = reqwest::Client::new();
        for query in [false, true] {
            let suffix = if query { media_query("test+token") } else { String::new() };
            let url = format!("http://{address}/protected{suffix}");
            let mut request = client.get(url).header(HOST, "paired-device").header(API_VERSION_HEADER, API_VERSION);
            if !query { request = request.bearer_auth("test+token"); }
            let response = request.send().await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let body: serde_json::Value = response.json().await.unwrap();
            assert!(body["token"].is_null());
            assert_eq!(body["client_id"], "phone");
            assert_eq!(body["uri"], "/protected");
        }
        for suffix in [String::new(), media_query("wrong")] {
            let response = client.get(format!("http://{address}/protected{suffix}"))
                .header(HOST, "paired-device").header(API_VERSION_HEADER, API_VERSION).send().await.unwrap();
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        }
        server.abort();
    }

    #[test]
    fn only_app_origins_are_allowed() {
        let network = crate::network::Network::new(crate::server_config::ServerConfig::load_default_for_tests());
        let policy = AccessPolicy::from_env(network);
        assert!(policy.allows_origin(b"tauri://localhost"));
        assert!(policy.allows_origin(b"http://tauri.localhost"));
        assert!(!policy.allows_origin(b"https://example.com"));
        assert!(!policy.allows_origin(b"null"));
    }
    #[tokio::test]
    async fn encrypted_remote_origin_never_inherits_loopback_administration_and_revocation_applies() {
        use tower::ServiceExt;
        use axum::{Router, body::Body, routing::get, middleware};
        let device_key = ambra_net::Identity::generate().unwrap().public_key();
        let network = crate::network::Network::new(crate::server_config::ServerConfig::load_default_for_tests());
        network.config.write().unwrap().paired_clients.push(crate::server_config::PairedClient {
            id: "device".into(), name: "Device".into(), token_sha256: crate::server_config::token_hash("valid"), paired_at_ms: 0, public_key: Some(device_key),
        });
        let app = Router::new().route("/api/local/config", get(|| async { "admin" }))
            .route("/api/local/stop", get(|| async { "stop" }))
            .route("/api/local/update", get(|| async { "update" }))
            .route("/api/music", get(|| async { "audio" }))
            .route("/api/pair/request", get(|| async { "pair" }))
            .route("/api/server/info", get(|| async { "info" }))
            .route("/api/auth/tidal/start", axum::routing::post(|| async { "provider admin" }))
            .route("/api/auth/tidal/disconnect", axum::routing::post(|| async { "provider sign-out" }))
            .layer(middleware::from_fn_with_state(AccessPolicy::from_env(network.clone()), enforce));
        let request = |path: &str, peer_key: Option<ambra_net::PublicKey>, token: &str| {
            let mut request = Request::builder().method(if path.starts_with("/api/auth/") { "POST" } else { "GET" }).uri(path).header(HOST, "localhost").header(AUTHORIZATION, format!("Bearer {token}"))
                .header("x-forwarded-for", "127.0.0.1").header("x-ambra-local", "true")
                .header(API_VERSION_HEADER, API_VERSION).body(Body::empty()).unwrap();
            request.extensions_mut().insert(ConnectInfo::<SocketAddr>("127.0.0.1:1234".parse().unwrap()));
            if let Some(key) = peer_key { request.extensions_mut().insert(ambra_net::transport::RemotePeer { public_key: key, address: "127.0.0.1:1234".parse().unwrap(), session: std::sync::Arc::new(ambra_net::transport::Session::default()) }); }
            request
        };
        for path in ["/api/music", "/api/pair/request"] {
            for version in [None, Some("1"), Some("3")] {
                let mut stale = request(path, Some(device_key), "valid");
                stale.headers_mut().remove(API_VERSION_HEADER);
                if let Some(version) = version {
                    stale.headers_mut().insert(API_VERSION_HEADER, HeaderValue::from_static(version));
                }
                assert_eq!(app.clone().oneshot(stale).await.unwrap().status(), StatusCode::UPGRADE_REQUIRED);
            }
        }
        let mut info = request("/api/server/info", Some(device_key), "");
        info.headers_mut().remove(API_VERSION_HEADER);
        assert_eq!(app.clone().oneshot(info).await.unwrap().status(), StatusCode::OK);
        assert_eq!(app.clone().oneshot(request("/api/pair/request", Some(device_key), "")).await.unwrap().status(), StatusCode::OK);
        assert_eq!(app.clone().oneshot(request("/api/auth/tidal/start", Some(device_key), "valid")).await.unwrap().status(), StatusCode::OK);
        assert_eq!(app.clone().oneshot(request("/api/auth/tidal/start", Some(device_key), "wrong")).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        assert_eq!(app.clone().oneshot(request("/api/auth/tidal/disconnect", Some(device_key), "valid")).await.unwrap().status(), StatusCode::OK);
        assert_eq!(app.clone().oneshot(request("/api/local/config", Some(device_key), "valid")).await.unwrap().status(), StatusCode::OK);
        assert_eq!(app.clone().oneshot(request("/api/local/update", Some(device_key), "valid")).await.unwrap().status(), StatusCode::OK);
        assert_eq!(app.clone().oneshot(request("/api/local/update", Some(device_key), "wrong")).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        assert_eq!(app.clone().oneshot(request("/api/local/config", Some(device_key), "wrong")).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        assert_eq!(app.clone().oneshot(request("/api/local/stop", Some(device_key), "valid")).await.unwrap().status(), StatusCode::FORBIDDEN);
        assert_eq!(app.clone().oneshot(request("/api/music", Some(device_key), "valid")).await.unwrap().status(), StatusCode::OK);
        assert_eq!(app.clone().oneshot(request("/api/music", Some(device_key), "wrong")).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        let stranger = ambra_net::Identity::generate().unwrap().public_key();
        assert_eq!(app.clone().oneshot(request("/api/music", Some(stranger), "valid")).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        network.config.write().unwrap().paired_clients.clear();
        assert_eq!(app.clone().oneshot(request("/api/music", Some(device_key), "valid")).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        assert_eq!(app.oneshot(request("/api/local/config", None, "")).await.unwrap().status(), StatusCode::OK);
    }

    #[test]
    fn browser_sign_in_does_not_admit_unrelated_provider_administration() {
        for provider in ["tidal", "qobuz", "spotify"] {
            for action in ["start", "complete", "cancel"] {
                assert!(browser_sign_in_path(&format!("/api/auth/{provider}/{action}")));
            }
            assert!(!browser_sign_in_path(&format!("/api/auth/{provider}/disconnect")));
            assert!(!browser_sign_in_path(&format!("/api/auth/{provider}/complete/extra")));
        }
    }

}

#[cfg(test)]
mod session_reconnect_tests {
    use super::*;
    use axum::{Router, body::Body, middleware, routing::get};
    use tower::ServiceExt;
    use ambra_net::transport::{RemotePeer, Session};

    #[tokio::test]
    async fn only_newer_authorized_session_supersedes_old_session() {
        let key = ambra_net::Identity::generate().unwrap().public_key();
        let network = crate::network::Network::new(crate::server_config::ServerConfig::load_default_for_tests());
        network.config.write().unwrap().paired_clients.push(crate::server_config::PairedClient {
            id: "device".into(), name: "Device".into(), token_sha256: crate::server_config::token_hash("valid"), paired_at_ms: 0, public_key: Some(key),
        });
        let app = Router::new().route("/api/music", get(|| async { "audio" }))
            .layer(middleware::from_fn_with_state(AccessPolicy::from_env(network.clone()), enforce));
        let old = Arc::new(Session::default());
        let new = Arc::new(Session::default());
        let request = |session: Arc<Session>, token: &str, public_key| {
            let mut request = Request::builder().uri("/api/music").header(AUTHORIZATION, format!("Bearer {token}"))
                .header(API_VERSION_HEADER, API_VERSION)
                .body(Body::empty()).unwrap();
            request.extensions_mut().insert(RemotePeer { public_key, address: "192.0.2.2:1234".parse().unwrap(), session });
            request
        };
        assert_eq!(app.clone().oneshot(request(old.clone(), "valid", key)).await.unwrap().status(), StatusCode::OK);
        assert_eq!(app.clone().oneshot(request(new.clone(), "wrong", key)).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        assert!(!old.is_closed());
        let stranger = ambra_net::Identity::generate().unwrap().public_key();
        assert_eq!(app.clone().oneshot(request(new.clone(), "valid", stranger)).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        assert!(!old.is_closed());
        assert_eq!(app.clone().oneshot(request(new.clone(), "valid", key)).await.unwrap().status(), StatusCode::OK);
        // The old session takes nothing new, but finishes what it carries before it closes.
        assert_eq!(app.clone().oneshot(request(old.clone(), "valid", key)).await.unwrap().status(), StatusCode::CONFLICT);
        assert!(!old.is_closed());
        tokio::time::pause();
        tokio::time::sleep(SUPERSEDED_DRAIN + std::time::Duration::from_millis(1)).await;
        tokio::task::yield_now().await;
        assert!(old.is_closed());
        assert!(!new.is_closed());
        drop(old);
        assert_eq!(app.clone().oneshot(request(new.clone(), "valid", key)).await.unwrap().status(), StatusCode::OK);
        network.config.write().unwrap().paired_clients.clear();
        assert_eq!(app.oneshot(request(new, "valid", key)).await.unwrap().status(), StatusCode::UNAUTHORIZED);
    }
}
