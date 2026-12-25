//! The providers this server knows without asking anyone: where to get them, and enough to show
//! songs saved from one that isn't installed. Data only; the providers live in their own repositories.
use ambra_provider_api::{ProviderId, manifest::Manifest};
use serde::Deserialize;
use std::sync::LazyLock;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Registered {
    pub id: ProviderId,
    /// `owner/name` on GitHub, whose releases carry the plugin.
    pub repository: String,
    /// Signs its releases. Ed25519, Base64.
    pub public_key: String,
    /// What servers from before plugins kept for this provider beside their own files.
    #[serde(default)]
    pub legacy_files: LegacyFiles,
    #[serde(skip)]
    pub icon: &'static str,
    #[serde(skip)]
    manifest: &'static str,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct LegacyFiles {
    pub config: Vec<String>,
    pub data: Vec<String>,
    pub cache: Vec<String>,
}

static REGISTRY: LazyLock<Vec<Registered>> = LazyLock::new(|| {
    let mut registry: Vec<Registered> = serde_json::from_str(include_str!("../../providers/registry.json")).expect("the bundled registry is valid");
    for entry in &mut registry {
        (entry.manifest, entry.icon) = match entry.id.as_str() {
            "qobuz" => (include_str!("../../providers/qobuz/plugin.json"), include_str!("../../providers/qobuz/icon.svg")),
            "tidal" => (include_str!("../../providers/tidal/plugin.json"), include_str!("../../providers/tidal/icon.svg")),
            "spotify" => (include_str!("../../providers/spotify/plugin.json"), include_str!("../../providers/spotify/icon.svg")),
            other => unreachable!("{other} has no bundled manifest"),
        };
    }
    registry
});

pub fn all() -> &'static [Registered] {
    &REGISTRY
}

pub fn get(id: ProviderId) -> Option<&'static Registered> {
    all().iter().find(|registered| registered.id == id)
}

impl Registered {
    pub fn manifest(&self) -> Option<Manifest> {
        Manifest::parse(self.manifest.as_bytes()).ok()
    }
}
