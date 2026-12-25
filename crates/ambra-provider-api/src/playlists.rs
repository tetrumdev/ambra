//! Playlists a service keeps for its account.
use serde::{Deserialize, Serialize};
use std::{
    collections::hash_map::DefaultHasher,
    hash::{Hash, Hasher},
};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServicePlaylist {
    pub id: String,
    pub name: String,
    pub editable: bool,
    pub track_count: u64,
    /// The playlist's cover: one image, or up to four that tile into one, best first.
    pub artwork: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, Hash)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistEntry {
    pub id: String,
    pub track_id: String,
    /// Index in the service's full list, which can hold items AMBRA skips (like videos).
    #[serde(default)]
    pub position: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistContents {
    pub playlist: ServicePlaylist,
    pub entries: Vec<PlaylistEntry>,
    pub revision: String,
}

pub fn revision(name: &str, entries: &[PlaylistEntry]) -> String {
    let mut hash = DefaultHasher::new();
    name.hash(&mut hash);
    entries.hash(&mut hash);
    format!("{:x}", hash.finish())
}

/// One reorder step: the `length` items starting at `from` move up to start at `to`.
/// Steps only move items up (`to < from`), where "insert before" and "final index"
/// name the same position on every service.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
pub struct PlaylistMove {
    pub from: usize,
    pub length: usize,
    pub to: usize,
}
