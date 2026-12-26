//! Runs music provider plugins: finds the installed ones, starts each when it's first needed,
//! restarts it after a crash, and keeps what the rest of the server asks about it.
//! The protocol itself is the `ambra-provider-api` crate.
pub mod install;
pub mod live;
mod process;
pub mod registry;

use ambra_provider_api::{Error, ErrorCode, ProviderId, Result, host::Client, manifest::Manifest, live::LiveStatus, methods::{Account, ConnectSnapshot, Location, PlaybackSource, Quality}};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, VecDeque},
    env, fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex as SyncMutex, MutexGuard, OnceLock, RwLock, Weak, atomic::AtomicBool},
    time::{Duration, Instant},
};
use tokio::sync::{Mutex, watch};
use tokio_util::sync::CancellationToken;

/// A request waits this long for its provider to start and restore the saved login.
const START_WAIT: Duration = Duration::from_secs(20);
const CRASH_WINDOW: Duration = Duration::from_secs(600);
const CRASHES_ALLOWED: usize = 5;
/// After an update there is an earlier version to go back to, so it takes fewer.
const CRASHES_ON_TRIAL: usize = 3;
const LOG_LINES: usize = 100;
/// Folders with an unpacked plugin each, for developing one. Separated like `PATH`.
const DEVELOPMENT_PATH: &str = "AMBRA_PLUGIN_PATH";

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    /// Known only by its manifest, so saved songs keep their names and covers.
    NotInstalled,
    Disabled,
    Stopped,
    Starting,
    Running,
    BackingOff,
    /// It crashed too often. A restart, an update or enabling it again tries once more.
    Failed,
    /// It speaks another version of the protocol.
    Incompatible,
}

/// `{data}/plugins/{id}/state.json`
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Saved {
    pub current: Option<String>,
    pub previous: Option<String>,
    pub disabled: bool,
    /// None until the plugin has said so once: a saved login from before it was a plugin counts.
    pub signed_in: Option<bool>,
    /// The current version was just updated to and may still be taken back (`install::TRIAL`).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub trial: bool,
    /// Where a provider that isn't in the server's registry comes from.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<install::Source>,
}

struct Runtime {
    phase: Phase,
    error: Option<String>,
    client: Option<Client>,
    account: Account,
    crashes: VecDeque<Instant>,
    log: VecDeque<String>,
    live: LiveStatus,
    /// How an output plays this provider now, as last told to it (`live::Live::report`).
    reported: Option<bool>,
    stop: CancellationToken,
    supervisor: Option<tokio::task::JoinHandle<()>>,
}

impl Runtime {
    fn restarting_soon(&self) -> bool {
        self.phase == Phase::BackingOff && self.crashes.len() <= 2
    }
}

pub struct Plugin {
    pub manifest: Manifest,
    /// Where its files are; none once uninstalled.
    directory: Option<PathBuf>,
    folder: PathBuf,
    saved: SyncMutex<Saved>,
    runtime: SyncMutex<Runtime>,
    /// Whether it may have a live stream to stop.
    rendering: AtomicBool,
    /// Its latest live streams, which an output may ask for.
    streams: SyncMutex<VecDeque<String>>,
    /// What its own devices play, and when it said so.
    connect: watch::Sender<(Instant, ConnectSnapshot)>,
    /// Held while starting, so concurrent requests share one start.
    starting: Mutex<()>,
}

fn lock<T>(mutex: &SyncMutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Plugin {
    fn id(&self) -> ProviderId {
        self.manifest.id
    }
    fn runtime(&self) -> MutexGuard<'_, Runtime> {
        lock(&self.runtime)
    }
    fn unavailable(&self, why: &str) -> Error {
        Error::new(ErrorCode::Unavailable, format!("{} {why}", self.manifest.name))
    }
    fn log(&self, line: String) {
        eprintln!("[{}] {line}", self.id());
        let mut runtime = self.runtime();
        if runtime.log.len() == LOG_LINES {
            runtime.log.pop_front();
        }
        runtime.log.push_back(line);
    }
    fn save(&self, change: impl FnOnce(&mut Saved)) -> std::result::Result<(), String> {
        *lock(&self.saved) = change_saved(&self.folder, change)?;
        Ok(())
    }
}

/// Changes only what `change` does. An install, the running plugin and the listener all write
/// here, so each starts from what is on disk, not from what it read before.
pub fn change_saved(folder: &Path, change: impl FnOnce(&mut Saved)) -> std::result::Result<Saved, String> {
    static WRITING: SyncMutex<()> = SyncMutex::new(());
    let _writing = lock(&WRITING);
    let before = read_saved(folder);
    let mut saved = before.clone();
    change(&mut saved);
    if saved != before {
        let json = serde_json::to_vec(&saved).map_err(|error| error.to_string())?;
        ambra_provider_api::support::write_private(&folder.join("state.json"), &json)?;
    }
    Ok(saved)
}

pub fn read_saved(folder: &Path) -> Saved {
    fs::read(folder.join("state.json")).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

pub struct Plugins {
    /// `{data}/plugins`, with a folder per provider: `state.json` and `versions/{version}/`.
    root: PathBuf,
    config: PathBuf,
    cache: PathBuf,
    known: RwLock<BTreeMap<ProviderId, Arc<Plugin>>>,
    /// Private to this user; removed with the server.
    sockets: tempfile::TempDir,
    changed: watch::Sender<()>,
    /// The main session, which a provider's own devices can take over.
    session: OnceLock<Weak<crate::session::Core>>,
    /// The server's public identity, from which each provider's `DEVICE_ID` is derived.
    identity: OnceLock<[u8; 32]>,
    /// Installs under way, and how far their downloads are, from 0 to 1.
    installing: SyncMutex<BTreeMap<ProviderId, f64>>,
    /// Newer versions found.
    available: SyncMutex<BTreeMap<ProviderId, String>>,
    /// One at a time, so two can't each leave a process running.
    reloading: Mutex<()>,
}

impl Plugins {
    pub fn open() -> std::io::Result<Arc<Self>> {
        let development = env::var_os(DEVELOPMENT_PATH).map(|path| env::split_paths(&path).collect()).unwrap_or_default();
        Self::at(crate::storage::data_path("plugins"), crate::storage::config_path("plugins"), crate::storage::cache_path("plugins"), development)
    }

    /// `config` and `cache` hold a folder per provider too, for its own files.
    pub fn at(root: PathBuf, config: PathBuf, cache: PathBuf, development: Vec<PathBuf>) -> std::io::Result<Arc<Self>> {
        let plugins = Self {
            root,
            config,
            cache,
            known: RwLock::default(),
            // Short: a Unix socket's whole path has to fit in about 100 bytes.
            sockets: tempfile::Builder::new().prefix("ambra").tempdir()?,
            changed: watch::Sender::new(()),
            session: OnceLock::new(),
            identity: OnceLock::new(),
            installing: SyncMutex::default(),
            available: SyncMutex::default(),
            reloading: Mutex::new(()),
        };
        let mut known: BTreeMap<_, _> = registry::all().iter().filter_map(|registered| registered.manifest())
            .map(|manifest| (manifest.id, Arc::new(plugins.plugin(manifest, None)))).collect();
        for entry in fs::read_dir(&plugins.root).into_iter().flatten().flatten() {
            if let Some(plugin) = entry.file_name().to_str().and_then(|name| name.parse().ok()).and_then(|id| plugins.load(id)) {
                known.insert(plugin.id(), Arc::new(plugin));
            }
        }
        for directory in development {
            match read_manifest(&directory) {
                Ok(manifest) => {
                    known.insert(manifest.id, Arc::new(plugins.plugin(manifest, Some(directory))));
                }
                Err(error) => eprintln!("Could not load the plugin in {}: {error}", directory.display()),
            }
        }
        *plugins.known.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = known;
        Ok(Arc::new(plugins))
    }

    /// The installed version, or what is known of an uninstalled one.
    fn load(&self, id: ProviderId) -> Option<Plugin> {
        let folder = self.root.join(id.as_str());
        let installed = read_saved(&folder).current.map(|version| folder.join("versions").join(version));
        let (manifest, directory) = match installed.map(|directory| (read_manifest(&directory), directory)) {
            Some((Ok(manifest), directory)) => (manifest, Some(directory)),
            Some((Err(error), directory)) => {
                eprintln!("Could not load the {id} plugin in {}: {error}", directory.display());
                (uninstalled(id, &folder)?, None)
            }
            None => (uninstalled(id, &folder)?, None),
        };
        (manifest.id == id).then(|| self.plugin(manifest, directory))
    }

    fn plugin(&self, manifest: Manifest, directory: Option<PathBuf>) -> Plugin {
        let folder = self.root.join(manifest.id.as_str());
        let saved = read_saved(&folder);
        let phase = match directory {
            None => Phase::NotInstalled,
            Some(_) if saved.disabled => Phase::Disabled,
            Some(_) => Phase::Stopped,
        };
        Plugin {
            manifest,
            directory,
            folder,
            saved: SyncMutex::new(saved),
            runtime: SyncMutex::new(Runtime {
                phase,
                error: None,
                client: None,
                account: Account::default(),
                crashes: VecDeque::new(),
                log: VecDeque::new(),
                live: LiveStatus::default(),
                reported: None,
                stop: CancellationToken::new(),
                supervisor: None,
            }),
            rendering: AtomicBool::new(false),
            streams: SyncMutex::default(),
            connect: watch::Sender::new((Instant::now(), ConnectSnapshot::default())),
            starting: Mutex::new(()),
        }
    }

    /// Set once, before any provider starts.
    pub fn attach(&self, session: &Arc<crate::session::Core>, identity: [u8; 32]) {
        let _ = self.session.set(Arc::downgrade(session));
        let _ = self.identity.set(identity);
    }

    /// The same on every start, and no way back to the server's public key.
    fn device_id(&self, id: ProviderId) -> String {
        use sha2::{Digest, Sha256};
        let hash = Sha256::new().chain_update(format!("ambra/{id}-connect/v1")).chain_update(self.identity.get().copied().unwrap_or_default()).finalize();
        format!("{hash:x}")[..40].to_owned()
    }

    fn get(&self, id: ProviderId) -> Option<Arc<Plugin>> {
        self.known.read().unwrap_or_else(|poisoned| poisoned.into_inner()).get(&id).cloned()
    }

    pub fn knows(&self, id: ProviderId) -> bool {
        self.get(id).is_some()
    }

    /// Every known provider, in the order the apps show them.
    pub fn all(&self) -> Vec<Arc<Plugin>> {
        let mut all: Vec<_> = self.known.read().unwrap_or_else(|poisoned| poisoned.into_inner()).values().cloned().collect();
        all.sort_by_key(|plugin| plugin.manifest.display.order);
        all
    }

    /// The provider's name for people.
    pub fn name(&self, id: ProviderId) -> String {
        self.get(id).map_or_else(|| id.to_string(), |plugin| plugin.manifest.name.clone())
    }

    pub fn account(&self, id: ProviderId) -> Account {
        self.get(id).map(|plugin| plugin.runtime().account.clone()).unwrap_or_default()
    }

    pub fn signed_in(&self, id: ProviderId) -> bool {
        self.account(id).signed_in
    }

    /// Whether the signed-in account can do `capability` here.
    pub fn can(&self, id: ProviderId, capability: &str) -> bool {
        let account = self.account(id);
        account.signed_in && account.capabilities.iter().any(|name| name == capability)
    }

    /// The signed-in providers that can do `capability`.
    pub fn with(&self, capability: &str) -> Vec<ProviderId> {
        self.all().iter().map(|plugin| plugin.id()).filter(|id| self.can(*id, capability)).collect()
    }

    /// Changes whenever a provider's account did without the server asking for it.
    pub fn changes(&self) -> watch::Receiver<()> {
        self.changed.subscribe()
    }

    /// The running provider, started first when it isn't.
    pub async fn client(self: &Arc<Self>, id: ProviderId) -> Result<Client> {
        let Some(plugin) = self.get(id) else {
            return Err(Error::new(ErrorCode::Unavailable, format!("The music service '{id}' isn't installed on this server")));
        };
        if let Some(client) = plugin.runtime().client.clone() {
            return Ok(client);
        }
        // It is back within seconds of a first crash, and a song starting now can wait that long.
        let asked = Instant::now();
        while asked.elapsed() < START_WAIT && plugin.runtime().restarting_soon() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        // Its own task: a request that gives up must not leave the plugin half started.
        let start = tokio::spawn(process::start(self.clone(), plugin.clone(), false));
        match tokio::time::timeout(START_WAIT, start).await {
            Ok(Ok(started)) => started,
            Ok(Err(error)) => Err(Error::new(ErrorCode::Internal, error.to_string())),
            Err(_) => Err(plugin.unavailable("is still starting")),
        }
    }

    /// `playback_source`, checked. The server fetches the addresses in it itself, so they must be
    /// public ones; only a plugin under development may use its own machine's.
    pub async fn playback_source(
        self: &Arc<Self>, id: ProviderId, track_id: &str, quality: Option<Quality>, duration_seconds: Option<u64>,
    ) -> Result<PlaybackSource> {
        let source = self.client(id).await?.playback_source(track_id.to_owned(), quality, duration_seconds).await?;
        let secure = |url: &str| url.starts_with("https://") || self.get(id).is_some_and(|plugin| self.in_development(&plugin));
        let allowed = match &source.location {
            Location::Url { url } => secure(url),
            Location::Segmented(segments) => secure(&segments.initialization_url) && secure(&segments.media_url_template),
            Location::Stream => true,
        };
        allowed.then_some(source).ok_or_else(|| Error::new(ErrorCode::Upstream, "The music service gave an address that isn't secure"))
    }

    fn in_development(&self, plugin: &Plugin) -> bool {
        plugin.directory.as_ref().is_some_and(|directory| !directory.starts_with(&self.root))
    }

    /// Waits until the provider's saved login has been tried, if it has one.
    pub async fn restored(self: &Arc<Self>, id: ProviderId) {
        let expected = self.get(id).is_some_and(|plugin| plugin.directory.is_some() && lock(&plugin.saved).signed_in != Some(false));
        if expected {
            let _ = self.client(id).await;
        }
    }

    /// Starts the providers with a saved login. Returns once each is signed in or has failed.
    pub async fn start_signed_in(self: &Arc<Self>) {
        let starts = self.all().into_iter().filter(|plugin| {
            lock(&plugin.saved).signed_in != Some(false) && plugin.runtime().phase == Phase::Stopped
        });
        futures_util::future::join_all(starts.map(|plugin| async move {
            if let Err(error) = self.client(plugin.id()).await {
                eprintln!("Could not start {}: {error}", plugin.manifest.name);
            }
        })).await;
    }

    /// Records the account after a call that changed it. True when it differs from before.
    pub fn set_account(&self, id: ProviderId, account: Account) -> bool {
        let Some(plugin) = self.get(id) else { return false };
        self.record_account(&plugin, account)
    }

    fn record_account(&self, plugin: &Plugin, account: Account) -> bool {
        // On its way out, it only knows that it is closing.
        if plugin.runtime().stop.is_cancelled() {
            return false;
        }
        if let Err(error) = plugin.save(|saved| saved.signed_in = Some(account.signed_in)) {
            eprintln!("{error}");
        }
        let mut runtime = plugin.runtime();
        let changed = runtime.account != account;
        runtime.account = account;
        changed
    }

    pub async fn set_enabled(self: &Arc<Self>, id: ProviderId, enabled: bool) -> Result<()> {
        let plugin = self.installed(id)?;
        plugin.save(|saved| saved.disabled = !enabled).map_err(|error| Error::new(ErrorCode::Internal, error))?;
        self.reload(id).await;
        Ok(())
    }

    /// Stops the provider and starts it afresh, forgetting earlier crashes.
    pub async fn restart(self: &Arc<Self>, id: ProviderId) -> Result<()> {
        self.installed(id)?;
        self.reload(id).await;
        self.client(id).await.map(drop)
    }

    fn installed(&self, id: ProviderId) -> Result<Arc<Plugin>> {
        self.get(id).filter(|plugin| plugin.directory.is_some())
            .ok_or_else(|| Error::new(ErrorCode::NotFound, format!("The music service '{id}' isn't installed on this server")))
    }

    /// Stops what runs and takes up what is on disk now, after an install, update or removal.
    pub async fn reload(self: &Arc<Self>, id: ProviderId) {
        let reloading = self.reloading.lock().await;
        let old = self.get(id);
        if let Some(old) = &old {
            process::stop(old).await;
        }
        let development = old.as_ref().filter(|old| self.in_development(old));
        let new = match development {
            Some(old) => Some(self.plugin(old.manifest.clone(), old.directory.clone())),
            None => self.load(id),
        }.map(Arc::new);
        {
            let mut known = self.known.write().unwrap_or_else(|poisoned| poisoned.into_inner());
            match &new {
                Some(new) => known.insert(id, new.clone()),
                None => known.remove(&id),
            };
        }
        drop(reloading);
        if new.is_some_and(|new| new.runtime().phase == Phase::Stopped && lock(&new.saved).signed_in != Some(false))
            && let Err(error) = self.client(id).await
        {
            eprintln!("Could not start {id}: {error}");
        }
        self.changed.send_replace(());
    }

    pub async fn shutdown(&self) {
        let all = self.all();
        futures_util::future::join_all(all.iter().map(|plugin| process::stop(plugin))).await;
    }

    /// What the apps and the command line show about every known provider.
    pub fn describe(&self) -> Vec<serde_json::Value> {
        self.all().iter().map(|plugin| {
            let mut value = serde_json::to_value(&plugin.manifest).unwrap_or_default();
            let runtime = plugin.runtime();
            if let Some(object) = value.as_object_mut() {
                object.remove("executable");
                object.insert("state".into(), serde_json::json!(runtime.phase));
                object.insert("error".into(), serde_json::json!(runtime.error));
                object.insert("account".into(), serde_json::json!(runtime.account));
                object.insert("previousVersion".into(), serde_json::json!(lock(&plugin.saved).previous));
                object.insert("availableVersion".into(), serde_json::json!(lock(&self.available).get(&plugin.id())));
                object.insert("installing".into(), serde_json::json!(lock(&self.installing).get(&plugin.id())));
            }
            value
        }).collect()
    }

    /// The provider's last log lines.
    pub fn log(&self, id: ProviderId) -> Vec<String> {
        self.get(id).map(|plugin| plugin.runtime().log.iter().cloned().collect()).unwrap_or_default()
    }

    pub fn icon(&self, id: ProviderId) -> Option<Vec<u8>> {
        let plugin = self.get(id)?;
        let name = &plugin.manifest.display.icon;
        if name.is_empty() {
            return None;
        }
        match (&plugin.directory, registry::get(id)) {
            (None, Some(registered)) => Some(registered.icon.as_bytes().to_vec()),
            // An uninstalled provider leaves its manifest and icon behind.
            (directory, _) => fs::read(directory.as_ref().unwrap_or(&plugin.folder).join(name)).ok(),
        }
    }

    /// Whether `url` is one of this provider's own covers.
    pub fn trusts_artwork(&self, id: ProviderId, url: &str) -> bool {
        reqwest::Url::parse(url).is_ok_and(|url| {
            url.scheme() == "https"
                && self.get(id).is_some_and(|plugin| url.host_str().is_some_and(|host| plugin.manifest.artwork.trusts(host)))
        })
    }

    pub fn thumbnail(&self, id: ProviderId, url: &str) -> Option<String> {
        self.get(id)?.manifest.artwork.thumbnail.as_ref()?.apply(url)
    }

    pub fn largest_artwork(&self, id: ProviderId, url: &str) -> Option<String> {
        self.trusts_artwork(id, url).then(|| self.get(id)?.manifest.artwork.largest.as_ref()?.apply(url)).flatten()
    }

    /// The providers whose links look like `link`, or whose own scheme it uses (`spotify:album:…`).
    pub fn for_link(&self, link: &str) -> Vec<ProviderId> {
        let host = reqwest::Url::parse(link).ok().and_then(|url| url.host_str().map(str::to_owned));
        self.all().iter().filter(|plugin| {
            link.split_once(':').is_some_and(|(scheme, _)| scheme == plugin.id().as_str())
                || host.as_ref().is_some_and(|host| plugin.manifest.link_hosts.contains(host))
        }).map(|plugin| plugin.id()).collect()
    }
}

fn private_directory(path: &Path) -> std::io::Result<PathBuf> {
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(path.to_owned())
}

fn uninstalled(id: ProviderId, folder: &Path) -> Option<Manifest> {
    registry::get(id).and_then(registry::Registered::manifest).or_else(|| read_manifest(folder).ok())
}

pub fn read_manifest(directory: &Path) -> std::result::Result<Manifest, String> {
    Manifest::parse(&fs::read(directory.join("plugin.json")).map_err(|error| error.to_string())?)
}

#[cfg(test)]
pub(crate) mod tests;
