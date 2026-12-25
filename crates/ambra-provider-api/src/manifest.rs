//! `plugin.json`: what a plugin is and what the server and apps may show or allow for it.
use crate::{ApiVersion, ProviderId};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub id: ProviderId,
    pub name: String,
    pub version: String,
    pub api: ApiVersion,
    /// The executable's file name, without `.exe`.
    pub executable: String,
    #[serde(default)]
    pub publisher: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub homepage: String,
    #[serde(default)]
    pub license: String,
    /// Everything the provider can do; an account or platform may have less.
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub display: Display,
    #[serde(default)]
    pub login: Login,
    /// Hosts of links the provider can open, like `open.spotify.com`.
    #[serde(default)]
    pub link_hosts: Vec<String>,
    #[serde(default)]
    pub artwork: Artwork,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Display {
    /// An SVG file beside the manifest.
    pub icon: String,
    /// `#rrggbb`
    pub accent: String,
    pub lossless: bool,
    /// Where it sorts by default; lower comes first.
    pub order: u32,
    /// Titles for its Home page rows, when they differ from "Made for you" and "Recommended albums".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mixes_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub albums_title: Option<String>,
}

/// Where a sign-in window may start and must finish. The apps refuse anything else.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Login {
    /// Host and path, like `login.tidal.com/authorize`.
    pub pages: Vec<String>,
    /// Exact callback addresses. `*` stands for any port.
    pub redirects: Vec<String>,
    /// Whether a listener may paste the callback address by hand.
    pub manual_callback: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Artwork {
    /// Hosts covers may be loaded from; a leading `.` allows subdomains.
    pub hosts: Vec<String>,
    /// Replacements at the end of a cover's address that ask for a small or the largest image.
    pub thumbnail: Option<Resize>,
    pub largest: Option<Resize>,
}

/// Replaces the last path part's text from `after` to the extension, like `_600.jpg` to `_max.jpg`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Resize {
    /// The last occurrence of this starts the size, or the whole name when empty.
    pub after: String,
    pub size: String,
    /// Only these sizes are replaced (`#` stands for any number); empty replaces any.
    #[serde(default)]
    pub only: Vec<String>,
}

impl Manifest {
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        let manifest: Self = serde_json::from_slice(bytes).map_err(|error| format!("Invalid plugin.json: {error}"))?;
        manifest.validate()?;
        Ok(manifest)
    }

    fn validate(&self) -> Result<(), String> {
        let plain = |name: &str| {
            !name.is_empty() && !name.starts_with('.') && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_.+".contains(&byte))
        };
        if !plain(&self.executable) || !plain(&self.version) || self.name.trim().is_empty() || self.name.len() > 40 {
            return Err("plugin.json needs a name, a version, and a plain executable file name".into());
        }
        if !self.display.icon.is_empty() && !(plain(&self.display.icon) && self.display.icon.ends_with(".svg")) {
            return Err("The plugin's icon must be an SVG file beside plugin.json".into());
        }
        Ok(())
    }

    pub fn has(&self, capability: &str) -> bool {
        self.capabilities.iter().any(|name| name == capability)
    }
}

impl Artwork {
    pub fn trusts(&self, host: &str) -> bool {
        self.hosts.iter().any(|allowed| {
            allowed == host || allowed.strip_prefix('.').is_some_and(|domain| host.strip_suffix(domain).is_some_and(|rest| rest.ends_with('.')))
        })
    }
}

impl Resize {
    pub fn apply(&self, url: &str) -> Option<String> {
        let name_start = url.rfind('/')? + 1;
        let name = &url[name_start..];
        let size_start = if self.after.is_empty() { 0 } else { name.rfind(&self.after)? + self.after.len() };
        let extension = name[size_start..].find('.')? + size_start;
        let size = &name[size_start..extension];
        let number = !size.is_empty() && size.bytes().all(|byte| byte.is_ascii_digit());
        if !self.only.is_empty() && !self.only.iter().any(|only| only == size || only == "#" && number) {
            return None;
        }
        Some(format!("{}{}{}{}", &url[..name_start], &name[..size_start], self.size, &name[extension..]))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest(extra: serde_json::Value) -> Result<Manifest, String> {
        let mut value = serde_json::json!({ "id": "demo", "name": "Demo", "version": "1.0.0", "api": { "major": 1, "minor": 0 }, "executable": "ambra-demo" });
        value.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        Manifest::parse(value.to_string().as_bytes())
    }

    #[test]
    fn a_plugin_names_only_files_beside_its_manifest() {
        assert!(manifest(serde_json::json!({ "display": { "icon": "icon.svg" } })).is_ok());
        assert!(manifest(serde_json::json!({ "executable": "../sh" })).is_err());
        assert!(manifest(serde_json::json!({ "display": { "icon": "../../secret.svg" } })).is_err());
    }

    #[test]
    fn artwork_rules_match_hosts_and_replace_only_the_size() {
        let artwork = Artwork { hosts: vec!["i.example.com".into(), ".cdn.example".into()], ..Artwork::default() };
        assert!(artwork.trusts("i.example.com") && artwork.trusts("a.cdn.example"));
        assert!(!artwork.trusts("evil-i.example.com") && !artwork.trusts("cdn.example.evil") && !artwork.trusts("xcdn.example"));
        let largest = Resize { after: "_".into(), size: "max".into(), only: vec![] };
        assert_eq!(largest.apply("https://s/images/06_34_600.jpg").unwrap(), "https://s/images/06_34_max.jpg");
        let sized = Resize { only: vec!["max".into(), "#".into()], size: "300".into(), after: "_".into() };
        assert_eq!(sized.apply("https://s/images/id_max.jpg").unwrap(), "https://s/images/id_300.jpg");
        assert!(sized.apply("https://s/images/artist_portrait.jpg").is_none());
        let whole = Resize { after: String::new(), size: "320x320".into(), only: vec![] };
        assert_eq!(whole.apply("https://r/images/id/1280x1280.jpg").unwrap(), "https://r/images/id/320x320.jpg");
    }
}
