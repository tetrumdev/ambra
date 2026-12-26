//! One plugin's process: launch, handshake, supervision and shutdown.
use super::*;
use ambra_provider_api::{
    API,
    host::address,
    plugin::{self, Event, Handoff, Hello},
    support::{random_hex, storage},
};
use axum::{Json, Router, extract::State, http::StatusCode, routing::post};
use std::process::Stdio;
use tokio::{
    io::{AsyncBufReadExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
};

/// The first launch of a new file can wait for the system's malware scan.
const HELLO_WAIT: Duration = Duration::from_secs(15);
/// A little longer than a plugin takes to give up on its own shutdown.
const STOP_WAIT: Duration = Duration::from_secs(6);
/// Waits between attempts to restore a saved login that failed.
const LOGIN_RETRY_DELAYS: [u64; 5] = [5, 15, 30, 60, 120];
/// What a plugin inherits; everything else in the server's environment stays out of it.
const INHERITED: [&str; 27] = [
    "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TZ", "TMPDIR", "TEMP", "TMP", "RUST_LOG", "RUST_BACKTRACE",
    "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "SYSTEMDRIVE", "PROGRAMFILES", "PROGRAMDATA", "WINDIR", "COMSPEC",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "DISPLAY", "XAUTHORITY", "PULSE_SERVER", "WAYLAND_DISPLAY",
];
const INHERITED_PREFIXES: [&str; 2] = ["XDG_", "DBUS_"];
const PROXIES: [&str; 4] = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];

/// `retry`: the wait after a crash is over.
pub(super) async fn start(plugins: Arc<Plugins>, plugin: Arc<Plugin>, retry: bool) -> Result<Client> {
    let _starting = plugin.starting.lock().await;
    {
        let mut runtime = plugin.runtime();
        if let Some(client) = &runtime.client {
            return Ok(client.clone());
        }
        match runtime.phase {
            Phase::NotInstalled => return Err(plugin.unavailable("isn't installed on this server")),
            Phase::Disabled => return Err(plugin.unavailable("is turned off on this server")),
            Phase::BackingOff if !retry => return Err(plugin.unavailable("stopped unexpectedly and is starting again")),
            Phase::Failed | Phase::Incompatible => {
                return Err(plugin.unavailable(runtime.error.as_deref().unwrap_or("couldn't start")));
            }
            _ => {}
        }
        if runtime.stop.is_cancelled() {
            return Err(plugin.unavailable("is stopping"));
        }
        runtime.phase = Phase::Starting;
    }
    let launched = match launch(&plugins, &plugin).await {
        Ok(launched) => launched,
        Err(Refusal::Incompatible(error)) => {
            fail(&plugins, &plugin, Phase::Incompatible, &error);
            return Err(plugin.unavailable(&error));
        }
        Err(Refusal::Failed(error)) => {
            plugin.log(error.clone());
            after_crash(&plugins, &plugin, &error);
            return Err(plugin.unavailable(&error));
        }
    };
    let client = launched.client.clone();
    // A listener who signed out stays signed out, whatever credentials the environment offers.
    let stop = plugin.runtime().stop.clone();
    let restored = if crate::service_auth::disconnected(plugin.id().as_str()) {
        Ok(Account::default())
    } else {
        tokio::select! {
            () = stop.cancelled() => Err(plugin.unavailable("is stopping")),
            restored = client.restore() => restored,
        }
    };
    match restored {
        Ok(account) => {
            plugins.record_account(&plugin, account);
        }
        Err(error) => {
            plugin.log(format!("Saved login failed: {error}"));
            tokio::spawn(retry_login(plugins.clone(), plugin.clone(), client.clone(), launched.ended.clone()));
        }
    }
    first_snapshots(&plugins, &plugin, &client).await;
    let mut runtime = plugin.runtime();
    runtime.phase = Phase::Running;
    runtime.error = None;
    runtime.client = Some(client.clone());
    runtime.supervisor = Some(tokio::spawn(supervise(plugins, plugin.clone(), launched, stop)));
    Ok(client)
}

/// A saved login that failed for a moment (no network yet, a TLS hiccup) is tried again,
/// rather than leaving the service off until the next restart.
async fn retry_login(plugins: Arc<Plugins>, plugin: Arc<Plugin>, client: Client, ended: CancellationToken) {
    for attempt in 0.. {
        let delay = Duration::from_secs(LOGIN_RETRY_DELAYS[attempt.min(LOGIN_RETRY_DELAYS.len() - 1)]);
        tokio::select! {
            () = ended.cancelled() => return,
            () = tokio::time::sleep(delay) => {}
        }
        // Signed in, or out, some other way meanwhile.
        let signed_in = client.account(false).await.is_ok_and(|account| account.signed_in);
        if signed_in || crate::service_auth::disconnected(plugin.id().as_str()) {
            return;
        }
        match client.restore().await {
            Ok(account) => {
                plugin.log(format!("Saved login restored after {} retries", attempt + 1));
                plugins.record_account(&plugin, account);
                plugins.changed.send_replace(());
                return;
            }
            Err(error) => plugin.log(format!("Saved login still failing: {error}")),
        }
    }
}

enum Refusal {
    Incompatible(String),
    Failed(String),
}

impl From<String> for Refusal {
    fn from(error: String) -> Self {
        Self::Failed(error)
    }
}

struct Launched {
    child: Child,
    /// The plugin ends itself when this closes, also when the server dies without a word.
    stdin: Option<ChildStdin>,
    stdout: Lines<BufReader<ChildStdout>>,
    client: Client,
    /// Answers the plugin's own calls for as long as it runs.
    _host: AbortOnDrop,
    ended: CancellationToken,
}

async fn launch(plugins: &Arc<Plugins>, plugin: &Arc<Plugin>) -> std::result::Result<Launched, Refusal> {
    let text = |error: std::io::Error| error.to_string();
    let id = plugin.id();
    let own = |root: &Path| private_directory(&root.join(id.as_str())).map_err(text);
    let folders = [own(&plugins.config)?, private_directory(&plugin.folder.join("data")).map_err(text)?, own(&plugins.cache)?];
    adopt_legacy_files(plugins, plugin, &folders);
    spawn(plugins, plugin, &folders, host_routes()).await
}

/// Starts a version that isn't installed yet, away from the provider's real files, and ends it.
pub(super) async fn probe(plugins: &Arc<Plugins>, manifest: Manifest, directory: &Path, staging: &Path) -> std::result::Result<(), String> {
    let mut plugin = plugins.plugin(manifest, Some(directory.to_owned()));
    // Nothing it says may reach the session or the installed version's state.
    plugin.folder = staging.to_owned();
    let plugin = Arc::new(plugin);
    let mut folders = Vec::new();
    for name in ["config", "data", "cache"] {
        folders.push(private_directory(&staging.join(format!("probe-{name}"))).map_err(|error| error.to_string())?);
    }
    let folders: [PathBuf; 3] = folders.try_into().expect("three folders");
    match spawn(plugins, &plugin, &folders, Router::new()).await {
        Ok(mut launched) => {
            drop(launched.stdin.take());
            if tokio::time::timeout(STOP_WAIT, launched.child.wait()).await.is_err() {
                let _ = launched.child.kill().await;
            }
            Ok(())
        }
        Err(Refusal::Incompatible(error) | Refusal::Failed(error)) => Err(error),
    }
}

/// `folders`: its own configuration, data and cache.
async fn spawn(plugins: &Arc<Plugins>, plugin: &Arc<Plugin>, [config, data, cache]: &[PathBuf; 3], routes: Router<HostState>) -> std::result::Result<Launched, Refusal> {
    let id = plugin.id();
    let directory = plugin.directory.as_ref().ok_or_else(|| "isn't installed".to_owned())?;
    if !plugin.manifest.api.compatible(API) {
        return Err(Refusal::Incompatible(incompatible(plugin.manifest.api)));
    }
    let token = random_hex(32);
    // A new name each time: a crashed predecessor may still hold the old one.
    let launch = random_hex(4);
    let (socket, host_socket) = (address(plugins.sockets.path(), &launch), address(plugins.sockets.path(), &format!("{launch}h")));
    let routes = plugin::host_router(
        routes,
        (plugins.clone(), plugin.clone()),
        token.clone(),
    );
    let host = AbortOnDrop(tokio::spawn({
        let host_socket = host_socket.clone();
        async move {
            if let Err(error) = plugin::serve(&host_socket, routes).await {
                eprintln!("Could not listen for {id}: {error}");
            }
        }
    }));

    let executable = directory.join(format!("{}{}", plugin.manifest.executable, env::consts::EXE_SUFFIX));
    let mut command = Command::new(&executable);
    command.current_dir(directory).env_clear().envs(inherited(id))
        .env(plugin::SOCKET, &socket).env(plugin::HOST_SOCKET, &host_socket).env(plugin::TOKEN, &token).env(plugin::DEVICE_ID, plugins.device_id(id))
        .env(storage::CONFIG_DIR, config).env(storage::DATA_DIR, data).env(storage::CACHE_DIR, cache)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let mut child = command.spawn().map_err(|error| format!("couldn't start ({}): {error}", executable.display()))?;
    if let Some(stderr) = child.stderr.take() {
        let plugin = plugin.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                plugin.log(line);
            }
        });
    }
    let mut stdout = BufReader::new(child.stdout.take().ok_or_else(|| "has no output".to_owned())?).lines();
    let hello = match tokio::time::timeout(HELLO_WAIT, stdout.next_line()).await {
        Ok(Ok(Some(line))) => serde_json::from_str::<Hello>(&line).map_err(|_| "didn't introduce itself as a plugin".to_owned())?,
        Ok(_) => return Err("stopped while starting".to_owned().into()),
        Err(_) => return Err("took too long to start".to_owned().into()),
    };
    if hello.id != id {
        return Err(format!("says it is '{}'", hello.id).into());
    }
    if !hello.api.compatible(API) {
        return Err(Refusal::Incompatible(incompatible(hello.api)));
    }
    let client = Client::new(&socket, &token).map_err(|error| error.message)?;
    Ok(Launched { stdin: child.stdin.take(), child, stdout, client, _host: host, ended: CancellationToken::new() })
}

struct AbortOnDrop(tokio::task::JoinHandle<()>);
impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub(super) fn incompatible(theirs: ambra_provider_api::ApiVersion) -> String {
    let newer = if theirs.major > API.major { "the server" } else { "the plugin" };
    format!("uses plugin protocol {theirs}, and this server uses {API}. Update {newer}")
}

fn inherited(id: ProviderId) -> impl Iterator<Item = (std::ffi::OsString, std::ffi::OsString)> {
    let own = format!("AMBRA_{}_", id.as_str().replace('-', "_").to_ascii_uppercase());
    env::vars_os().filter(move |(name, _)| {
        name.to_str().is_some_and(|name| {
            let upper = name.to_ascii_uppercase();
            INHERITED.contains(&upper.as_str())
                || PROXIES.contains(&upper.as_str())
                || INHERITED_PREFIXES.iter().any(|prefix| name.starts_with(prefix))
                || name.starts_with(&own)
        })
    })
}

/// Moves files a server from before plugins kept beside its own, saved logins among them.
fn adopt_legacy_files(plugins: &Plugins, plugin: &Plugin, [config, data, cache]: &[PathBuf; 3]) {
    let Some(files) = registry::get(plugin.id()).map(|registered| &registered.legacy_files) else { return };
    for (names, shared, own) in [(&files.config, &plugins.config, config), (&files.data, &plugins.root, data), (&files.cache, &plugins.cache, cache)] {
        let Some(shared) = shared.parent() else { continue };
        for name in names {
            let (from, to) = (shared.join(name), own.join(name));
            if !from.exists() || to.exists() {
                continue;
            }
            let moved = to.parent().map_or(Ok(()), fs::create_dir_all).and_then(|()| fs::rename(&from, &to));
            if let Err(error) = moved {
                eprintln!("Could not hand {} to the {} plugin: {error}", from.display(), plugin.id());
            }
        }
    }
}

type HostState = (Arc<Plugins>, Arc<Plugin>);

fn host_routes() -> Router<HostState> {
    Router::new()
        .route("/v1/host/event", post(event))
        .route("/v1/host/connect/handoff", post(connect_handoff))
        .route("/v1/host/connect/position", post(connect_position))
        .route("/v1/host/connect/enter", post(connect_enter))
        .route("/v1/host/connect/leave", post(connect_leave))
}

/// The main session, for a provider whose devices may take it over.
fn session((plugins, plugin): &HostState) -> Result<Arc<crate::session::Core>> {
    if !plugin.manifest.has("connect") {
        return Err(Error::unsupported("Connect"));
    }
    plugins.session.get().and_then(Weak::upgrade).ok_or_else(|| Error::new(ErrorCode::Unavailable, "The server is stopping"))
}

async fn connect_handoff(State(state): State<HostState>) -> Result<Json<Handoff>> {
    let (token, current) = session(&state)?.offer_handoff().await;
    Ok(Json(Handoff { token, current }))
}

async fn connect_position(State(state): State<HostState>, Json(token): Json<String>) -> Result<Json<Option<u32>>> {
    Ok(Json(session(&state)?.handoff_position(&token).await))
}

async fn connect_enter(State(state): State<HostState>, Json(token): Json<String>) -> Result<Json<()>> {
    session(&state)?.enter_connect(state.1.id(), &token).await.map_err(|error| Error::new(ErrorCode::Conflict, error.to_string()))?;
    Ok(Json(()))
}

async fn connect_leave(State(state): State<HostState>) -> Result<Json<()>> {
    session(&state)?.leave_connect(state.1.id()).await;
    Ok(Json(()))
}

async fn event(State((plugins, plugin)): State<HostState>, Json(event): Json<Event>) -> (StatusCode, Json<()>) {
    match event {
        Event::Account(account) => {
            if plugins.record_account(&plugin, account) {
                plugins.changed.send_replace(());
            }
        }
        Event::Connect(snapshot) => set_connect(&plugins, &plugin, *snapshot),
        Event::Live(status) => plugin.runtime().live = status,
        Event::Unknown => {}
    }
    (StatusCode::OK, Json(()))
}

fn set_connect(plugins: &Plugins, plugin: &Plugin, snapshot: ConnectSnapshot) {
    plugin.connect.send_replace((Instant::now(), snapshot));
    if let Some(session) = plugins.session.get().and_then(Weak::upgrade) {
        session.connect_changed();
    }
}

/// What it says by itself later, asked once now that it runs.
async fn first_snapshots(plugins: &Plugins, plugin: &Plugin, client: &Client) {
    if plugin.manifest.has("live") && let Ok(status) = client.live_status().await {
        plugin.runtime().live = status;
    }
    if plugin.manifest.has("connect") && let Ok(snapshot) = client.connect_snapshot().await {
        set_connect(plugins, plugin, snapshot);
    }
}

async fn supervise(plugins: Arc<Plugins>, plugin: Arc<Plugin>, mut launched: Launched, stop: CancellationToken) {
    let mut on_trial = lock(&plugin.saved).trial;
    let trial_ends = tokio::time::Instant::now() + install::TRIAL;
    let status = loop {
        tokio::select! {
            () = stop.cancelled() => {
                drop(launched.stdin.take());
                if tokio::time::timeout(STOP_WAIT, launched.child.wait()).await.is_err() {
                    let _ = launched.child.kill().await;
                }
                break None;
            }
            status = launched.child.wait() => break Some(status),
            // Long enough without giving up: this version stays.
            () = tokio::time::sleep_until(trial_ends), if on_trial => {
                on_trial = false;
                if let Err(error) = plugin.save(|saved| saved.trial = false) { plugin.log(error); }
            }
            // Anything a plugin prints after its greeting is a log line.
            Ok(Some(line)) = launched.stdout.next_line() => plugin.log(line),
        }
    };
    launched.ended.cancel();
    {
        let mut runtime = plugin.runtime();
        runtime.client = None;
        // Said together: a request in between would start a second process.
        runtime.phase = if status.is_some() { Phase::BackingOff } else { Phase::Stopped };
        runtime.live = LiveStatus::default();
        runtime.reported = None;
    }
    plugin.rendering.store(false, std::sync::atomic::Ordering::SeqCst);
    if plugin.manifest.has("connect") {
        plugin.connect.send_replace((Instant::now(), ConnectSnapshot::default()));
        // Its devices can no longer be controlled from here, so the server's own queue is back.
        if let Some(session) = plugins.session.get().and_then(Weak::upgrade) {
            session.leave_connect(plugin.id()).await;
        }
    }
    let Some(status) = status else { return };
    let status = status.map_or_else(|error| error.to_string(), |status| status.to_string());
    plugin.log(format!("Stopped unexpectedly: {status}"));
    after_crash(&plugins, &plugin, "stopped unexpectedly");
}

/// The wait after this many recent crashes; none when it isn't worth starting again.
pub(super) fn restart_delay(crashes: usize, limit: usize) -> Option<Duration> {
    (crashes < limit).then(|| Duration::from_secs(4_u64.saturating_pow(crashes as u32 - 1).min(60)))
}

/// Starts it again after a growing wait, until it has crashed too often to be worth it.
fn after_crash(plugins: &Arc<Plugins>, plugin: &Arc<Plugin>, error: &str) {
    let on_trial = lock(&plugin.saved).trial;
    let (delay, stop) = {
        let mut runtime = plugin.runtime();
        while runtime.crashes.front().is_some_and(|when| when.elapsed() > CRASH_WINDOW) {
            runtime.crashes.pop_front();
        }
        runtime.crashes.push_back(Instant::now());
        let limit = if on_trial { CRASHES_ON_TRIAL } else { CRASHES_ALLOWED };
        let Some(delay) = restart_delay(runtime.crashes.len(), limit) else {
            drop(runtime);
            fail(plugins, plugin, Phase::Failed, &format!("keeps failing ({error})"));
            return;
        };
        runtime.phase = Phase::BackingOff;
        runtime.error = Some(error.to_owned());
        (delay, runtime.stop.clone())
    };
    let (plugins, plugin) = (plugins.clone(), plugin.clone());
    tokio::spawn(async move {
        tokio::select! {
            () = stop.cancelled() => {}
            () = tokio::time::sleep(delay) => { let _ = Box::pin(start(plugins, plugin, true)).await; }
        }
    });
}

/// Gives up on it. Only now is its account gone: during a short restart the library would
/// otherwise flash as unavailable. The saved login stays for when it runs again.
fn fail(plugins: &Arc<Plugins>, plugin: &Plugin, phase: Phase, error: &str) {
    plugin.log(error.to_owned());
    {
        let mut runtime = plugin.runtime();
        runtime.phase = phase;
        runtime.error = Some(error.to_owned());
        runtime.account = Account::default();
    }
    plugins.changed.send_replace(());
    if lock(&plugin.saved).trial {
        let (plugins, id) = (plugins.clone(), plugin.id());
        tokio::spawn(async move {
            match plugins.roll_back(id).await {
                Ok(version) => eprintln!("[{id}] The update kept failing; back to {version}"),
                Err(error) => eprintln!("[{id}] The update kept failing, and going back did too: {error}"),
            }
        });
    }
}

/// Ends the process and keeps it from coming back. A `Plugin` isn't used again after this.
pub(super) async fn stop(plugin: &Plugin) {
    plugin.runtime().stop.cancel();
    // A start under way finishes first, so its process is seen here.
    let _starting = plugin.starting.lock().await;
    let supervisor = plugin.runtime().supervisor.take();
    if let Some(supervisor) = supervisor {
        let _ = supervisor.await;
    }
}
