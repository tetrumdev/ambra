use serde::{Deserialize, Serialize};
use std::{
    collections::hash_map::DefaultHasher,
    hash::{Hash, Hasher},
};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServicePlaylist {
    pub id: String,
    pub name: String,
    pub editable: bool,
    pub track_count: u64,
    /// The playlist's cover: one image, or up to four that tile into one, best first.
    pub artwork: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Hash)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistEntry {
    pub id: String,
    pub track_id: String,
    /// Index in the service's full list, which can hold items AMBRA skips (like videos).
    #[serde(skip)]
    pub position: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistContents {
    pub playlist: ServicePlaylist,
    pub entries: Vec<PlaylistEntry>,
    pub revision: String,
}

/// Where AMBRA keeps a cover chosen for a playlist whose service can't hold one.
pub fn cover_path(provider: &str, id: &str) -> std::path::PathBuf {
    crate::storage::data_path("playlist-covers").join(format!("{provider}-{id}.jpg"))
}

/// The address a cover AMBRA keeps is served at; it changes with the cover, so it can be cached.
pub fn kept_cover(provider: &str, id: &str) -> Option<String> {
    let changed = std::fs::metadata(cover_path(provider, id)).ok()?.modified().ok()?;
    let version = changed.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis();
    Some(format!("/api/providers/{provider}/playlists/{id}/cover?v={version}"))
}

/// A chosen image as a playlist cover: cropped square, at most 640 px, as a JPEG small enough for
/// Spotify (256 KB once Base64-encoded).
pub fn cover_jpeg(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let image = image::load_from_memory(bytes).map_err(|_| "Choose a JPEG or PNG image.".to_owned())?;
    let side = image.width().min(image.height());
    if side < 64 {
        return Err("That image is too small for a cover.".into());
    }
    let square = image.crop_imm((image.width() - side) / 2, (image.height() - side) / 2, side, side);
    // A busy image can stay too large even at low quality; then it gets smaller instead.
    for size in [640, 480, 320] {
        let size = side.min(size);
        let pixels = square.resize_exact(size, size, image::imageops::FilterType::Lanczos3).to_rgb8();
        for quality in [88, 78, 66] {
            let mut jpeg = Vec::new();
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, quality)
                .encode_image(&pixels)
                .map_err(|error| error.to_string())?;
            if jpeg.len() <= 190_000 {
                return Ok(jpeg);
            }
        }
    }
    Err("That image couldn't be made small enough for a cover.".into())
}

pub fn revision(name: &str, entries: &[PlaylistEntry]) -> String {
    let mut hash = DefaultHasher::new();
    name.hash(&mut hash);
    entries.hash(&mut hash);
    format!("{:x}", hash.finish())
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum PlaylistChange {
    Add {
        track: MatchTrack,
    },
    Remove {
        #[serde(rename = "trackIds")]
        track_ids: Vec<String>,
        revision: String,
    },
    Rename {
        name: String,
    },
    /// The playlist's tracks in their new order; tracks left out keep their place.
    Reorder {
        #[serde(rename = "trackIds")]
        track_ids: Vec<String>,
        revision: String,
    },
}

/// One reorder step: the `length` items starting at `from` move up to start at `to`.
/// Steps only move items up (`to < from`), where "insert before" and "final index"
/// name the same position on every service.
#[derive(Debug, PartialEq)]
pub struct PlaylistMove {
    pub from: usize,
    pub length: usize,
    pub to: usize,
}

/// Plans the moves that put tracks in `order`, moving as few items as it can.
/// Returns `None` when `order` repeats a track or names one the playlist lacks.
pub fn reorder_moves(entries: &[PlaylistEntry], order: &[String]) -> Option<Vec<PlaylistMove>> {
    let mut rank_of = std::collections::HashMap::with_capacity(order.len());
    for (index, track) in order.iter().enumerate() {
        if rank_of.insert(track.as_str(), index).is_some() {
            return None;
        }
    }
    // Keep service positions separate from array indices. Skipped items can
    // leave gaps, and the service need not return entries in position order.
    let mut ordered: Vec<_> = entries.iter().collect();
    ordered.sort_unstable_by_key(|entry| entry.position);
    if ordered.last().is_some_and(|entry| entry.position == usize::MAX)
        || ordered.windows(2).any(|pair| pair[0].position == pair[1].position)
    {
        return None;
    }
    let mut counts = vec![0; order.len()];
    let mut positions = Vec::new();
    let mut ranks = Vec::new();
    for entry in ordered {
        if let Some(&rank) = rank_of.get(entry.track_id.as_str()) {
            counts[rank] += 1;
            positions.push(entry.position);
            ranks.push(rank);
        }
    }
    // Assign each track a contiguous range of ranks, then number its repeats
    // in playlist order, even when the service returns entries out of order.
    let mut total = 0;
    for count in &mut counts {
        if *count == 0 {
            return None;
        }
        let start = total;
        total += *count;
        *count = start;
    }
    let mut indices = vec![0; total];
    for (index, rank) in ranks.iter_mut().enumerate() {
        let next = &mut counts[*rank];
        *rank = *next;
        indices[*rank] = index;
        *next += 1;
    }
    if ranks.is_sorted() {
        return Some(Vec::new());
    }

    // Items on the longest already-ordered run stay put; every other item moves once.
    let mut tails: Vec<usize> = Vec::new();
    let mut previous = vec![usize::MAX; ranks.len()];
    for (index, &rank) in ranks.iter().enumerate() {
        let at = tails.partition_point(|&tail| ranks[tail] < rank);
        if at > 0 {
            previous[index] = tails[at - 1];
        }
        if at == tails.len() {
            tails.push(index);
        } else {
            tails[at] = index;
        }
    }
    let mut placed = vec![false; ranks.len()];
    let mut index = tails.last().copied().unwrap_or(usize::MAX);
    while index != usize::MAX {
        placed[ranks[index]] = true;
        index = previous[index];
    }

    // Insert just after the last kept item, or just before the first one
    // while building the prefix. Only unprocessed items need position lookups.
    let mut anchor = ranks.iter().position(|&rank| placed[rank])?;
    let mut before = positions[anchor];
    let mut shifts = Shifts(vec![0; total + 1]);
    let mut moves = Vec::with_capacity(total - tails.len());
    for (rank, &index) in indices.iter().enumerate() {
        if placed[rank] {
            anchor = index;
            // Include any prefix already inserted before this anchor.
            before = positions[index].checked_add_signed(shifts.through(index))? + 1;
            continue;
        }
        let from = positions[index].checked_add_signed(shifts.through(index))?;
        if before < from {
            moves.push(PlaylistMove { from, length: 1, to: before });
        } else if before > from + 1 {
            // Moving down is the items in between moving up past it.
            moves.push(PlaylistMove {
                from: from + 1,
                length: before - from - 1,
                to: from,
            });
        }
        // Removing an earlier item also shifts the insertion point left.
        if from >= before {
            before += 1;
        }
        shifts.add(index, -1);
        shifts.add(anchor, 1);
    }
    Some(moves)
}

/// Fenwick tree over original occurrence indices. Removing an item shifts
/// later positions left, inserting at an anchor shifts them right.
struct Shifts(Vec<isize>);

impl Shifts {
    fn add(&mut self, index: usize, delta: isize) {
        let mut i = index + 1;
        while i < self.0.len() {
            self.0[i] += delta;
            i += i & i.wrapping_neg();
        }
    }

    fn through(&self, index: usize) -> isize {
        let mut shift = 0;
        let mut i = index + 1;
        while i > 0 {
            shift += self.0[i];
            i &= i - 1;
        }
        shift
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchTrack {
    pub provider: String,
    pub provider_track_id: String,
    pub name: String,
    pub artist: String,
    pub duration_seconds: f64,
    pub isrc: Option<String>,
}

impl MatchTrack {
    pub(crate) fn same_recording(&self, track: &crate::models::TrackMetadata) -> bool {
        let same_recording = match (&self.isrc, &track.isrc) {
            (Some(source), Some(target)) => source.eq_ignore_ascii_case(target),
            _ => false,
        };
        let title = match &track.version {
            Some(version) => format!("{} ({version})", track.title),
            None => track.title.clone(),
        };
        let same_metadata = normalized(&self.name) == normalized(&title)
            && track
                .artists
                .iter()
                .chain(std::iter::once(&track.primary_artist))
                .any(|artist| normalized(&self.artist) == normalized(&artist.name))
            && self.duration_seconds > 0.0
            && (self.duration_seconds - track.duration_seconds as f64).abs() <= 3.0;
        same_recording || (same_metadata && (self.isrc.is_none() || track.isrc.is_none()))
    }
}

fn normalized(value: &str) -> String {
    value
        .chars()
        .filter(|character| character.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}
