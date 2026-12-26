//! Installs, updates and removes provider plugins. Nothing from a release is read, unpacked or run
//! before its publisher's signature is checked, and a version is only switched to after it has
//! started once. Saved songs, playlists and history belong to the server and are never touched.
use super::*;
use ambra_provider_api::{API, ApiVersion};
use base64::Engine;
use futures_util::StreamExt;
use reqwest::Url;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};

/// The Rust target this server was built for, which is also the plugin's.
const TARGET: &str = env!("AMBRA_SERVER_TARGET");
const RELEASE_LIMIT: u64 = 64 * 1024;
const ARCHIVE_LIMIT: u64 = 256 * 1024 * 1024;
const UNPACKED_LIMIT: u64 = 512 * 1024 * 1024;
/// How long a new version is watched. Failing for good in that time brings the old one back.
pub(super) const TRIAL: Duration = Duration::from_secs(180);
const STAGING: &str = "staging-";
const RETRY_DELAYS: [u64; 5] = [15, 60, 300, 900, 3600];

/// `release.json`, signed as a whole by `release.json.sig`.
#[derive(Debug, Deserialize)]
struct Release {
    id: ProviderId,
    version: String,
    api: ApiVersion,
    targets: BTreeMap<String, Asset>,
}

#[derive(Debug, Deserialize)]
struct Asset {
    file: String,
    sha256: String,
    size: u64,
}

/// Where a provider's releases are, and whose signature they must carry.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    /// `owner/name` on GitHub, the address of a `release.json`, or a folder with one.
    pub location: String,
    /// Ed25519, Base64.
    pub public_key: String,
}

enum Origin {
    /// Releases of a GitHub repository: `latest/download/` and `download/v{version}/`.
    GitHub(String),
    Web(Url),
    Folder(PathBuf),
}

type Outcome<T> = std::result::Result<T, String>;

fn text(error: impl std::fmt::Display) -> String {
    error.to_string()
}

impl Origin {
    fn of(location: &str) -> Outcome<Self> {
        if let Ok(url) = Url::parse(location)
            && matches!(url.scheme(), "https" | "http")
        {
            let here = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
            return if url.scheme() == "https" || here { Ok(Self::Web(url)) } else { Err("A plugin's address must start with https://".into()) };
        }
        let path = Path::new(location);
        if path.is_absolute() {
            return Ok(Self::Folder(if path.is_file() { path.parent().unwrap_or(path).to_owned() } else { path.to_owned() }));
        }
        let plain = |part: &str| !part.is_empty() && part != "." && part != ".." && part.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte));
        match location.split_once('/') {
            Some((owner, name)) if plain(owner) && plain(name) => Ok(Self::GitHub(format!("https://github.com/{location}/releases"))),
            _ => Err("Give a GitHub repository (owner/name), the https address of a release.json, or a full folder path".into()),
        }
    }

    /// `version`: none for the latest release.
    fn url(&self, file: &str, version: Option<&str>) -> Outcome<Url> {
        match (self, version) {
            (Self::GitHub(releases), None) => Url::parse(&format!("{releases}/latest/download/{file}")).map_err(text),
            (Self::GitHub(releases), Some(version)) => Url::parse(&format!("{releases}/download/v{version}/{file}")).map_err(text),
            (Self::Web(release), _) => release.join(file).map_err(text),
            (Self::Folder(_), _) => Err("This plugin comes from a folder".into()),
        }
    }

    /// Writes `file` to `into` and returns its SHA-256. Stops at `limit` bytes.
    async fn copy(&self, file: &str, version: Option<&str>, limit: u64, into: &mut (impl Write + Send), progress: impl Fn(u64)) -> Outcome<String> {
        let mut hash = Sha256::new();
        let mut length = 0_u64;
        let mut take = |bytes: &[u8]| -> Outcome<()> {
            length += bytes.len() as u64;
            if length > limit {
                return Err(format!("{file} is larger than it should be"));
            }
            hash.update(bytes);
            into.write_all(bytes).map_err(text)?;
            progress(length);
            Ok(())
        };
        if let Self::Folder(folder) = self {
            let mut source = fs::File::open(folder.join(file)).map_err(|error| format!("Could not open {file}: {error}"))?;
            let mut buffer = vec![0; 256 * 1024];
            loop {
                match source.read(&mut buffer).map_err(text)? {
                    0 => break,
                    count => take(&buffer[..count])?,
                }
            }
        } else {
            let client = crate::http_client::builder()
                .user_agent(concat!("ambra-server/", env!("CARGO_PKG_VERSION")))
                .connect_timeout(Duration::from_secs(10)).read_timeout(Duration::from_secs(60)).no_gzip()
                .build().map_err(text)?;
            let response = client.get(self.url(file, version)?).send().await
                .and_then(reqwest::Response::error_for_status)
                .map_err(|error| format!("Could not download {file}: {error}"))?;
            let mut body = response.bytes_stream();
            while let Some(chunk) = body.next().await {
                take(&chunk.map_err(|error| format!("Could not download {file}: {error}"))?)?;
            }
        }
        Ok(format!("{:x}", hash.finalize()))
    }

    async fn release(&self, public_key: &str) -> Outcome<Release> {
        let (mut json, mut signature) = (Vec::new(), Vec::new());
        self.copy("release.json", None, RELEASE_LIMIT, &mut json, |_| {}).await?;
        self.copy("release.json.sig", None, RELEASE_LIMIT, &mut signature, |_| {}).await?;
        let decode = |value: &[u8]| base64::engine::general_purpose::STANDARD.decode(value.trim_ascii());
        let key = decode(public_key.as_bytes()).map_err(|_| "The publisher's key isn't valid Base64")?;
        let signature = decode(&signature).map_err(|_| "The release's signature isn't readable")?;
        ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, key).verify(&json, &signature)
            .map_err(|_| "The release isn't signed by this provider's publisher, so it wasn't installed")?;
        serde_json::from_slice(&json).map_err(|error| format!("Unreadable release.json: {error}"))
    }
}

/// For comparing: `1.10.0` is after `1.9.3`, and `1.0.0` after its own `1.0.0-rc.1`.
fn order(version: &str) -> (Vec<u64>, bool, Vec<u64>) {
    let numbers = |text: &str| text.split(['.', '-']).map(|part| part.trim_start_matches(|c: char| !c.is_ascii_digit()).parse().unwrap_or(0)).collect();
    let version = version.split('+').next().unwrap_or(version);
    let (released, before) = version.split_once('-').unwrap_or((version, ""));
    (numbers(released), before.is_empty(), numbers(before))
}

/// Unpacks plain files at the archive's top, and refuses anything else.
fn unpack(archive: &Path, zipped: bool, into: &Path) -> Outcome<()> {
    let mut left = UNPACKED_LIMIT;
    let mut place = |name: &str, contents: &mut dyn Read| -> Outcome<()> {
        if name.is_empty() || name.starts_with('.') || !name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_.+".contains(&byte)) {
            return Err(format!("The archive holds a file it shouldn't: {name}"));
        }
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(into.join(name)).map_err(text)?;
        let copied = std::io::copy(&mut contents.take(left + 1), &mut file).map_err(text)?;
        left = left.checked_sub(copied).ok_or("The archive unpacks to more than a plugin should")?;
        file.sync_all().map_err(text)
    };
    let file = std::io::BufReader::new(fs::File::open(archive).map_err(text)?);
    if zipped {
        let mut archive = zip::ZipArchive::new(file).map_err(text)?;
        for index in 0..archive.len() {
            let mut entry = archive.by_index(index).map_err(text)?;
            let name = entry.name().map_err(text)?.into_owned();
            if !entry.is_file() {
                return Err(format!("The archive holds something that isn't a file: {name}"));
            }
            place(&name, &mut entry)?;
        }
    } else {
        for entry in tar::Archive::new(flate2::read::GzDecoder::new(file)).entries().map_err(text)? {
            let mut entry = entry.map_err(text)?;
            let name = entry.path().map_err(text)?.to_string_lossy().into_owned();
            if !entry.header().entry_type().is_file() {
                return Err(format!("The archive holds something that isn't a file: {name}"));
            }
            place(&name, &mut entry)?;
        }
    }
    Ok(())
}

fn remove_folder(path: &Path) -> Outcome<()> {
    match fs::remove_dir_all(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(format!("Could not remove {}: {error}", path.display())),
        _ => Ok(()),
    }
}

/// Marks an install under way until it's dropped.
struct Installing<'a>(&'a Plugins, ProviderId);
impl Drop for Installing<'_> {
    fn drop(&mut self) {
        lock(&self.0.installing).remove(&self.1);
    }
}

impl Plugins {
    fn begin(&self, id: ProviderId) -> Outcome<Installing<'_>> {
        let mut installing = lock(&self.installing);
        if installing.contains_key(&id) {
            return Err(format!("{} is already being installed or removed", self.name(id)));
        }
        installing.insert(id, 0.0);
        Ok(Installing(self, id))
    }

    fn source(&self, id: ProviderId) -> Outcome<Source> {
        if let Some(source) = self.get(id).and_then(|plugin| lock(&plugin.saved).source.clone()) {
            return Ok(source);
        }
        let registered = registry::get(id).ok_or_else(|| format!("This server doesn't know where to get '{id}'"))?;
        Ok(Source { location: registered.repository.clone(), public_key: registered.public_key.clone() })
    }

    /// Installs the latest release, or updates to it. `source` is for a provider the server has no
    /// entry for. Returns the version now in use.
    pub async fn install(self: &Arc<Self>, id: Option<ProviderId>, source: Option<Source>) -> Outcome<(ProviderId, String)> {
        let given = source.is_some();
        let source = match (source, id) {
            (Some(source), _) => source,
            (None, Some(id)) => self.source(id)?,
            (None, None) => return Err("Choose a provider to install".into()),
        };
        let origin = Origin::of(&source.location)?;
        let release = origin.release(&source.public_key).await?;
        let id = id.unwrap_or(release.id);
        if release.id != id {
            return Err(format!("This release is for '{}', not '{id}'", release.id));
        }
        // Its key decides who may update it, so nobody else's release can take over a known provider.
        if given && registry::get(id).is_some_and(|registered| registered.public_key != source.public_key) {
            return Err(format!("{} can only be installed from its own publisher", self.name(id)));
        }
        if self.get(id).is_some_and(|plugin| self.in_development(&plugin)) {
            return Err(format!("{} runs from a development folder ({DEVELOPMENT_PATH})", self.name(id)));
        }
        let _installing = self.begin(id)?;
        let folder = self.root.join(id.as_str());
        // What an install that was cut off left behind.
        for entry in fs::read_dir(&folder).into_iter().flatten().flatten() {
            if entry.file_name().to_string_lossy().starts_with(STAGING) {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
        let saved = read_saved(&folder);
        // Another publisher's program would get this one's login.
        if saved.current.is_some() && saved.source.as_ref().is_some_and(|installed| installed.public_key != source.public_key) {
            return Err(format!("'{id}' is installed from another publisher. Uninstall it first"));
        }
        if let Some(current) = &saved.current {
            if *current == release.version && read_manifest(&folder.join("versions").join(current)).is_ok() {
                return Ok((id, release.version));
            }
            if order(&release.version) < order(current) {
                return Err(format!("{} {current} is newer than the latest release, {}", self.name(id), release.version));
            }
        }
        if !release.api.compatible(API) {
            return Err(format!("{} {} {}", self.name(id), release.version, process::incompatible(release.api)));
        }
        let asset = release.targets.get(TARGET).ok_or_else(|| format!("{} has no release for this computer ({TARGET})", self.name(id)))?;
        private_directory(&folder).map_err(text)?;
        let staging = tempfile::Builder::new().prefix(STAGING).tempdir_in(&folder).map_err(text)?;
        let unpacked = self.fetch(id, &origin, &release, asset, staging.path()).await?;

        let versions = folder.join("versions");
        fs::create_dir_all(&versions).map_err(text)?;
        let place = versions.join(&release.version);
        if let Some(old) = self.get(id).filter(|_| saved.current.as_ref() == Some(&release.version)) {
            process::stop(&old).await;
        }
        remove_folder(&place)?;
        fs::rename(&unpacked, &place).map_err(text)?;
        let (version, source) = (release.version.clone(), registry::get(id).is_none().then_some(source));
        self.switch(id, &folder, move |saved| {
            if let Some(replaced) = saved.current.replace(version.clone()).filter(|replaced| *replaced != version) {
                saved.previous = Some(replaced);
                saved.trial = true;
            }
            saved.source = source;
        }).await?;
        Ok((id, release.version))
    }

    /// Downloads, checks and unpacks one version, and starts it once to see that it runs here.
    async fn fetch(self: &Arc<Self>, id: ProviderId, origin: &Origin, release: &Release, asset: &Asset, staging: &Path) -> Outcome<PathBuf> {
        if asset.size > ARCHIVE_LIMIT || asset.file.contains(['/', '\\']) || asset.file.starts_with('.') {
            return Err("The release describes an archive that can't be right".into());
        }
        let archive = staging.join("archive");
        let mut file = fs::File::create(&archive).map_err(text)?;
        let sha256 = origin.copy(&asset.file, Some(&release.version), asset.size, &mut file, |done| {
            if let Some(progress) = lock(&self.installing).get_mut(&id) {
                *progress = done as f64 / asset.size.max(1) as f64;
            }
        }).await?;
        drop(file);
        if !sha256.eq_ignore_ascii_case(&asset.sha256) {
            return Err(format!("{} was damaged or changed on the way, so it wasn't installed", asset.file));
        }
        let unpacked = staging.join("files");
        fs::create_dir(&unpacked).map_err(text)?;
        let (from, to, zipped) = (archive, unpacked.clone(), asset.file.ends_with(".zip"));
        tokio::task::spawn_blocking(move || unpack(&from, zipped, &to)).await.map_err(text)??;
        let manifest = read_manifest(&unpacked)?;
        if manifest.id != id || manifest.version != release.version {
            return Err(format!("The archive holds {} {}, not {id} {}", manifest.id, manifest.version, release.version));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(unpacked.join(&manifest.executable), fs::Permissions::from_mode(0o755)).map_err(text)?;
        }
        process::probe(self, manifest, &unpacked, staging).await.map_err(|error| format!("The new version doesn't start here: {error}"))?;
        Ok(unpacked)
    }

    /// Makes another version the one in use, and clears away versions neither it nor a rollback needs.
    async fn switch(self: &Arc<Self>, id: ProviderId, folder: &Path, change: impl FnOnce(&mut Saved)) -> Outcome<()> {
        let next = change_saved(folder, change)?;
        let current = next.current.clone().unwrap_or_default();
        let place = folder.join("versions").join(&current);
        if let Ok(manifest) = read_manifest(&place) {
            // What stays once it's uninstalled, so saved songs keep their provider's name and covers.
            for name in ["plugin.json", manifest.display.icon.as_str()].into_iter().filter(|name| !name.is_empty()) {
                let _ = fs::copy(place.join(name), folder.join(name));
            }
        }
        self.reload(id).await;
        for entry in fs::read_dir(folder.join("versions")).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name != current && Some(&name) != next.previous.as_ref() {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
        lock(&self.available).remove(&id);
        Ok(())
    }

    /// Goes back to the version before the last update.
    pub async fn roll_back(self: &Arc<Self>, id: ProviderId) -> Outcome<String> {
        let _installing = self.begin(id)?;
        let folder = self.root.join(id.as_str());
        let saved = read_saved(&folder);
        let previous = saved.previous.clone().filter(|version| read_manifest(&folder.join("versions").join(version)).is_ok())
            .ok_or_else(|| format!("There is no earlier version of {} to go back to", self.name(id)))?;
        let chosen = previous.clone();
        self.switch(id, &folder, move |saved| {
            saved.previous = saved.current.replace(chosen);
            saved.trial = false;
        }).await?;
        Ok(previous)
    }

    /// Removes the provider with its login, settings and caches.
    pub async fn uninstall(self: &Arc<Self>, id: ProviderId) -> Outcome<()> {
        let plugin = self.installed(id).map_err(text)?;
        if self.in_development(&plugin) {
            return Err(format!("{} runs from a development folder ({DEVELOPMENT_PATH})", self.name(id)));
        }
        let _installing = self.begin(id)?;
        let client = plugin.runtime().client.clone();
        if let Some(client) = client {
            // Best effort: some services end the session on their side too.
            let _ = tokio::time::timeout(Duration::from_secs(10), client.logout()).await;
        }
        process::stop(&plugin).await;
        let folder = self.root.join(id.as_str());
        // The pointer goes first: half removed must read as not installed.
        fs::remove_file(folder.join("state.json")).map_err(text)?;
        for path in [folder.join("versions"), folder.join("data"), self.config.join(id.as_str()), self.cache.join(id.as_str())] {
            remove_folder(&path)?;
        }
        self.reload(id).await;
        Ok(())
    }

    /// The latest version, when it's newer than the one installed.
    async fn newer(&self, plugin: &Plugin) -> Outcome<Option<String>> {
        let source = self.source(plugin.id())?;
        let release = Origin::of(&source.location)?.release(&source.public_key).await?;
        Ok((order(&release.version) > order(&plugin.manifest.version)).then_some(release.version))
    }

    pub async fn look_for_updates(self: &Arc<Self>) {
        for plugin in self.all().into_iter().filter(|plugin| plugin.directory.is_some() && !self.in_development(plugin)) {
            match self.newer(&plugin).await {
                Ok(Some(version)) => {
                    let incompatible = plugin.runtime().phase == Phase::Incompatible;
                    lock(&self.available).insert(plugin.id(), version);
                    // It can't run until it's updated, so nothing is lost by not asking.
                    if incompatible && let Err(error) = self.install(Some(plugin.id()), None).await {
                        eprintln!("Could not update {}: {error}", plugin.manifest.name);
                    }
                }
                Ok(None) => { lock(&self.available).remove(&plugin.id()); }
                Err(error) => eprintln!("Could not look for a newer {}: {error}", plugin.manifest.name),
            }
        }
    }

    /// A registered provider that isn't installed, although a server from before plugins left its login.
    fn left_behind(&self) -> Vec<ProviderId> {
        let Some(shared) = self.config.parent() else { return Vec::new() };
        registry::all().iter().filter(|registered| {
            self.get(registered.id).is_some_and(|plugin| plugin.directory.is_none())
                && !crate::service_auth::disconnected(registered.id.as_str())
                && registered.legacy_files.config.iter().any(|name| shared.join(name).exists())
        }).map(|registered| registered.id).collect()
    }

    /// Whether the server may fetch a provider without being asked to.
    fn automatic(&self) -> bool {
        env::var_os("AMBRA_PLUGIN_AUTO_INSTALL").is_none_or(|value| value != "0")
    }

    /// Keeps providers in order while the server runs: brings back those an upgrade left without
    /// their plugin, and looks for updates once a day.
    pub async fn maintain(self: Arc<Self>) {
        // Beside each other: one provider that can't be fetched must not keep the rest from updating.
        tokio::join!(self.bring_back(), async {
            loop {
                self.look_for_updates().await;
                tokio::time::sleep(Duration::from_secs(24 * 3600)).await;
            }
        });
    }

    async fn bring_back(self: &Arc<Self>) {
        if !self.automatic() {
            return;
        }
        for attempt in 0.. {
            for id in self.left_behind() {
                match self.install(Some(id), None).await {
                    Ok((_, version)) => eprintln!("Installed the {id} plugin {version} for the login this server already had"),
                    Err(error) => eprintln!("Could not install the {id} plugin yet: {error}"),
                }
            }
            if self.left_behind().is_empty() {
                return;
            }
            tokio::time::sleep(Duration::from_secs(RETRY_DELAYS[attempt.min(RETRY_DELAYS.len() - 1)])).await;
        }
    }

    /// Someone chose this provider, so a registered one is installed when it isn't yet.
    pub async fn ensure_installed(self: &Arc<Self>, id: ProviderId) -> Result<()> {
        let missing = self.get(id).is_some_and(|plugin| plugin.directory.is_none());
        if missing && registry::get(id).is_some() && self.automatic() {
            let plugins = self.clone();
            // Its own task: leaving the sign-in window must not leave half an install.
            tokio::spawn(async move { plugins.install(Some(id), None).await }).await
                .map_err(|error| Error::new(ErrorCode::Internal, error.to_string()))?
                .map_err(|error| Error::new(ErrorCode::Unavailable, error))?;
        }
        Ok(())
    }
}

/// An installed provider's executable, for `ambra <provider> …`, without a running server.
pub fn executable(id: ProviderId) -> Option<PathBuf> {
    let development = env::var_os(DEVELOPMENT_PATH).map(|path| env::split_paths(&path).collect::<Vec<_>>()).unwrap_or_default();
    let folder = crate::storage::data_path("plugins").join(id.as_str());
    let installed = read_saved(&folder).current.map(|version| folder.join("versions").join(version));
    development.into_iter().chain(installed).find_map(|directory| {
        let manifest = read_manifest(&directory).ok().filter(|manifest| manifest.id == id)?;
        Some(directory.join(format!("{}{}", manifest.executable, env::consts::EXE_SUFFIX)))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn archive(entries: &[(&str, tar::EntryType)]) -> tempfile::NamedTempFile {
        let file = tempfile::NamedTempFile::new().unwrap();
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(file.reopen().unwrap(), Default::default()));
        for (name, kind) in entries {
            let mut header = tar::Header::new_gnu();
            header.set_entry_type(*kind);
            header.set_size(if kind.is_file() { 2 } else { 0 });
            // `set_path` refuses `..`; an attacker's archive wouldn't.
            header.as_old_mut().name[..name.len()].copy_from_slice(name.as_bytes());
            if kind.is_symlink() {
                header.set_link_name("/etc/passwd").unwrap();
            }
            header.set_cksum();
            builder.append(&header, if kind.is_file() { &b"ok"[..] } else { &[][..] }).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap();
        file
    }

    #[test]
    fn only_plain_files_leave_an_archive() {
        let unpacks = |entries: &[(&str, tar::EntryType)]| {
            let into = tempfile::tempdir().unwrap();
            unpack(archive(entries).path(), false, into.path()).map(|()| fs::read_dir(into.path()).unwrap().count())
        };
        let file = tar::EntryType::Regular;
        assert_eq!(unpacks(&[("plugin.json", file), ("ambra-demo", file)]), Ok(2));
        for bad in ["../escape", "/etc/escape", "a/b", ".hidden", ".."] {
            assert!(unpacks(&[(bad, file)]).is_err(), "{bad}");
        }
        assert!(unpacks(&[("link", tar::EntryType::Symlink)]).is_err());
        assert!(unpacks(&[("twice", file), ("twice", file)]).is_err());
    }

    #[test]
    fn a_source_is_a_repository_a_secure_address_or_a_folder() {
        let url = |location: &str, version| Origin::of(location).and_then(|origin| origin.url("x.tar.gz", version)).map(|url| url.to_string());
        assert_eq!(url("tetrumdev/ambra-qobuz", None).unwrap(), "https://github.com/tetrumdev/ambra-qobuz/releases/latest/download/x.tar.gz");
        assert_eq!(url("tetrumdev/ambra-qobuz", Some("1.2.0")).unwrap(), "https://github.com/tetrumdev/ambra-qobuz/releases/download/v1.2.0/x.tar.gz");
        assert_eq!(url("https://example.com/p/release.json", Some("1.2.0")).unwrap(), "https://example.com/p/x.tar.gz");
        for bad in ["http://example.com/release.json", "../evil/repo", "a/b/c", "nothing", "file:///etc", "../.."] {
            assert!(Origin::of(bad).is_err(), "{bad}");
        }
        for (newer, older) in [("1.10.0", "1.9.3"), ("1.0.0", "1.0.0-rc.1"), ("1.0.0-rc.10", "1.0.0-rc.2"), ("1.0.1-beta", "1.0.0")] {
            assert!(order(newer) > order(older), "{newer} {older}");
        }
    }
}
