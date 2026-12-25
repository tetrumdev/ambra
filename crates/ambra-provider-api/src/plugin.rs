//! The plugin's side: serve a [`Provider`] to the server that started this process.
use crate::{
    API, ApiVersion, Error, ErrorCode, Provider, ProviderId, Result,
    connect::{Command, SessionPlayback, Status},
    live::LiveStatus,
    loudness::LOUDNESS_HEADER,
    methods::{Account, ConnectSnapshot, Quality, dispatch},
    range, transport,
};
use axum::{
    Router,
    body::{Body, Bytes},
    extract::{Path, Query, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use std::{env, sync::Arc, time::Duration};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub const SOCKET: &str = "AMBRA_PLUGIN_SOCKET";
pub const TOKEN: &str = "AMBRA_PLUGIN_TOKEN";
pub const HOST_SOCKET: &str = "AMBRA_HOST_SOCKET";
/// 40 hex digits that name this server to the service, the same after every restart.
pub const DEVICE_ID: &str = "AMBRA_PLUGIN_DEVICE_ID";
/// Which paired app an extension or live request came from; absent for the server's computer.
pub const CLIENT_HEADER: &str = "x-ambra-client";
/// URL-encoded: a label may hold more than a header can.
pub const QUALITY_HEADER: &str = "x-ambra-quality";
pub const CONTAINER_HEADER: &str = "x-ambra-container";
/// The largest control call: a playlist cover, Base64-encoded, with room to spare.
const BODY_LIMIT: usize = 4 * 1024 * 1024;
const SHUTDOWN_LIMIT: Duration = Duration::from_secs(5);

/// The one line a plugin prints once it can be called.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hello {
    pub ambra_plugin: u32,
    pub id: ProviderId,
    pub version: String,
    pub api: ApiVersion,
}

/// Serves `provider` until the server closes this process's input, which it also does by exiting.
pub async fn run<P: Provider>(id: ProviderId, version: &str, provider: Arc<P>) -> std::io::Result<()> {
    // `ambra <provider> …` runs this program with `cli`; a provider with commands of its own handles
    // that before it gets here.
    if env::args().nth(1).as_deref() == Some("cli") {
        eprintln!("This provider has no commands of its own. `ambra providers` manages it.");
        std::process::exit(2);
    }
    let setting = |name: &str| {
        env::var(name).map_err(|_| std::io::Error::other(format!("{name} is not set. Ambra Server starts this program; it isn't run by hand.")))
    };
    let listener = transport::listen(&setting(SOCKET)?)?;
    let app = router(provider.clone(), setting(TOKEN)?);
    let hello = Hello { ambra_plugin: 1, id, version: version.to_owned(), api: API };
    let mut line = serde_json::to_vec(&hello)?;
    line.push(b'\n');
    let mut stdout = tokio::io::stdout();
    stdout.write_all(&line).await?;
    stdout.flush().await?;
    let server_gone = async {
        let mut stdin = tokio::io::stdin();
        let mut ignored = [0_u8; 64];
        while matches!(stdin.read(&mut ignored).await, Ok(count) if count > 0) {}
    };
    tokio::select! {
        result = async { axum::serve(listener, app).await } => result?,
        () = server_gone => {}
    }
    let _ = tokio::time::timeout(SHUTDOWN_LIMIT, provider.shutdown()).await;
    Ok(())
}

/// Every route of the protocol. Public so tests can serve a provider without a process.
pub fn router<P: Provider>(provider: Arc<P>, token: String) -> Router {
    let extensions = provider.routes();
    Router::new()
        .route("/v1/call/{method}", post(call::<P>))
        .route("/v1/audio/{track_id}", get(audio::<P>))
        .route("/v1/live/{stream_id}", get(live::<P>))
        .with_state(provider)
        .nest("/v1/ext", extensions)
        .layer(axum::extract::DefaultBodyLimit::max(BODY_LIMIT))
        .layer(middleware::from_fn_with_state(Arc::<str>::from(token), authorize))
}

/// The server's end of [`Host`], for the one plugin that knows `token`.
pub fn host_router<S: Clone + Send + Sync + 'static>(routes: Router<S>, state: S, token: String) -> Router {
    routes.with_state(state).layer(middleware::from_fn_with_state(Arc::<str>::from(token), authorize))
}

/// Serves `app` on `address`, for tests and for the server's own host socket.
pub async fn serve(address: &str, app: Router) -> std::io::Result<()> {
    axum::serve(transport::listen(address)?, app).await
}

pub fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers.get(header::AUTHORIZATION)?.to_str().ok()?.strip_prefix("Bearer ")
}

async fn authorize(State(token): State<Arc<str>>, request: Request, next: Next) -> Response {
    if bearer(request.headers()).is_some_and(|given| transport::same_token(given.as_bytes(), token.as_bytes())) {
        next.run(request).await
    } else {
        StatusCode::UNAUTHORIZED.into_response()
    }
}

async fn call<P: Provider>(State(provider): State<Arc<P>>, Path(method): Path<String>, body: Bytes) -> Response {
    match dispatch(provider.as_ref(), &method, &body).await {
        Ok(json) => ([(header::CONTENT_TYPE, "application/json")], json).into_response(),
        Err(error) => error.into_response(),
    }
}

#[derive(Deserialize)]
struct AudioQuery {
    quality: Option<Quality>,
}

async fn audio<P: Provider>(
    State(provider): State<Arc<P>>, Path(track_id): Path<String>, Query(query): Query<AudioQuery>, headers: HeaderMap,
) -> Result<Response> {
    let audio = provider.open_audio(track_id, query.quality).await?;
    let wanted = headers.get(header::RANGE).map(|value| value.to_str().unwrap_or("invalid"));
    let (start, last, partial) = range::requested(wanted, audio.length)?;
    // The player reads the loudness from its opening request.
    let loudness = if start == 0 { audio.loudness.await } else { Default::default() };
    let mut response = Response::builder()
        .status(if partial { StatusCode::PARTIAL_CONTENT } else { StatusCode::OK })
        .header(header::CONTENT_TYPE, audio.mime_type)
        .header(header::CONTENT_LENGTH, last - start + 1)
        .header(header::ACCEPT_RANGES, "bytes")
        .body(Body::from_stream((audio.read)(start..last + 1)))
        .map_err(|error| Error::new(ErrorCode::Internal, error.to_string()))?;
    let headers = response.headers_mut();
    if partial && let Ok(value) = HeaderValue::from_str(&format!("bytes {start}-{last}/{}", audio.length)) {
        headers.insert(header::CONTENT_RANGE, value);
    }
    for (name, value) in [(QUALITY_HEADER, audio.quality.map(|label| urlencoding::encode(&label).into_owned())), (CONTAINER_HEADER, audio.container)] {
        if let Some(value) = value.and_then(|value| HeaderValue::from_str(&value).ok()) {
            headers.insert(name, value);
        }
    }
    loudness.insert_into(headers);
    debug_assert!(!headers.contains_key(LOUDNESS_HEADER) || start == 0);
    Ok(response)
}

#[derive(Deserialize)]
struct LiveQuery {
    #[serde(default)]
    compressed: bool,
}

async fn live<P: Provider>(
    State(provider): State<Arc<P>>, Path(stream_id): Path<String>, Query(query): Query<LiveQuery>, headers: HeaderMap,
) -> Result<Response> {
    let client = headers.get(CLIENT_HEADER).and_then(|value| value.to_str().ok()).map(str::to_owned);
    Ok(Body::from_stream(provider.open_live(stream_id, client, query.compressed).await?).into_response())
}

/// What a plugin tells the server without being asked. Each carries the whole new state.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "event", content = "data", rename_all = "camelCase")]
pub enum Event {
    Account(Account),
    Connect(Box<ConnectSnapshot>),
    Live(LiveStatus),
    /// Something a newer plugin sends; ignored.
    #[serde(other)]
    Unknown,
}

/// The server's own playback at the moment another device is about to take over from it.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Handoff {
    /// Names this moment in later calls; the server refuses them once playback has moved on.
    pub token: String,
    /// The song playing now, as the apps save it; none when nothing plays.
    pub current: Option<serde_json::Value>,
}

/// Calls from the plugin to the server that started it.
#[derive(Clone)]
pub struct Host {
    http: reqwest::Client,
    token: String,
}

impl Host {
    pub fn from_env() -> std::io::Result<Self> {
        let setting = |name: &str| env::var(name).map_err(|_| std::io::Error::other(format!("{name} is not set")));
        Self::new(&setting(HOST_SOCKET)?, setting(TOKEN)?)
    }

    pub fn new(socket: &str, token: String) -> std::io::Result<Self> {
        Ok(Self { http: transport::client(socket).map_err(std::io::Error::other)?, token })
    }

    async fn post<T: serde::de::DeserializeOwned>(&self, path: &str, body: &impl Serialize) -> Result<T> {
        let request = self.http.post(format!("http://host/v1/host/{path}")).timeout(Duration::from_secs(30));
        crate::host::answer(request.bearer_auth(&self.token).json(body).send().await).await
    }

    /// Events are snapshots, so one that couldn't be delivered is replaced by the next.
    pub async fn send(&self, event: Event) -> Result<()> {
        self.post("event", &event).await
    }
    pub async fn connect_handoff(&self) -> Result<Handoff> {
        self.post("connect/handoff", &()).await
    }
    /// The position now, in milliseconds; none when playback moved on since the handoff.
    pub async fn connect_position(&self, handoff: &Handoff) -> Result<Option<u32>> {
        self.post("connect/position", &handoff.token).await
    }
    /// The other device plays now: pause the server's own song and show the remote one.
    pub async fn connect_enter(&self, handoff: &Handoff) -> Result<()> {
        self.post("connect/enter", &handoff.token).await
    }
    /// Give the session back to the server's own queue.
    pub async fn connect_leave(&self) -> Result<()> {
        self.post("connect/leave", &()).await
    }
}

impl ConnectSnapshot {
    pub fn new(status: Status, session: SessionPlayback) -> Self {
        Self { status, session }
    }
}

/// Whether `command` needs a device to be playing already.
pub fn needs_linked_session(command: &Command) -> bool {
    !matches!(command, Command::Transfer { .. } | Command::Disconnect)
}
