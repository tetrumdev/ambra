//! Sharing the server with other devices: pairing clients, and the settings the CLI changes.
//!
//! A client on another device asks to pair and is shown a six-digit code; someone at the
//! server approves that code (`ambra approve`, or the app on the server machine),
//! and the client then receives a token it sends with every request. Requests from the server
//! machine itself are trusted, so that machine's app and the CLI need no token.

use std::{
    collections::HashMap,
    net::SocketAddr,
    path::PathBuf,
    sync::{Arc, RwLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use ambra_net::pairing::{LOCAL_DESKTOP_PATH, LocalDesktopReply, LocalDesktopRequest};
use axum::{
    Extension, Json, Router,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::Mutex;

use crate::server_config::{PairedClient, ServerConfig, random_bytes, random_hex, token_hash};

pub const PAIRING_EXPIRES: Duration = Duration::from_secs(10 * 60);
const MAX_PENDING: usize = 16;
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Clone)]
struct PendingPairing {
    code: String,
    client_id: String,
    client_name: String,
    peer: String,
    requested: Instant,
    /// Set once approved; handed to the client on its next poll, then forgotten.
    token: Option<String>,
    denied: bool,
    client_key: Option<ambra_net::PublicKey>,
}

pub struct Network {
    pub config: RwLock<ServerConfig>,
    config_path: PathBuf,
    pub identity: ambra_net::Identity,
    pub secure_listening: RwLock<Option<SocketAddr>>,
    pub dht_status: ambra_net::hyperdht::SharedStatus,
    pub pwnat_status: ambra_net::pwnat::SharedStatus,
    pub tailcat_state: ambra_net::tailcat::SharedState,
    pub tcp_punch_status: ambra_net::tcp_punch::SharedStatus,
    /// Router-forwarded public TCP endpoints of the secure listener.
    pub port_mapping: RwLock<ambra_net::portmap::Status>,
    pub lan_error: RwLock<Option<String>>,
    pub discovery_error: RwLock<Option<String>>,
    pub changed: tokio::sync::Notify,
    pub authenticated_sessions:
        RwLock<HashMap<String, (u64, std::sync::Weak<ambra_net::transport::Session>)>>,
    pending: Mutex<HashMap<String, PendingPairing>>,
    /// While open, unpaired devices may reach the pairing routes over HyperDHT. Only the
    /// server's owner opens it, by showing the pairing link; it closes on its own.
    pairing_window: RwLock<Option<Instant>>,
    /// The address actually listened on, which an environment override may have changed.
    pub listening: RwLock<Option<SocketAddr>>,
}

pub type SharedNetwork = Arc<Network>;

impl Network {
    pub fn public_endpoints(&self) -> Vec<SocketAddr> {
        self.port_mapping
            .read()
            .map(|status| status.endpoints.clone())
            .unwrap_or_default()
    }

    #[cfg(test)]
    pub fn new(config: ServerConfig) -> SharedNetwork {
        Self::with_identity(config, ambra_net::Identity::generate().unwrap())
    }

    pub fn with_identity(config: ServerConfig, identity: ambra_net::Identity) -> SharedNetwork {
        Arc::new(Self {
            config: RwLock::new(config),
            config_path: ServerConfig::path(),
            identity,
            secure_listening: RwLock::new(None),
            dht_status: Arc::new(RwLock::new(Default::default())),
            pwnat_status: Arc::new(RwLock::new(Default::default())),
            tailcat_state: Arc::new(RwLock::new(Default::default())),
            tcp_punch_status: Arc::new(RwLock::new(Default::default())),
            port_mapping: RwLock::new(Default::default()),
            lan_error: RwLock::new(None),
            discovery_error: RwLock::new(None),
            changed: tokio::sync::Notify::new(),
            authenticated_sessions: RwLock::new(HashMap::new()),
            pending: Mutex::new(HashMap::new()),
            pairing_window: RwLock::new(None),
            listening: RwLock::new(None),
        })
    }

    /// Whether `key` belongs to a paired device. Devices paired before keys were recorded
    /// have none and can only reach the server on the LAN.
    pub fn is_paired_key(&self, key: &ambra_net::PublicKey) -> bool {
        self.config.read().is_ok_and(|config| {
            config
                .paired_clients
                .iter()
                .any(|c| c.public_key.as_ref() == Some(key))
        })
    }

    fn pairing_open(&self) -> bool {
        self.pairing_window
            .read()
            .is_ok_and(|w| w.is_some_and(|until| Instant::now() < until))
    }

    fn open_pairing_window(&self) {
        if let Ok(mut window) = self.pairing_window.write() {
            *window = Some(Instant::now() + PAIRING_EXPIRES);
        }
    }

    /// The router-forwarded TCP port answers paired devices only, and never pairs.
    pub fn admit_public(self: &Arc<Self>) -> ambra_net::gate::Admit {
        let network = Arc::downgrade(self);
        Arc::new(move |key| network.upgrade().is_some_and(|n| n.is_paired_key(key)))
    }

    /// HyperDHT and Tailcat answer paired devices, plus new ones while the owner is pairing.
    pub fn admit_remote(self: &Arc<Self>) -> ambra_net::gate::Admit {
        let network = Arc::downgrade(self);
        Arc::new(move |key| {
            network
                .upgrade()
                .is_some_and(|n| n.is_paired_key(key) || n.pairing_open())
        })
    }

    pub fn paired_client_id(
        &self,
        token: &str,
        peer_key: Option<ambra_net::PublicKey>,
    ) -> Option<String> {
        // One read lock makes token validity, revocation and identity binding one decision.
        let config = self.config.read().ok()?;
        let client = config.client_for_token(token)?;
        client
            .public_key
            .is_none_or(|key| Some(key) == peer_key)
            .then(|| client.id.clone())
    }

    fn update(
        &self,
        change: impl FnOnce(&mut ServerConfig) -> Result<(), String>,
    ) -> Result<ServerConfig, String> {
        let mut config = self
            .config
            .write()
            .map_err(|_| "Server settings are unavailable")?;
        let mut next = config.clone();
        change(&mut next)?;
        next.save_to(&self.config_path)?;
        *config = next.clone();
        if let Ok(mut sessions) = self.authenticated_sessions.write() {
            sessions.retain(|id, (_, session)| {
                let paired = next.paired_clients.iter().any(|client| &client.id == id);
                if !paired {
                    if let Some(session) = session.upgrade() {
                        session.close();
                    }
                }
                paired
            });
        }
        self.changed.notify_one();
        Ok(next)
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

fn error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({ "error": message.into() }))).into_response()
}

/// Server discovery and enrollment routes, including enrollment before a device has a token.
pub fn public_router<S: Clone + Send + Sync + 'static>(network: SharedNetwork) -> Router<S> {
    Router::new()
        .route("/api/server/info", get(info))
        .route("/api/network/session", get(authenticated_session))
        .route("/api/pair/request", post(request_pairing))
        .route("/api/pair/request/{request_id}", get(pairing_status))
        .route(LOCAL_DESKTOP_PATH, post(enroll_local_desktop))
        .with_state(network)
}

/// Administration routes (see `access::LOCAL_ONLY_PREFIX` for who may call them).
pub fn local_router<S: Clone + Send + Sync + 'static>(network: SharedNetwork) -> Router<S> {
    Router::new()
        .route("/api/local/network", get(network_status))
        .route("/api/local/pairing/qr", get(pairing_payload))
        .route("/api/local/pairing", get(list_pairing))
        .route("/api/local/pairing/approve", post(approve))
        .route("/api/local/pairing/deny", post(deny))
        .route("/api/local/pairing/revoke", post(revoke))
        .route("/api/local/config", get(show_config).post(change_config))
        .route("/api/local/stop", post(stop_server))
        .route("/api/local/update", get(update_status).post(install_update))
        .with_state(network)
}

async fn update_status() -> Response {
    crate::update::check().await.map_or_else(|message| error(StatusCode::BAD_GATEWAY, message), |status| Json(status).into_response())
}

async fn install_update() -> Response {
    crate::update::install_and_restart().await.map_or_else(|message| error(StatusCode::BAD_GATEWAY, message), |status| Json(status).into_response())
}

async fn stop_server() -> Json<serde_json::Value> {
    tokio::spawn(async {
        tokio::time::sleep(Duration::from_millis(150)).await;
        crate::server_process::stop();
    });
    Json(json!({ "stopping": true }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    pub service: &'static str,
    pub id: String,
    pub name: String,
    pub version: &'static str,
    pub port: u16,
    pub on_network: bool,
    pub public_key: ambra_net::PublicKey,
    pub secure_port: Option<u16>,
}

pub fn server_info(network: &Network) -> ServerInfo {
    let config = network
        .config
        .read()
        .map(|config| config.clone())
        .unwrap_or_else(|poisoned| poisoned.into_inner().clone());
    let address = network
        .listening
        .read()
        .ok()
        .and_then(|address| *address)
        .unwrap_or_else(|| config.address());
    ServerInfo {
        service: "ambra",
        id: config.id,
        name: config.name,
        version: VERSION,
        port: address.port(),
        on_network: !address.ip().is_loopback(),
        public_key: network.identity.public_key(),
        secure_port: network
            .secure_listening
            .read()
            .ok()
            .and_then(|a| a.map(|a| a.port())),
    }
}

async fn info(State(network): State<SharedNetwork>) -> Json<ServerInfo> {
    Json(server_info(&network))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairingRequest {
    client_id: String,
    client_name: String,
}

fn valid_client_field(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && value.chars().count() <= max && !value.chars().any(char::is_control)
}

async fn enroll_local_desktop(
    State(network): State<SharedNetwork>,
    remote: Option<Extension<ambra_net::transport::RemotePeer>>,
    Json(request): Json<LocalDesktopRequest>,
) -> Response {
    // The server's private key is readable by its OS account. Noise proves possession of
    // that key, and the socket peer address independently limits enrollment to this machine.
    if !remote.is_some_and(|Extension(peer)| {
        peer.address.ip().to_canonical().is_loopback()
            && peer.public_key == network.identity.public_key()
    }) {
        return error(
            StatusCode::FORBIDDEN,
            "Local desktop enrollment requires the server owner's identity",
        );
    }
    if !valid_client_field(&request.client_id, 64) || !valid_client_field(&request.client_name, 64)
    {
        return error(
            StatusCode::BAD_REQUEST,
            "A client ID and name of at most 64 characters are required",
        );
    }
    let existing_token = request.existing_token.filter(|token| {
        network.config.read().is_ok_and(|config| {
            config.client_for_token(token).is_some_and(|client| {
                client.public_key == Some(request.client_key) && client.id == request.client_id
            })
        })
    });
    let token = match existing_token.map_or_else(
        || {
            grant_device(
                &network,
                &request.client_id,
                request.client_name.trim(),
                Some(request.client_key),
            )
        },
        Ok,
    ) {
        Ok(token) => token,
        Err(response) => return response,
    };
    let info = server_info(&network);
    Json(LocalDesktopReply {
        id: info.id,
        name: info.name,
        token,
    })
    .into_response()
}

fn expire(pending: &mut HashMap<String, PendingPairing>) {
    pending.retain(|_, pairing| pairing.requested.elapsed() < PAIRING_EXPIRES);
}

async fn request_pairing(
    State(network): State<SharedNetwork>,
    axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<SocketAddr>,
    remote: Option<axum::Extension<ambra_net::transport::RemotePeer>>,
    Json(request): Json<PairingRequest>,
) -> Response {
    if !valid_client_field(&request.client_id, 64) || !valid_client_field(&request.client_name, 64)
    {
        return error(
            StatusCode::BAD_REQUEST,
            "A client ID and name of at most 64 characters are required",
        );
    }
    let client_key = remote.map(|remote| remote.0.public_key);
    if client_key.is_none() && !peer.ip().is_loopback() && !crate::access::lan_http_allowed(peer.ip()) {
        return error(
            StatusCode::UPGRADE_REQUIRED,
            "Pair over the native encrypted transport using the server pairing link",
        );
    }
    let mut pending = network.pending.lock().await;
    expire(&mut pending);
    if pending
        .values()
        .any(|p| p.peer == peer.ip().to_string() && p.requested.elapsed() < Duration::from_secs(2))
    {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Wait before requesting another pairing code",
        );
    }
    // A client asking again replaces its earlier request, so retries don't fill the list.
    pending.retain(|_, pairing| {
        pairing.client_id != request.client_id || pairing.client_key != client_key
    });
    if pending.len() >= MAX_PENDING {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many devices are waiting to pair; try again later",
        );
    }
    let code = loop {
        let number = u32::from_le_bytes(random_bytes::<4>()) % 1_000_000;
        let code = format!("{number:06}");
        if !pending.values().any(|pairing| pairing.code == code) {
            break code;
        }
    };
    let request_id = random_hex(16);
    let auto_approve = crate::access::lan_pairing_auto_approved(peer.ip());
    pending.insert(
        request_id.clone(),
        PendingPairing {
            code: code.clone(),
            client_id: request.client_id,
            client_name: request.client_name.trim().to_owned(),
            peer: peer.ip().to_string(),
            requested: Instant::now(),
            token: None,
            denied: false,
            client_key,
        },
    );
    if auto_approve {
        if let Some(pairing) = pending.get_mut(&request_id) {
            if let Err(response) = grant(&network, pairing) {
                return response;
            }
        }
    }
    Json(json!({ "requestId": request_id, "code": code, "expiresInSeconds": PAIRING_EXPIRES.as_secs() })).into_response()
}

async fn pairing_status(
    State(network): State<SharedNetwork>,
    Path(request_id): Path<String>,
    remote: Option<axum::Extension<ambra_net::transport::RemotePeer>>,
) -> Response {
    let mut pending = network.pending.lock().await;
    expire(&mut pending);
    let Some(pairing) = pending.get(&request_id).cloned() else {
        return Json(json!({ "status": "expired" })).into_response();
    };
    if pairing.client_key != remote.map(|r| r.0.public_key) {
        return error(
            StatusCode::FORBIDDEN,
            "Pairing belongs to another encrypted device identity",
        );
    }
    if pairing.denied {
        pending.remove(&request_id);
        return Json(json!({ "status": "denied" })).into_response();
    }
    match pairing.token {
        Some(token) => {
            pending.remove(&request_id);
            Json(json!({ "status": "approved", "token": token, "server": server_info(&network) }))
                .into_response()
        }
        None => Json(json!({ "status": "pending" })).into_response(),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PendingView {
    code: String,
    client_name: String,
    address: String,
    age_seconds: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PairedView {
    id: String,
    name: String,
    paired_at_ms: u64,
}

async fn list_pairing(State(network): State<SharedNetwork>) -> Response {
    let mut pending = network.pending.lock().await;
    expire(&mut pending);
    let mut waiting = pending
        .values()
        .filter(|pairing| pairing.token.is_none() && !pairing.denied)
        .map(|pairing| PendingView {
            code: pairing.code.clone(),
            client_name: pairing.client_name.clone(),
            address: pairing.peer.clone(),
            age_seconds: pairing.requested.elapsed().as_secs(),
        })
        .collect::<Vec<_>>();
    waiting.sort_by_key(|pairing| pairing.age_seconds);
    let paired = network
        .config
        .read()
        .map(|config| {
            config
                .paired_clients
                .iter()
                .map(|client| PairedView {
                    id: client.id.clone(),
                    name: client.name.clone(),
                    paired_at_ms: client.paired_at_ms,
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Json(json!({ "pending": waiting, "paired": paired })).into_response()
}

#[derive(Deserialize)]
struct CodeBody {
    code: String,
}

async fn approve(State(network): State<SharedNetwork>, Json(body): Json<CodeBody>) -> Response {
    let mut pending = network.pending.lock().await;
    expire(&mut pending);
    let code = body.code.trim().replace(['-', ' '], "");
    let Some(pairing) = pending
        .values_mut()
        .find(|pairing| pairing.code == code && pairing.token.is_none() && !pairing.denied)
    else {
        return error(StatusCode::NOT_FOUND, "No device is waiting with that code");
    };
    if let Err(response) = grant(&network, pairing) {
        return response;
    }
    Json(json!({ "paired": pairing.client_name })).into_response()
}

/// Lets the waiting device in: saves it as paired and hands its token to its next status check.
fn grant(network: &SharedNetwork, pairing: &mut PendingPairing) -> Result<(), Response> {
    let token = grant_device(
        network,
        &pairing.client_id,
        &pairing.client_name,
        pairing.client_key,
    )?;
    pairing.token = Some(token);
    Ok(())
}

fn grant_device(
    network: &Network,
    client_id: &str,
    client_name: &str,
    client_key: Option<ambra_net::PublicKey>,
) -> Result<String, Response> {
    let token = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random_bytes::<32>());
    let client = PairedClient {
        id: client_id.to_owned(),
        name: client_name.to_owned(),
        token_sha256: token_hash(&token),
        paired_at_ms: now_ms(),
        public_key: client_key,
    };
    network
        .update(|config| {
            // Pairing again replaces the device's old token.
            config
                .paired_clients
                .retain(|existing| existing.id != client.id);
            config.paired_clients.push(client);
            Ok(())
        })
        .map_err(error_response)?;
    Ok(token)
}

async fn deny(State(network): State<SharedNetwork>, Json(body): Json<CodeBody>) -> Response {
    let mut pending = network.pending.lock().await;
    let code = body.code.trim().replace(['-', ' '], "");
    match pending
        .values_mut()
        .find(|pairing| pairing.code == code && pairing.token.is_none())
    {
        Some(pairing) => {
            pairing.denied = true;
            Json(json!({ "denied": pairing.client_name })).into_response()
        }
        None => error(StatusCode::NOT_FOUND, "No device is waiting with that code"),
    }
}

#[derive(Deserialize)]
struct ClientBody {
    /// The client's ID, or its name when that is unambiguous.
    client: String,
}

async fn revoke(State(network): State<SharedNetwork>, Json(body): Json<ClientBody>) -> Response {
    let wanted = body.client.trim().to_owned();
    let mut removed = None;
    let result = network.update(|config| {
        let matches = config
            .paired_clients
            .iter()
            .filter(|client| client.id == wanted || client.name.eq_ignore_ascii_case(&wanted))
            .map(|client| client.id.clone())
            .collect::<Vec<_>>();
        match matches.as_slice() {
            [] => Err(format!("No paired device is called \"{wanted}\"")),
            [id] => {
                removed = config
                    .paired_clients
                    .iter()
                    .find(|client| &client.id == id)
                    .map(|client| client.name.clone());
                config.paired_clients.retain(|client| &client.id != id);
                Ok(())
            }
            _ => Err(format!(
                "Several devices are called \"{wanted}\". Use the ID shown by `ambra list`."
            )),
        }
    });
    match result {
        Ok(_) => Json(json!({ "revoked": removed })).into_response(),
        Err(message) => error(StatusCode::NOT_FOUND, message),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConfigView {
    version: &'static str,
    id: String,
    name: String,
    bind: String,
    listening: Option<String>,
    discovery: bool,
    p2p: bool,
    pwnat: bool,
    tailcat: bool,
    tailcat_derp_map_url: Option<String>,
    public_endpoint: Option<SocketAddr>,
    paired_clients: usize,
    path: String,
}

fn config_view(network: &Network) -> ConfigView {
    let config = network
        .config
        .read()
        .map(|config| config.clone())
        .unwrap_or_else(|poisoned| poisoned.into_inner().clone());
    let listening = network
        .listening
        .read()
        .ok()
        .and_then(|address| *address);
    view_config(config, listening)
}

fn view_config(config: ServerConfig, listening: Option<SocketAddr>) -> ConfigView {
    ConfigView {
        version: VERSION,
        id: config.id,
        name: config.name,
        bind: config.bind,
        listening: listening.map(|address| address.to_string()),
        discovery: config.discovery,
        p2p: config.p2p,
        pwnat: config.pwnat,
        tailcat: config.tailcat,
        tailcat_derp_map_url: config.tailcat_derp_map_url,
        public_endpoint: config.public_endpoint,
        paired_clients: config.paired_clients.len(),
        path: ServerConfig::path().display().to_string(),
    }
}

pub(crate) fn offline_config(change: Option<ConfigChange>) -> Result<String, String> {
    // A stopped server can be configured before the first start. Holding the same
    // lock as the server prevents this write from racing with startup or shutdown.
    let _lock = crate::server_process::lock().map_err(|error| error.to_string())?;
    let mut config = ServerConfig::load()?;
    if let Some(change) = change {
        change.apply(&mut config)?;
        config.save()?;
    }
    serde_json::to_string(&view_config(config, None)).map_err(|error| error.to_string())
}

async fn show_config(State(network): State<SharedNetwork>) -> Json<ConfigView> {
    Json(config_view(&network))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConfigChange {
    name: Option<String>,
    bind: Option<String>,
    discovery: Option<bool>,
    p2p: Option<bool>,
    pwnat: Option<bool>,
    tailcat: Option<bool>,
    tailcat_derp_map_url: Option<String>,
    #[serde(default, deserialize_with = "endpoint_change")]
    public_endpoint: Option<Option<SocketAddr>>,
}

fn endpoint_change<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<SocketAddr>>, D::Error> {
    Option::<SocketAddr>::deserialize(deserializer).map(Some)
}

impl ConfigChange {
    fn apply(self, config: &mut ServerConfig) -> Result<(), String> {
        let change = self;
        if let Some(name) = &change.name {
            crate::server_config::validate_name(name)?;
            config.name = name.trim().to_owned();
        }
        if let Some(bind) = &change.bind {
            config.bind = crate::server_config::parse_bind(bind)?.to_string();
        }
        if let Some(p2p) = change.p2p {
            config.p2p = p2p;
        }
        if let Some(pwnat) = change.pwnat {
            config.pwnat = pwnat;
        }
        if let Some(tailcat) = change.tailcat {
            config.tailcat = tailcat;
        }
        if let Some(url) = &change.tailcat_derp_map_url {
            config.tailcat_derp_map_url = Some(url.clone());
        }
        if let Some(endpoint) = change.public_endpoint {
            config.public_endpoint = endpoint;
        }
        if let Some(discovery) = change.discovery {
            config.discovery = discovery;
        }
        Ok(())
    }
}

async fn change_config(
    State(network): State<SharedNetwork>,
    Json(change): Json<ConfigChange>,
) -> Response {
    let result = network.update(|config| change.apply(config));
    match result {
        Ok(_) => Json(config_view(&network)).into_response(),
        Err(message) => error(StatusCode::BAD_REQUEST, message),
    }
}

async fn authenticated_session(
    State(network): State<SharedNetwork>,
    caller: axum::Extension<crate::access::Caller>,
) -> Json<serde_json::Value> {
    // Paired devices learn where to reach the server from outside its network.
    let address = caller.0.client_id.as_ref().and_then(|_| {
        network
            .tailcat_state
            .read()
            .ok()
            .and_then(|state| state.address.clone())
    });
    Json(
        json!({ "clientId": caller.0.client_id, "publicEndpoints": network.public_endpoints(), "tailcatAddress": address }),
    )
}

async fn network_status(State(network): State<SharedNetwork>) -> Json<serde_json::Value> {
    let config = network.config.read().unwrap_or_else(|p| p.into_inner());
    let dht = network
        .dht_status
        .read()
        .unwrap_or_else(|p| p.into_inner())
        .clone();
    let pwnat = network
        .pwnat_status
        .read()
        .unwrap_or_else(|p| p.into_inner())
        .clone();
    Json(json!({
        "running": true, "discovery": config.discovery, "p2p": config.p2p, "pwnatEnabled": config.pwnat,
        "publicKey": network.identity.public_key(),
        "listening": *network.listening.read().unwrap_or_else(|p| p.into_inner()),
        "secureListening": *network.secure_listening.read().unwrap_or_else(|p| p.into_inner()),
        "hyperdht": dht, "portMapping": *network.port_mapping.read().unwrap_or_else(|p| p.into_inner()), "pwnat": ambra_net::pwnat::capability(),
        "tcpPunch": *network.tcp_punch_status.read().unwrap_or_else(|p| p.into_inner()),
        "tailcatEnabled": config.tailcat,
        "tailcat": network.tailcat_state.read().unwrap_or_else(|p| p.into_inner()).status,
        "pwnatStatus": pwnat,
        "pwnatError": pwnat.error,
        "lanError": *network.lan_error.read().unwrap_or_else(|p| p.into_inner()),
        "discoveryError": *network.discovery_error.read().unwrap_or_else(|p| p.into_inner()),
        "firewall": crate::firewall::status(),
        "pairedDevices": config.paired_clients.len(),
        "authenticatedConnectedDevices": network.authenticated_sessions.read().map(|sessions| sessions.iter().filter(|(id, sessions)| config.paired_clients.iter().any(|c| &c.id == *id) && sessions.1.upgrade().is_some_and(|session| !session.is_closed())).count()).unwrap_or(0),
        "nativeDataRelay": false,
        "tailcatRelayCapable": true,
    }))
}

async fn pairing_payload(State(network): State<SharedNetwork>) -> Response {
    let info = server_info(&network);
    if !info.on_network {
        return error(
            StatusCode::BAD_REQUEST,
            "Enable LAN sharing before pairing another device",
        );
    }
    network.open_pairing_window();
    let config = network.config.read().unwrap_or_else(|p| p.into_inner());
    let payload = ambra_net::pairing::PairingPayload {
        version: 1,
        public_key: info.public_key,
        name: info.name,
        local_addresses: info
            .secure_port
            .map(ambra_net::lan::direct_addresses)
            .unwrap_or_default(),
        public_endpoint: config.public_endpoint.or_else(|| {
            network
                .pwnat_status
                .read()
                .ok()
                .and_then(|s| s.public_endpoint)
        }),
        public_tcp: network.public_endpoints(),
    };
    match payload.encode() {
        Ok(link) => {
            let svg = qrcode::QrCode::new(link.as_bytes())
                .map(|code| {
                    code.render::<qrcode::render::svg::Color>()
                        .min_dimensions(256, 256)
                        .build()
                })
                .ok();
            Json(json!({ "payload": link, "publicKey": payload.public_key, "svg": svg }))
                .into_response()
        }
        Err(error) => error_response(error.to_string()),
    }
}
fn error_response(message: String) -> Response {
    error(StatusCode::INTERNAL_SERVER_ERROR, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn desktop_enrollment_requires_the_owner_over_encrypted_loopback() {
        use axum::{body::Body, extract::ConnectInfo, http::Request, middleware};
        use tower::ServiceExt;

        let directory = tempfile::tempdir().unwrap();
        let mut network = Network::new(ServerConfig::load_default_for_tests());
        Arc::get_mut(&mut network).unwrap().config_path = directory.path().join("server.json");
        let desktop = ambra_net::Identity::generate().unwrap();
        let paired_device = ambra_net::Identity::generate().unwrap();
        let owner = network.identity.clone();
        let mut request = LocalDesktopRequest {
            client_id: "desktop".into(),
            client_name: "Desktop".into(),
            client_key: desktop.public_key(),
            existing_token: None,
        };
        network
            .config
            .write()
            .unwrap()
            .paired_clients
            .push(PairedClient {
                id: "remote".into(),
                name: "Paired remote".into(),
                token_sha256: token_hash("existing"),
                paired_at_ms: 0,
                public_key: Some(paired_device.public_key()),
            });
        let app = public_router::<()>(network.clone()).layer(middleware::from_fn_with_state(
            crate::access::AccessPolicy::from_env(network.clone()),
            crate::access::enforce,
        ));
        let make_request = |address: SocketAddr, key| {
            let mut call = Request::post(LOCAL_DESKTOP_PATH)
                .header("host", "localhost")
                .header("content-type", "application/json")
                .header(ambra_net::API_VERSION_HEADER, ambra_net::API_VERSION)
                .header("authorization", "Bearer existing")
                .body(Body::from(serde_json::to_vec(&request).unwrap()))
                .unwrap();
            call.extensions_mut().insert(ConnectInfo(address));
            if let Some(public_key) = key {
                call.extensions_mut()
                    .insert(ambra_net::transport::RemotePeer {
                        public_key,
                        address,
                        session: Default::default(),
                    });
            }
            call
        };
        let loopback = "127.0.0.1:1234".parse().unwrap();
        let lan = "192.168.1.20:1234".parse().unwrap();
        for (address, key) in [
            (loopback, None),
            (loopback, Some(paired_device.public_key())),
            (lan, Some(owner.public_key())),
        ] {
            let response = app
                .clone()
                .oneshot(make_request(address, key))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
        }

        let listener = ambra_net::lan::bind("127.0.0.1:0".parse().unwrap())
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        let cancel = tokio_util::sync::CancellationToken::new();
        let server = tokio::spawn(ambra_net::lan::serve(
            listener,
            owner.clone(),
            app,
            network.admit_public(),
            cancel.clone(),
        ));
        let reply = ambra_net::pairing::enroll_local_desktop(address, &owner, &request)
            .await
            .unwrap();
        assert_eq!(reply.id, server_info(&network).id);
        assert_eq!(
            network
                .paired_client_id(&reply.token, Some(desktop.public_key()))
                .as_deref(),
            Some("desktop")
        );
        assert!(
            network
                .paired_client_id(&reply.token, Some(owner.public_key()))
                .is_none()
        );
        let saved: ServerConfig =
            serde_json::from_slice(&std::fs::read(&network.config_path).unwrap()).unwrap();
        assert_eq!(
            saved.client_for_token(&reply.token).unwrap().public_key,
            Some(desktop.public_key())
        );
        request.existing_token = Some(reply.token.clone());
        let reconnect = ambra_net::pairing::enroll_local_desktop(address, &owner, &request)
            .await
            .unwrap();
        assert_eq!(reconnect.token, reply.token);
        assert!(network.pending.lock().await.is_empty());
        cancel.cancel();
        server.await.unwrap().unwrap();
    }

    #[test]
    fn internet_paths_admit_paired_keys_and_dht_pairing_only_while_open() {
        let device = ambra_net::Identity::generate().unwrap().public_key();
        let stranger = ambra_net::Identity::generate().unwrap().public_key();
        let mut config = ServerConfig::load_default_for_tests();
        config.paired_clients.push(PairedClient {
            id: "phone".into(),
            name: "Phone".into(),
            token_sha256: String::new(),
            paired_at_ms: 0,
            public_key: Some(device),
        });
        config.paired_clients.push(PairedClient {
            id: "legacy".into(),
            name: "Legacy".into(),
            token_sha256: String::new(),
            paired_at_ms: 0,
            public_key: None,
        });
        let network = Network::new(config);
        let (public, remote) = (network.admit_public(), network.admit_remote());
        assert!(public(&device) && remote(&device));
        assert!(!public(&stranger) && !remote(&stranger));
        network.open_pairing_window();
        assert!(remote(&stranger), "owner opened pairing");
        assert!(!public(&stranger), "the forwarded port never pairs");
        *network.pairing_window.write().unwrap() = Some(Instant::now() - Duration::from_secs(1));
        assert!(!remote(&stranger), "window closed");
    }
    #[test]
    fn endpoint_cli_field_and_optional_pwnat_are_deserialized() {
        let change: ConfigChange =
            serde_json::from_value(json!({ "publicEndpoint": "8.8.8.8:38149", "pwnat": true }))
                .unwrap();
        assert_eq!(
            change.public_endpoint.unwrap().unwrap().to_string(),
            "8.8.8.8:38149"
        );
        assert_eq!(change.pwnat, Some(true));
        let clear: ConfigChange =
            serde_json::from_value(json!({ "publicEndpoint": null })).unwrap();
        assert_eq!(clear.public_endpoint, Some(None));
        let absent: ConfigChange = serde_json::from_value(json!({})).unwrap();
        assert_eq!(absent.public_endpoint, None);
    }
    #[tokio::test]
    async fn enrollment_polling_requires_the_same_key_and_expiry_removes_the_request() {
        let network = Network::new(ServerConfig::load_default_for_tests());
        let key = ambra_net::Identity::generate().unwrap().public_key();
        network.pending.lock().await.insert(
            "handle".into(),
            PendingPairing {
                code: "123456".into(),
                client_id: "client".into(),
                client_name: "Device".into(),
                peer: "test".into(),
                requested: Instant::now(),
                token: None,
                denied: false,
                client_key: Some(key),
            },
        );
        let peer = |key| {
            Some(axum::Extension(ambra_net::transport::RemotePeer {
                public_key: key,
                address: "127.0.0.1:1".parse().unwrap(),
                session: Arc::new(ambra_net::transport::Session::default()),
            }))
        };
        let stranger = ambra_net::Identity::generate().unwrap().public_key();
        assert_eq!(
            pairing_status(
                State(network.clone()),
                Path("handle".into()),
                peer(stranger)
            )
            .await
            .status(),
            StatusCode::FORBIDDEN
        );
        assert!(network.pending.lock().await.contains_key("handle"));
        network
            .pending
            .lock()
            .await
            .get_mut("handle")
            .unwrap()
            .requested = Instant::now() - PAIRING_EXPIRES;
        let response =
            pairing_status(State(network.clone()), Path("handle".into()), peer(key)).await;
        let bytes = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap()["status"],
            "expired"
        );
        assert!(network.pending.lock().await.is_empty());
    }
}
