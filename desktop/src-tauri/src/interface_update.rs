//! Interface updates: newer web files for the app version that is running, without a release.
//!
//! `.github/workflows/interface.yml` publishes them to that version's GitHub release: `interface.json`
//! names the newest build, and `interface-<build>.bin` holds it, as a signature line followed by a tar
//! of `dist`. The tar's own `interface.json` names the app version and build, so the signature covers
//! both. A build is checked on download and again on every start, and is served from the next start on.
//! One that twice fails to show the window gives way to the interface built into the app.
use base64::{Engine, engine::general_purpose::STANDARD};
use minisign_verify::{PublicKey, Signature};
use serde::{Deserialize, Serialize};
use std::{
    borrow::Cow,
    collections::HashMap,
    fs,
    ops::Range,
    path::{Path, PathBuf},
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tauri::{
    AppHandle, Assets, Context, Manager, Runtime, State,
    utils::assets::{AssetKey, AssetsIter, CspHash},
};

const FILE: &str = "interface.bin";
/// Counts the starts of a build that never showed its window.
const STARTS_FILE: &str = "interface-starts.json";
const MAX_FAILED_STARTS: u32 = 2;
/// A started interface shows its window within about two seconds; this leaves room for a slow computer.
const START_LIMIT: Duration = Duration::from_secs(10);
const MAX_BYTES: usize = 64 * 1024 * 1024;

#[derive(Deserialize)]
struct Manifest {
    build: u64,
}

#[derive(Deserialize)]
struct Contents {
    app: String,
    build: u64,
}

#[derive(Deserialize, Serialize)]
struct Starts {
    build: u64,
    failed: u32,
}

struct Bundle {
    build: u64,
    bytes: Vec<u8>,
    files: HashMap<String, Range<usize>>,
}

impl Bundle {
    /// Accepts only a build signed with the updater's key, for this version of the app.
    fn read(bytes: Vec<u8>, public_key: &str, version: &str) -> Result<Self, String> {
        let line = bytes.iter().position(|&byte| byte == b'\n').ok_or("The signature is missing")?;
        let start = line + 1;
        verify(&bytes[start..], &bytes[..line], public_key)?;
        let mut files = HashMap::new();
        let mut archive = tar::Archive::new(&bytes[start..]);
        for entry in archive.entries().map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            if !entry.header().entry_type().is_file() {
                continue;
            }
            let path = entry.path().map_err(|error| error.to_string())?.to_string_lossy().replace('\\', "/");
            let from = start + entry.raw_file_position() as usize;
            let range = from..from + entry.size() as usize;
            if range.end > bytes.len() {
                return Err(format!("{path} is cut short"));
            }
            files.insert(path, range);
        }
        let contents = files.get("interface.json").ok_or("It doesn't say what it is for")?;
        let contents: Contents = serde_json::from_slice(&bytes[contents.clone()]).map_err(|error| error.to_string())?;
        if contents.app != version {
            return Err(format!("It is for AMBRA {}", contents.app));
        }
        if !files.contains_key("index.html") {
            return Err("It has no index.html".into());
        }
        Ok(Self { build: contents.build, bytes, files })
    }

    fn get(&self, path: &str) -> Option<&[u8]> {
        self.files.get(path.trim_start_matches('/')).map(|range| &self.bytes[range.clone()])
    }
}

/// The key and signature are base64 of minisign's text, as the Tauri updater has them.
fn verify(data: &[u8], signature: &[u8], public_key: &str) -> Result<(), String> {
    let text = |encoded: &[u8]| {
        String::from_utf8(STANDARD.decode(encoded.trim_ascii()).map_err(|error| error.to_string())?).map_err(|error| error.to_string())
    };
    let key = PublicKey::decode(&text(public_key.as_bytes())?).map_err(|error| error.to_string())?;
    let signature = Signature::decode(&text(signature)?).map_err(|error| error.to_string())?;
    key.verify(data, &signature, false).map_err(|error| error.to_string())
}

/// The updated files while they work, and the built-in ones otherwise.
struct InterfaceAssets<R: Runtime> {
    bundle: Bundle,
    active: Arc<AtomicBool>,
    built_in: Arc<OnceLock<Box<dyn Assets<R>>>>,
}

impl<R: Runtime> InterfaceAssets<R> {
    fn built_in(&self) -> &dyn Assets<R> {
        self.built_in.get().expect("set as soon as the assets are replaced").as_ref()
    }
}

impl<R: Runtime> Assets<R> for InterfaceAssets<R> {
    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        self.active
            .load(Ordering::Acquire)
            .then(|| self.bundle.get(key.as_ref()))
            .flatten()
            .map(Cow::Borrowed)
            .or_else(|| self.built_in().get(key))
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        self.built_in().iter()
    }

    fn csp_hashes(&self, html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        self.built_in().csp_hashes(html_path)
    }
}

/// Which interface is running, and where the next one goes.
pub struct Interface {
    /// Nowhere in development, where the interface comes from Vite or the build being tested.
    directory: Option<PathBuf>,
    public_key: String,
    version: String,
    build: u64,
    /// Whether the updated interface is being served; the built-in one is otherwise.
    active: Arc<AtomicBool>,
    started: AtomicBool,
    /// The newest build on disk, working or not.
    saved: tokio::sync::Mutex<u64>,
}

/// Development builds stay on their own interface unless `AMBRA_INTERFACE_URL` names where to get updates.
fn source(version: &str) -> Option<String> {
    if cfg!(debug_assertions) {
        return std::env::var("AMBRA_INTERFACE_URL").ok().filter(|url| !url.is_empty());
    }
    (!tauri::is_dev()).then(|| format!("https://github.com/tetrumdev/ambra/releases/download/v{version}"))
}

fn data_directory(identifier: &str) -> Option<PathBuf> {
    std::env::var_os("AMBRA_DATA_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| Some(dirs::data_dir()?.join(identifier).join(crate::CLIENT_DIRECTORY)))
}

/// Puts a saved interface in place of the built-in one. Runs before the webview asks for any file.
pub fn load<R: Runtime>(context: &mut Context<R>) -> Interface {
    let config = context.config();
    let version = context.package_info().version.to_string();
    let public_key = config.plugins.0.get("updater").and_then(|updater| updater["pubkey"].as_str()).unwrap_or_default().to_owned();
    let directory = source(&version).and_then(|_| data_directory(&config.identifier));
    let active = Arc::new(AtomicBool::new(false));
    let saved = directory.as_deref().and_then(|directory| read_saved(directory, &public_key, &version));
    let build = saved.as_ref().map_or(0, |bundle| bundle.build);
    if let (Some(bundle), Some(directory)) = (saved, &directory) {
        if may_start(directory, build) {
            active.store(true, Ordering::Release);
            let built_in = Arc::new(OnceLock::new());
            let previous = context.set_assets(Box::new(InterfaceAssets { bundle, active: active.clone(), built_in: built_in.clone() }));
            let _ = built_in.set(previous);
        }
    }
    Interface { directory, public_key, version, build, active, started: AtomicBool::new(false), saved: tokio::sync::Mutex::new(build) }
}

/// The saved interface; one for another version of the app, or damaged, is removed.
fn read_saved(directory: &Path, public_key: &str, version: &str) -> Option<Bundle> {
    let path = directory.join(FILE);
    let bytes = fs::read(&path).ok()?;
    Bundle::read(bytes, public_key, version)
        .inspect_err(|error| {
            eprintln!("Removing the saved interface: {error}");
            let _ = fs::remove_file(&path);
        })
        .ok()
}

/// Counts this start as failed until `interface_started`, so a crash or a forced quit counts too.
fn may_start(directory: &Path, build: u64) -> bool {
    let path = directory.join(STARTS_FILE);
    let failed = fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Starts>(&bytes).ok())
        .filter(|starts| starts.build == build)
        .map_or(0, |starts| starts.failed);
    if failed >= MAX_FAILED_STARTS {
        return false;
    }
    // Unable to keep count, it couldn't stop trying a broken one either.
    serde_json::to_vec(&Starts { build, failed: failed + 1 }).is_ok_and(|bytes| fs::write(path, bytes).is_ok())
}

/// Returns to the built-in interface when the updated one hasn't shown the window in time.
pub fn watch<R: Runtime>(app: &AppHandle<R>) {
    if !app.state::<Interface>().active.load(Ordering::Acquire) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(START_LIMIT);
        let interface = app.state::<Interface>();
        if interface.started.load(Ordering::Acquire) {
            return;
        }
        eprintln!("Interface {} did not start; using the built-in one", interface.build);
        interface.active.store(false, Ordering::Release);
        for window in app.webview_windows().values() {
            let _ = window.reload();
        }
    });
}

/// The window is up, so this interface works.
#[tauri::command]
pub fn interface_started(interface: State<'_, Interface>) {
    interface.started.store(true, Ordering::Release);
    if let Some(directory) = interface.directory.as_ref().filter(|_| interface.active.load(Ordering::Acquire)) {
        let _ = fs::remove_file(directory.join(STARTS_FILE));
    }
}

#[derive(Serialize)]
pub struct InterfaceStatus {
    /// 0 is the one built into the app.
    build: u64,
    /// A newer one starts with the app's next start.
    ready: bool,
}

#[tauri::command]
pub async fn interface_status(interface: State<'_, Interface>) -> Result<InterfaceStatus, String> {
    let saved = *interface.saved.lock().await;
    Ok(interface.status(saved))
}

/// Saves the newest interface for this version of the app, if there is one.
#[tauri::command]
pub async fn update_interface(interface: State<'_, Interface>) -> Result<InterfaceStatus, String> {
    let mut saved = interface.saved.lock().await;
    if let (Some(source), Some(directory)) = (source(&interface.version), &interface.directory) {
        if let Some(bundle) = interface.newer(&source, *saved).await? {
            let partial = directory.join(format!("{FILE}.partial"));
            fs::create_dir_all(directory)
                .and_then(|()| fs::write(&partial, &bundle.bytes))
                .and_then(|()| fs::rename(&partial, directory.join(FILE)))
                .map_err(|error| format!("Could not save the interface: {error}"))?;
            *saved = bundle.build;
        }
    }
    Ok(interface.status(*saved))
}

impl Interface {
    fn status(&self, saved: u64) -> InterfaceStatus {
        InterfaceStatus { build: if self.active.load(Ordering::Acquire) { self.build } else { 0 }, ready: saved > self.build }
    }

    async fn newer(&self, source: &str, saved: u64) -> Result<Option<Bundle>, String> {
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(120))
            .build()
            .map_err(|error| error.to_string())?;
        let Some(manifest) = fetch(&client, &format!("{source}/interface.json")).await? else { return Ok(None) };
        let Manifest { build } = serde_json::from_slice(&manifest).map_err(|error| error.to_string())?;
        if build <= saved {
            return Ok(None);
        }
        let bytes = fetch(&client, &format!("{source}/interface-{build}.bin")).await?.ok_or("The new interface isn't there yet")?;
        let bundle = Bundle::read(bytes, &self.public_key, &self.version)?;
        // The signed number decides: an older build can't be passed off as a newer one.
        if bundle.build != build {
            return Err(format!("Expected interface {build}, not {}", bundle.build));
        }
        Ok(Some(bundle))
    }
}

/// None when the release has no such file, as one without interface updates doesn't.
async fn fetch(client: &reqwest::Client, url: &str) -> Result<Option<Vec<u8>>, String> {
    let failed = |error: reqwest::Error| format!("Could not get the interface: {error}");
    let mut response = client.get(url).send().await.map_err(failed)?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    response = response.error_for_status().map_err(failed)?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(failed)? {
        if bytes.len() + chunk.len() > MAX_BYTES {
            return Err("The interface is too large".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(Some(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Interface 7 for 0.9.1, packed by `scripts/package-interface.py` with a key made for this test.
    const PACKED: &[u8] = include_bytes!("../tests/fixtures/interface.bin");
    const KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDk2NkNGMzA5QTNDNkY1OUQKUldTZDljYWpDZk5zbGtnT1ZXUEtVdXBYYlY4RityQjJqUmpzSDNGVGhPL3hZWUZ4T2dJcUF3TzUK";

    fn directory(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("ambra-interface-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn a_signed_interface_serves_its_files() {
        let bundle = Bundle::read(PACKED.to_vec(), KEY, "0.9.1").unwrap();
        assert_eq!(bundle.build, 7);
        assert_eq!(bundle.get("/index.html").unwrap(), b"<!doctype html><title>new</title>");
        assert_eq!(bundle.get("/assets/a.css").unwrap(), b"body{}");
        assert!(bundle.get("/missing.js").is_none());
    }

    #[test]
    fn changed_foreign_or_mismatched_interfaces_are_refused() {
        let mut changed = PACKED.to_vec();
        let at = changed.windows(3).position(|part| part == b"new").unwrap();
        changed[at] = b'N';
        assert!(Bundle::read(changed, KEY, "0.9.1").is_err());
        let updater: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert!(Bundle::read(PACKED.to_vec(), updater["plugins"]["updater"]["pubkey"].as_str().unwrap(), "0.9.1").is_err());
        assert!(Bundle::read(PACKED.to_vec(), KEY, "0.9.2").is_err());
        assert!(Bundle::read(PACKED[..PACKED.len() / 2].to_vec(), KEY, "0.9.1").is_err());
        assert!(Bundle::read(Vec::new(), KEY, "0.9.1").is_err());
    }

    #[test]
    fn a_saved_interface_for_another_version_is_removed() {
        let directory = directory("saved");
        fs::write(directory.join(FILE), PACKED).unwrap();
        assert!(read_saved(&directory, KEY, "0.9.1").is_some());
        assert!(read_saved(&directory, KEY, "0.9.2").is_none());
        assert!(!directory.join(FILE).exists());
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn an_interface_that_never_starts_is_given_up_until_a_newer_one() {
        let directory = directory("starts");
        assert!(may_start(&directory, 7));
        assert!(may_start(&directory, 7));
        assert!(!may_start(&directory, 7));
        assert!(may_start(&directory, 8));
        let _ = fs::remove_dir_all(directory);
    }
}
