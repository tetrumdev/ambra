//! Audio outputs attached to the server. Apps report their devices and engine status,
//! then execute the core's commands. Other apps may inspect and configure outputs;
//! transport commands go through the core so there is only one playback state.

use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc, Mutex as SyncMutex, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use axum::{
    Extension, Json, Router,
    extract::{Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{Mutex, Notify, oneshot};

use crate::access::Caller;

/// An endpoint that hasn't reported for this long is offline.
const OFFLINE_AFTER: Duration = Duration::from_secs(8);
/// How long an offline output keeps its song. An output that comes back later with the same
/// song still playing keeps it (`session.rs` restores its load instead of starting it again).
#[cfg(not(test))]
pub(crate) const RECONNECT_GRACE: Duration = Duration::from_secs(90);
#[cfg(test)]
pub(crate) const RECONNECT_GRACE: Duration = Duration::from_secs(12);
/// How long an output's report timings are compared, to tell a delayed report from a prompt one.
const CLOCK_SAMPLES_FOR: Duration = Duration::from_secs(60);
/// A report seemingly held up longer than this means the output's clock jumped (it slept).
const MAX_REPORT_DELAY: Duration = Duration::from_secs(10);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_WAIT_SECONDS: u64 = 30;
const MAX_QUEUED: usize = 64;
/// What another device may ask an endpoint to do; anything else is refused here and there.
pub const COMMANDS: &[&str] = &[
    "native_audio_settings",
    "set_output_settings",
    "native_audio_volume",
    // A stage's target loudness, set on each computer it plays on.
    "set_loudness_target",
    // Only prepares a song another device is about to ask for, so it starts as fast there as
    // it would if that device were the output.
    "warm_native_audio",
];

/// Where one more of a computer's outputs is reached, beside the one its app plays itself:
/// the app runs a player of its own for each such output (`satellite` in the command's arguments,
/// `satellites` in its reports).
pub fn output_address(endpoint_id: &str, device_id: &str) -> String {
    format!("{endpoint_id}\n{device_id}")
}

/// The computer an address is on, and the output, for one reached through `output_address`.
pub fn split_address(address: &str) -> (&str, Option<&str>) {
    match address.split_once('\n') {
        Some((endpoint, device)) => (endpoint, Some(device)),
        None => (address, None),
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct QueuedCommand {
    id: u64,
    command: String,
    args: Value,
}

struct Endpoint {
    name: String,
    instance_id: Option<String>,
    departed: bool,
    devices: Value,
    selected_device_id: Value,
    status: Value,
    status_at: Instant,
    /// When the output sampled `status`: its arrival, less the trip the output measured and
    /// however long this report was held up beyond the quickest recent one.
    status_sampled_at: Instant,
    /// Recent arrivals, each with this server's time less the output's at sampling (ms).
    clock_samples: VecDeque<(Instant, f64)>,
    seen: Instant,
    /// When the app there last came online: opened, restarted, or back after being out of reach.
    arrived: Instant,
    queue: VecDeque<QueuedCommand>,
    work: Arc<Notify>,
}

#[derive(Default)]
pub struct Endpoints {
    endpoints: Mutex<HashMap<String, Endpoint>>,
    waiting: SyncMutex<HashMap<u64, WaitingCommand>>,
    next_id: AtomicU64,
    /// Signalled by every playback report, so the core acts on it at once.
    reported: Notify,
    /// Hears every playback report as it arrives, even while the core waits on the output.
    on_report: OnceLock<ReportHook>,
}

/// The endpoint, its report, its instance and when the report was sampled.
pub type ReportHook = Box<dyn Fn(&str, &Value, &Option<String>, Instant) + Send + Sync>;

struct WaitingCommand {
    endpoint_id: String,
    reply: oneshot::Sender<Result<Value, String>>,
}

/// Removing a dropped waiter is synchronous, including cancellation while an
/// output is preparing audio. Late results are ignored by their unique ID.
struct PendingCall<'a> { endpoints: &'a Endpoints, id: u64 }
impl Drop for PendingCall<'_> {
    fn drop(&mut self) {
        self.endpoints.waiting.lock().unwrap_or_else(|p| p.into_inner()).remove(&self.id);
    }
}

type Shared = Arc<Endpoints>;

pub fn router<S: Clone + Send + Sync + 'static>(endpoints: Shared) -> Router<S> {
    Router::new()
        .route("/api/endpoints", get(list))
        .route("/api/endpoints/{endpoint_id}/presence", post(presence))
        .route("/api/endpoints/{endpoint_id}/departure", post(departure))
        .route("/api/endpoints/{endpoint_id}/commands", get(collect))
        .route("/api/endpoints/{endpoint_id}/results", post(result))
        .route("/api/endpoints/{endpoint_id}/command", post(command))
        .with_state(endpoints)
}

fn error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({ "error": message.into() }))).into_response()
}

/// Only the device paired under an endpoint's ID may speak for it; the server machine itself
/// is trusted. Otherwise any paired device could take another's commands or forge its reports.
fn speaks_for(caller: &Caller, endpoint_id: &str) -> bool {
    caller.client_id.as_deref().is_none_or(|client_id| client_id == endpoint_id)
}

fn not_this_device() -> Response {
    error(StatusCode::FORBIDDEN, "Only that device can report for itself")
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EndpointView {
    id: String,
    name: String,
    devices: Value,
    available_devices: Value,
    selected_device_id: Value,
    status: Value,
}

async fn list(State(endpoints): State<Shared>) -> Json<Vec<EndpointView>> {
    let mut endpoints = endpoints.endpoints.lock().await;
    endpoints.retain(|_, endpoint| endpoint.seen.elapsed() < RECONNECT_GRACE.max(OFFLINE_AFTER * 4));
    let mut online = endpoints
        .iter()
        .filter(|(_, endpoint)| endpoint.online())
        .map(|(id, endpoint)| EndpointView {
            id: id.clone(),
            name: endpoint.name.clone(),
            devices: Value::Array(endpoint.devices.as_array().into_iter().flatten()
                .filter(|device| device["enabled"] != false).cloned().collect()),
            available_devices: endpoint.devices.clone(),
            selected_device_id: endpoint.selected_device_id.clone(),
            status: endpoint.status.clone(),
        })
        .collect::<Vec<_>>();
    online.sort_by(|a, b| a.name.cmp(&b.name));
    Json(online)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Presence {
    name: String,
    /// Changes when the output app restarts, even if its persistent device ID is unchanged.
    instance_id: Option<String>,
    /// Sent when they change or every few seconds; kept from the last report otherwise.
    devices: Option<Value>,
    selected_device_id: Option<Value>,
    status: Option<Value>,
    /// The output's estimate of how long a report takes to reach the server.
    latency_ms: Option<f64>,
    /// When the output read `status`, on its own clock that only moves forward.
    sampled_at_ms: Option<f64>,
}

impl Endpoint {
    fn online(&self) -> bool {
        !self.departed && self.seen.elapsed() < OFFLINE_AFTER
    }

    /// How much longer than usual a report sampled at `sampled_ms`, on the output's clock, took
    /// to arrive. The quickest recent report shows the clocks' difference plus the shortest trip;
    /// anything slower was held up on the way, and its status was true that much earlier.
    fn report_delay(&mut self, arrived: Instant, sampled_ms: f64) -> Duration {
        static EPOCH: OnceLock<Instant> = OnceLock::new();
        let difference = arrived.duration_since(*EPOCH.get_or_init(Instant::now)).as_secs_f64() * 1000.0 - sampled_ms;
        self.clock_samples.retain(|(at, _)| arrived.duration_since(*at) < CLOCK_SAMPLES_FOR);
        let quickest = self.clock_samples.iter().map(|(_, difference)| *difference).fold(difference, f64::min);
        let delay = Duration::from_secs_f64(((difference - quickest) / 1000.0).max(0.0));
        if delay > MAX_REPORT_DELAY {
            self.clock_samples.clear();
            self.clock_samples.push_back((arrived, difference));
            return Duration::ZERO;
        }
        self.clock_samples.push_back((arrived, difference));
        delay
    }
}

async fn presence(State(shared): State<Shared>, Extension(caller): Extension<Caller>, Path(endpoint_id): Path<String>, Json(report): Json<Presence>) -> Response {
    if !speaks_for(&caller, &endpoint_id) {
        return not_this_device();
    }
    if !valid_id(&endpoint_id) || report.name.trim().is_empty() || report.name.chars().count() > 64 {
        return error(StatusCode::BAD_REQUEST, "An endpoint needs an ID and a name");
    }
    let mut endpoints = shared.endpoints.lock().await;
    let endpoint = endpoints.entry(endpoint_id.clone()).or_insert_with(|| Endpoint {
        name: String::new(),
        instance_id: None,
        departed: false,
        devices: json!([]),
        selected_device_id: Value::Null,
        status: Value::Null,
        status_at: Instant::now(),
        status_sampled_at: Instant::now(),
        clock_samples: VecDeque::new(),
        seen: Instant::now(),
        arrived: Instant::now(),
        queue: VecDeque::new(),
        work: Arc::new(Notify::new()),
    });
    if endpoint.departed && (report.instance_id.is_none() || report.instance_id == endpoint.instance_id) {
        return error(StatusCode::CONFLICT, "This output instance has departed");
    }
    if !endpoint.online() { endpoint.arrived = Instant::now(); }
    endpoint.departed = false;
    endpoint.name = report.name.trim().to_owned();
    if let Some(instance) = report.instance_id {
        if endpoint.instance_id.as_ref().is_some_and(|previous| previous != &instance) {
            endpoint.arrived = Instant::now();
            endpoint.queue.clear();
            endpoint.clock_samples.clear();
            shared.waiting.lock().unwrap_or_else(|p| p.into_inner()).retain(|_, waiting| waiting.endpoint_id != endpoint_id);
        }
        endpoint.instance_id = Some(instance);
    }
    endpoint.seen = Instant::now();
    if let Some(devices) = report.devices.filter(Value::is_array) {
        endpoint.devices = devices;
    }
    if let Some(selected) = report.selected_device_id {
        endpoint.selected_device_id = selected;
    }
    if let Some(status) = report.status {
        let now = Instant::now();
        // Beyond a second it's a stalled request, not the network's usual delay.
        let latency = report.latency_ms.filter(|ms| ms.is_finite()).map_or(0.0, |ms| ms.clamp(0.0, 1000.0));
        let held = report.sampled_at_ms.filter(|ms| ms.is_finite()).map_or(Duration::ZERO, |ms| endpoint.report_delay(now, ms));
        let sampled_at = now.checked_sub(Duration::from_secs_f64(latency / 1000.0) + held).unwrap_or(now);
        // TEMPORARY diagnostics: every output's position report, as the core will read it.
        crate::diagnostics::record("server", "report", serde_json::json!({
            "endpoint": endpoint_id, "name": endpoint.name, "status": status,
            "networkLatencyMs": latency, "heldMs": held.as_secs_f64() * 1000.0,
            "sampledMsAgo": now.duration_since(sampled_at).as_secs_f64() * 1000.0,
        }));
        endpoint.status = status.clone();
        endpoint.status_at = now;
        endpoint.status_sampled_at = sampled_at;
        let instance = endpoint.instance_id.clone();
        drop(endpoints);
        if let Some(hook) = shared.on_report.get() { hook(&endpoint_id, &status, &instance, sampled_at); }
        shared.reported.notify_one();
    }
    Json(json!({})).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Departure {
    instance_id: String,
}

async fn departure(State(shared): State<Shared>, Extension(caller): Extension<Caller>, Path(endpoint_id): Path<String>, Json(report): Json<Departure>) -> Response {
    if !speaks_for(&caller, &endpoint_id) {
        return not_this_device();
    }
    let mut endpoints = shared.endpoints.lock().await;
    if let Some(endpoint) = endpoints.get_mut(&endpoint_id)
        && endpoint.instance_id.as_deref() == Some(report.instance_id.as_str())
    {
        endpoint.departed = true;
        endpoint.queue.clear();
        shared.waiting.lock().unwrap_or_else(|p| p.into_inner()).retain(|_, waiting| waiting.endpoint_id != endpoint_id);
        endpoint.work.notify_waiters();
        shared.reported.notify_one();
    }
    Json(json!({})).into_response()
}

#[derive(Deserialize)]
struct CollectQuery {
    wait: Option<u64>,
}

/// The endpoint's queued commands, waiting up to `wait` seconds for one to arrive.
async fn collect(State(shared): State<Shared>, Extension(caller): Extension<Caller>, Path(endpoint_id): Path<String>, Query(query): Query<CollectQuery>) -> Response {
    if !speaks_for(&caller, &endpoint_id) {
        return not_this_device();
    }
    let deadline = Instant::now() + Duration::from_secs(query.wait.unwrap_or(0).min(MAX_WAIT_SECONDS));
    loop {
        let work = {
            let mut endpoints = shared.endpoints.lock().await;
            let Some(endpoint) = endpoints.get_mut(&endpoint_id) else {
                return error(StatusCode::NOT_FOUND, "Report presence before collecting commands");
            };
            if !endpoint.online() {
                return error(StatusCode::SERVICE_UNAVAILABLE, "That device is offline");
            }
            endpoint.queue.retain(|command| shared.waiting.lock().unwrap_or_else(|p| p.into_inner()).contains_key(&command.id));
            if !endpoint.queue.is_empty() {
                return Json(endpoint.queue.drain(..).collect::<Vec<_>>()).into_response();
            }
            endpoint.work.clone()
        };
        let Some(remaining) = deadline.checked_duration_since(Instant::now()).filter(|left| !left.is_zero()) else {
            return Json(Vec::<QueuedCommand>::new()).into_response();
        };
        let _ = tokio::time::timeout(remaining, work.notified()).await;
    }
}

#[derive(Deserialize)]
struct CommandResult {
    id: u64,
    ok: bool,
    #[serde(default)]
    value: Value,
    error: Option<String>,
}

async fn result(State(endpoints): State<Shared>, Extension(caller): Extension<Caller>, Path(endpoint_id): Path<String>, Json(result): Json<CommandResult>) -> Response {
    if !speaks_for(&caller, &endpoint_id) {
        return not_this_device();
    }
    let waiter = {
        let mut waiting = endpoints.waiting.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        // An answer counts only from the endpoint the command was sent to.
        let addressed = waiting.get(&result.id).is_some_and(|waiter| waiter.endpoint_id == endpoint_id);
        if addressed { waiting.remove(&result.id) } else { None }
    };
    if let Some(waiter) = waiter {
        let _ = waiter.reply.send(if result.ok {
            Ok(result.value)
        } else {
            Err(result.error.unwrap_or_else(|| "The device couldn't do that".into()))
        });
    }
    Json(json!({})).into_response()
}

#[derive(Deserialize)]
struct CommandRequest {
    command: String,
    #[serde(default)]
    args: Value,
}

async fn command(State(endpoints): State<Shared>, Path(endpoint_id): Path<String>, Json(request): Json<CommandRequest>) -> Response {
    if request.command == "native_audio_status" {
        let endpoints = endpoints.endpoints.lock().await;
        return match endpoints.get(&endpoint_id).filter(|endpoint| endpoint.online()) {
            Some(endpoint) if !endpoint.status.is_null() => Json(endpoint.status.clone()).into_response(),
            Some(_) => error(StatusCode::SERVICE_UNAVAILABLE, "That device hasn't reported its playback yet"),
            None => error(StatusCode::SERVICE_UNAVAILABLE, "That device is offline"),
        };
    }
    if !COMMANDS.contains(&request.command.as_str()) {
        return error(StatusCode::BAD_REQUEST, "Other devices can't be asked to do that");
    }
    let (reply, answer) = oneshot::channel();
    // The waiter is registered first, so an answer can't arrive before anyone listens for it.
    let id = next_id(&endpoints);
    let _pending = PendingCall { endpoints: &endpoints, id };
    endpoints.waiting.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(id, WaitingCommand { endpoint_id: endpoint_id.clone(), reply });
    if let Err(response) = enqueue(&endpoints, &endpoint_id, id, &request.command, request.args).await {
        endpoints.waiting.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&id);
        return response;
    }
    match tokio::time::timeout(COMMAND_TIMEOUT, answer).await {
        Ok(Ok(Ok(value))) => Json(value).into_response(),
        Ok(Ok(Err(message))) => error(StatusCode::BAD_GATEWAY, message),
        _ => {
            endpoints.waiting.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&id);
            error(StatusCode::GATEWAY_TIMEOUT, "That device didn't answer in time")
        }
    }
}

impl Endpoints {
    /// Runs `hook` on every playback report from now on; only the first hook is kept.
    pub fn on_report(&self, hook: ReportHook) {
        let _ = self.on_report.set(hook);
    }

    /// Resolves at the next playback report (or at once, if one came since the last wait).
    pub async fn reported(&self) {
        self.reported.notified().await;
    }

    /// Runs a command on an endpoint for the server itself, and waits for its answer. An
    /// `output_address` runs it on that output's own player there.
    pub async fn call(&self, address: &str, command: &str, mut args: Value) -> Result<Value, String> {
        let (endpoint_id, device) = split_address(address);
        if let Some(device) = device {
            if !args.is_object() { args = json!({}); }
            args["satellite"] = json!(device);
        }
        // TEMPORARY diagnostics: every command sent to an output, and how it ended.
        crate::diagnostics::record("server", "send", serde_json::json!({ "endpoint": address, "command": command, "args": args }));
        let asked = Instant::now();
        let result = self.call_inner(endpoint_id, command, args).await;
        crate::diagnostics::record("server", "sent", serde_json::json!({ "endpoint": address, "command": command, "tookMs": asked.elapsed().as_secs_f64() * 1000.0, "result": result.as_ref().map_or_else(|error| serde_json::json!({ "error": error }), |value| value.clone()) }));
        result
    }

    async fn call_inner(&self, endpoint_id: &str, command: &str, args: Value) -> Result<Value, String> {
        let timeout = if command == "load_native_audio" && args["source"].as_str().is_some_and(|source| source.starts_with("/api/playback/live/")) { Duration::from_secs(45) } else { COMMAND_TIMEOUT };
        let (reply, answer) = oneshot::channel();
        let id = next_id(self);
        let _pending = PendingCall { endpoints: self, id };
        self.waiting.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(id, WaitingCommand { endpoint_id: endpoint_id.to_owned(), reply });
        if enqueue(self, endpoint_id, id, command, args).await.is_err() {
            self.waiting.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&id);
            return Err(format!("{} is offline", self.name(endpoint_id).await.unwrap_or_else(|| "That device".into())));
        }
        match tokio::time::timeout(timeout, answer).await {
            Ok(Ok(result)) => result,
            _ => {
                self.waiting.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&id);
                Err("The device didn't answer in time".into())
            }
        }
    }

    /// The endpoint's latest playback report, when it came and when it was sampled, while it's online.
    /// For an `output_address`, that output's own player's report.
    pub async fn status(&self, address: &str) -> Option<(Value, Instant, Instant, Option<String>)> {
        let (endpoint_id, device) = split_address(address);
        let endpoints = self.endpoints.lock().await;
        let endpoint = endpoints.get(endpoint_id).filter(|endpoint| endpoint.online())?;
        let status = match device {
            None => endpoint.status.clone(),
            // Not yet playing: it can be asked to, if the app plays several outputs at once.
            Some(device) => match &endpoint.status["satellites"][device] {
                Value::Null => json!({ "syncV1": endpoint.status["satellitesV1"] == true, "currentSource": null, "isPlaying": false, "buffering": false, "ended": false, "error": null }),
                status => status.clone(),
            },
        };
        Some((status, endpoint.status_at, endpoint.status_sampled_at, endpoint.instance_id.clone()))
    }

    /// Offline, but recently enough that it may be reconnecting rather than gone.
    pub async fn reconnecting(&self, endpoint_id: &str) -> bool {
        self.endpoints.lock().await.get(endpoint_id).is_some_and(|endpoint| {
            !endpoint.online() && !endpoint.departed && endpoint.seen.elapsed() < RECONNECT_GRACE
        })
    }

    /// Said it was leaving (its app closed), rather than only falling quiet.
    pub async fn departed(&self, endpoint_id: &str) -> bool {
        self.endpoints.lock().await.get(endpoint_id).is_some_and(|endpoint| endpoint.departed)
    }

    pub async fn online(&self, endpoint_id: &str) -> bool {
        self.endpoints.lock().await.get(endpoint_id).is_some_and(Endpoint::online)
    }

    /// The output of the app that came online most recently, other than on `taken` computers:
    /// its chosen device, else its default, else its first.
    pub async fn newest_output(&self, taken: &[String]) -> Option<crate::session::Output> {
        let endpoints = self.endpoints.lock().await;
        endpoints.iter()
            .filter(|(id, endpoint)| endpoint.online() && !taken.contains(id))
            .filter_map(|(id, endpoint)| {
                let devices: Vec<&Value> = endpoint.devices.as_array()?.iter()
                    .filter(|device| device["enabled"] != false && device["id"].is_string()).collect();
                let device = devices.iter().find(|device| device["id"] == endpoint.selected_device_id)
                    .or_else(|| devices.iter().find(|device| device["isDefault"] == true))
                    .or_else(|| devices.first())?;
                Some((endpoint.arrived, crate::session::Output {
                    endpoint_id: id.clone(),
                    device_id: device["id"].as_str()?.to_owned(),
                    endpoint_name: endpoint.name.clone(),
                    device_name: device["name"].as_str().unwrap_or(&endpoint.name).to_owned(),
                }))
            })
            .max_by_key(|(arrived, _)| *arrived)
            .map(|(_, output)| output)
    }

    pub async fn name(&self, endpoint_id: &str) -> Option<String> {
        self.endpoints.lock().await.get(endpoint_id).map(|endpoint| endpoint.name.clone())
    }
}

/// Puts a command in an online endpoint's queue without waiting for its answer.
async fn enqueue(endpoints: &Endpoints, endpoint_id: &str, id: u64, command: &str, args: Value) -> Result<(), Response> {
    let mut all = endpoints.endpoints.lock().await;
    let Some(endpoint) = all.get_mut(endpoint_id).filter(|endpoint| endpoint.online()) else {
        return Err(error(StatusCode::SERVICE_UNAVAILABLE, "That device is offline"));
    };
    endpoint.queue.retain(|command| endpoints.waiting.lock().unwrap_or_else(|p| p.into_inner()).contains_key(&command.id));
    if endpoint.queue.len() >= MAX_QUEUED {
        return Err(error(StatusCode::SERVICE_UNAVAILABLE, "That device isn't keeping up"));
    }
    endpoint.queue.push_back(QueuedCommand { id, command: command.to_owned(), args });
    endpoint.work.notify_waiters();
    endpoint.work.notify_one();
    Ok(())
}

fn next_id(endpoints: &Endpoints) -> u64 {
    endpoints.next_id.fetch_add(1, Ordering::Relaxed) + 1
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn body(response: Response) -> (StatusCode, Value) {
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    fn local() -> Extension<Caller> {
        Extension(Caller { client_id: None })
    }

    fn report(status: Value) -> Json<Presence> {
        Json(Presence { name: "Desk".into(), instance_id: None, devices: Some(json!([{ "id": "d1", "name": "Speakers" }])), selected_device_id: None, status: Some(status), latency_ms: None, sampled_at_ms: None })
    }

    #[tokio::test]
    async fn departure_withdraws_output_and_rejects_late_presence_and_commands() {
        let endpoints = Shared::default();
        let first = || Json(Presence { instance_id: Some("first".into()), ..report(json!({})).0 });
        presence(State(endpoints.clone()), local(), Path("pc-1".into()), first()).await;
        let call = tokio::spawn({ let endpoints = endpoints.clone(); async move {
            endpoints.call("pc-1", "load_native_audio", json!({})).await
        }});
        tokio::task::yield_now().await;
        departure(State(endpoints.clone()), local(), Path("pc-1".into()), Json(Departure { instance_id: "first".into() })).await;
        assert!(tokio::time::timeout(Duration::from_millis(100), call).await.unwrap().unwrap().is_err());
        assert!(!endpoints.online("pc-1").await);
        assert!(endpoints.status("pc-1").await.is_none());
        assert!(list(State(endpoints.clone())).await.0.is_empty());
        assert_eq!(presence(State(endpoints.clone()), local(), Path("pc-1".into()), first()).await.status(), StatusCode::CONFLICT);
        assert_eq!(collect(State(endpoints.clone()), local(), Path("pc-1".into()), Query(CollectQuery { wait: Some(0) })).await.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(endpoints.endpoints.lock().await["pc-1"].queue.is_empty());
    }

    #[tokio::test]
    async fn departure_is_owned_by_the_paired_client_and_current_instance() {
        let endpoints = Shared::default();
        presence(State(endpoints.clone()), local(), Path("pc-1".into()), Json(Presence { instance_id: Some("first".into()), ..report(json!({})).0 })).await;
        let stranger = Extension(Caller { client_id: Some("pc-2".into()) });
        assert_eq!(departure(State(endpoints.clone()), stranger, Path("pc-1".into()), Json(Departure { instance_id: "first".into() })).await.status(), StatusCode::FORBIDDEN);
        assert!(endpoints.online("pc-1").await);
        departure(State(endpoints.clone()), local(), Path("pc-1".into()), Json(Departure { instance_id: "first".into() })).await;
        presence(State(endpoints.clone()), local(), Path("pc-1".into()), Json(Presence { instance_id: Some("second".into()), ..report(json!({})).0 })).await;
        departure(State(endpoints.clone()), local(), Path("pc-1".into()), Json(Departure { instance_id: "first".into() })).await;
        assert!(endpoints.online("pc-1").await);
        assert_eq!(endpoints.status("pc-1").await.unwrap().3.as_deref(), Some("second"));
    }

    #[tokio::test]
    async fn missing_presence_expires_without_a_departure_notice() {
        let endpoints = Shared::default();
        presence(State(endpoints.clone()), local(), Path("pc-1".into()), report(json!({}))).await;
        endpoints.endpoints.lock().await.get_mut("pc-1").unwrap().seen = Instant::now() - OFFLINE_AFTER;
        assert_eq!(collect(State(endpoints.clone()), local(), Path("pc-1".into()), Query(CollectQuery { wait: Some(0) })).await.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(!endpoints.online("pc-1").await);
        assert!(endpoints.status("pc-1").await.is_none());
    }

    #[tokio::test]
    async fn cancelled_calls_remove_waiters_and_uncollected_commands() {
        let endpoints = Shared::default();
        presence(State(endpoints.clone()), local(), Path("pc-1".into()), report(json!({}))).await;
        for _ in 0..MAX_QUEUED + 2 {
            let call = tokio::spawn({ let endpoints = endpoints.clone(); async move {
                endpoints.call("pc-1", "load_native_audio", json!({"source":"/api/test"})).await
            }});
            tokio::task::yield_now().await;
            call.abort();
            let _ = call.await;
            assert!(endpoints.waiting.lock().unwrap().is_empty());
        }
        let (_, work) = body(collect(State(endpoints.clone()), local(), Path("pc-1".into()), Query(CollectQuery { wait: Some(0) })).await).await;
        assert_eq!(work, json!([]), "a cancelled queued load must never execute later");
    }

    #[tokio::test]
    async fn output_restart_invalidates_waiters_before_the_command_timeout() {
        let endpoints = Shared::default();
        let mut first = report(json!({})); first.instance_id = Some("first".into());
        presence(State(endpoints.clone()), local(), Path("pc-1".into()), first).await;
        let call = tokio::spawn({ let endpoints = endpoints.clone(); async move {
            endpoints.call("pc-1", "load_native_audio", json!({"source":"/api/test"})).await
        }});
        tokio::task::yield_now().await;
        let mut second = report(json!({})); second.instance_id = Some("second".into());
        presence(State(endpoints.clone()), local(), Path("pc-1".into()), second).await;
        assert!(tokio::time::timeout(Duration::from_millis(100), call).await.unwrap().unwrap().is_err());
        assert!(endpoints.waiting.lock().unwrap().is_empty());
        assert!(endpoints.endpoints.lock().await["pc-1"].queue.is_empty());
    }

    #[tokio::test]
    async fn a_command_reaches_the_endpoint_and_its_answer_comes_back() {
        let endpoints = Shared::default();
        presence(State(endpoints.clone()), local(), Path("pc-1".into()), report(json!({ "isPlaying": false }))).await;

        let sender = tokio::spawn({
            let endpoints = endpoints.clone();
            async move {
                body(command(State(endpoints), Path("pc-1".into()), Json(CommandRequest { command: "set_output_settings".into(), args: json!({ "outputId": "d1", "change": { "enabled": true } }) })).await).await
            }
        });
        let (_, work) = body(collect(State(endpoints.clone()), local(), Path("pc-1".into()), Query(CollectQuery { wait: Some(2) })).await).await;
        assert_eq!(work[0]["command"], "set_output_settings");
        assert_eq!(work[0]["args"]["outputId"], "d1");
        let id = work[0]["id"].as_u64().unwrap();
        result(State(endpoints.clone()), local(), Path("pc-1".into()), Json(CommandResult { id, ok: true, value: json!(null), error: None })).await;
        let (status, _) = tokio::time::timeout(Duration::from_secs(2), sender).await.unwrap().unwrap();
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn a_remote_can_prepare_audio_without_directing_playback() {
        let endpoints = Shared::default();
        presence(State(endpoints.clone()), local(), Path("pc-1".into()), report(json!({}))).await;
        let args = json!({ "source": "http://remote:38147/api/providers/qobuz/tracks/1/stream" });
        let sender = tokio::spawn({
            let endpoints = endpoints.clone();
            let args = args.clone();
            async move {
                body(command(State(endpoints), Path("pc-1".into()), Json(CommandRequest { command: "warm_native_audio".into(), args })).await).await
            }
        });
        let (_, work) = body(collect(State(endpoints.clone()), local(), Path("pc-1".into()), Query(CollectQuery { wait: Some(2) })).await).await;
        assert_eq!(work[0]["command"], "warm_native_audio");
        assert_eq!(work[0]["args"], args);
        result(State(endpoints), local(), Path("pc-1".into()), Json(CommandResult { id: work[0]["id"].as_u64().unwrap(), ok: true, value: Value::Null, error: None })).await;
        assert_eq!(sender.await.unwrap().0, StatusCode::OK);
    }

    #[tokio::test]
    async fn status_comes_from_the_last_report_and_unknown_commands_are_refused() {
        let endpoints = Shared::default();
        presence(State(endpoints.clone()), local(), Path("pc-1".into()), report(json!({ "isPlaying": true }))).await;
        let (status, value) = body(command(State(endpoints.clone()), Path("pc-1".into()), Json(CommandRequest { command: "native_audio_status".into(), args: Value::Null })).await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(value["isPlaying"], true);
        let (status, _) = body(command(State(endpoints.clone()), Path("pc-1".into()), Json(CommandRequest { command: "load_native_audio".into(), args: Value::Null })).await).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "Only the core may direct playback");
        let (status, _) = body(command(State(endpoints.clone()), Path("pc-1".into()), Json(CommandRequest { command: "export_playlist_csv".into(), args: Value::Null })).await).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, _) = body(command(State(endpoints), Path("other".into()), Json(CommandRequest { command: "native_audio_settings".into(), args: Value::Null })).await).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn the_list_shows_online_endpoints_with_their_outputs() {
        let endpoints = Shared::default();
        presence(State(endpoints.clone()), local(), Path("pc-1".into()), report(json!({}))).await;
        let Json(list) = list(State(endpoints)).await;
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "Desk");
        assert_eq!(list[0].devices[0]["name"], "Speakers");
    }

    #[tokio::test]
    async fn a_report_is_dated_by_when_it_was_sampled_not_when_it_arrived() {
        let endpoints = Shared::default();
        let sampled = |latency_ms| Json(Presence { latency_ms, ..report(json!({ "isPlaying": true })).0 });
        presence(State(endpoints.clone()), local(), Path("pc-1".into()), sampled(Some(200.0))).await;
        let (_, arrived, sampled_at, _) = endpoints.status("pc-1").await.unwrap();
        assert_eq!(arrived - sampled_at, Duration::from_millis(200));
        // A stalled request isn't network delay; nonsense is ignored.
        presence(State(endpoints.clone()), local(), Path("pc-1".into()), sampled(Some(60_000.0))).await;
        let (_, arrived, sampled_at, _) = endpoints.status("pc-1").await.unwrap();
        assert_eq!(arrived - sampled_at, Duration::from_secs(1));
        presence(State(endpoints.clone()), local(), Path("pc-1".into()), sampled(Some(f64::NAN))).await;
        let (_, arrived, sampled_at, _) = endpoints.status("pc-1").await.unwrap();
        assert_eq!(arrived, sampled_at);
    }
}
