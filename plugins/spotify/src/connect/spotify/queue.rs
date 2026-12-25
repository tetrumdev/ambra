use futures_util::StreamExt;
use librespot_protocol::connect::Cluster;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    hash::{DefaultHasher, Hash, Hasher},
};

use crate::{models::TrackMetadata, playlists::MatchTrack};

use super::{Playback, ProviderResult, SpotifyProvider, track_uri, web};

#[derive(Default)]
pub(super) struct Tracks {
    previous: Vec<String>,
    next: Vec<String>,
    cluster_current: String,
    web: Option<web::Queue>,
    // A failed lookup is remembered for this connection so repeated pushes do not retry it.
    pub catalog: HashMap<String, Option<TrackMetadata>>,
}

impl Tracks {
    pub fn cluster(&mut self, cluster: &Cluster) {
        let player = cluster
            .player_state
            .as_ref()
            .filter(|_| !cluster.active_device_id.is_empty());
        self.cluster_current = player
            .and_then(|player| player.track.as_ref())
            .map(|track| track.uri.clone())
            .unwrap_or_default();
        self.previous = player
            .into_iter()
            .flat_map(|p| &p.prev_tracks)
            .filter(|track| track_uri(&track.uri))
            .map(|track| track.uri.clone())
            .collect();
        self.next = player
            .into_iter()
            .flat_map(|p| &p.next_tracks)
            .filter(|track| track_uri(&track.uri))
            .map(|track| track.uri.clone())
            .collect();
    }

    pub fn web(&mut self, queue: web::Queue) {
        self.web = Some(queue);
    }

    fn web_queue(&self, current: &str) -> Option<&web::Queue> {
        self.web.as_ref().filter(|queue| {
            queue
                .currently_playing
                .as_ref()
                .is_some_and(|item| item.uri == current)
        })
    }

    fn previous(&self, current: &str) -> impl Iterator<Item = &str> {
        self.previous
            .iter()
            .filter(move |_| self.cluster_current == current)
            .map(String::as_str)
    }

    fn next(&self, current: &str) -> Vec<&str> {
        if self.cluster_current == current && !self.next.is_empty() {
            self.next.iter().map(String::as_str).collect()
        } else {
            self.web_queue(current)
                .into_iter()
                .flat_map(|queue| &queue.queue)
                .map(|item| item.uri.as_str())
                .filter(|uri| track_uri(uri))
                .collect()
        }
    }

    pub fn missing(&self, current: &str) -> Vec<String> {
        let web = self.web_queue(current);
        let mut seen = HashSet::new();
        std::iter::once(current)
            .chain(self.next(current))
            .chain(self.previous(current))
            .filter(|uri| uri.starts_with("spotify:track:") && track_uri(uri))
            .filter(|uri| seen.insert(*uri) && !self.catalog.contains_key(*uri))
            .filter(|uri| {
                web.is_none_or(|queue| {
                    !queue
                        .currently_playing
                        .iter()
                        .chain(&queue.queue)
                        .any(|item| &item.uri == uri && !item.artists.is_empty())
                })
            })
            .map(str::to_owned)
            .collect()
    }

    pub fn snapshot(&self, playback: Option<&Playback>, item: Option<&web::Item>) -> Value {
        let mut tracks = HashMap::new();
        let mut entry = |uri: &str, index: usize| {
            let id = global_id(uri);
            tracks.entry(id.clone()).or_insert_with(|| {
                let web = item.filter(|item| item.uri == uri).or_else(|| {
                    self.web_queue(playback.map_or("", |p| p.uri.as_str()))
                        .and_then(|queue| {
                            queue
                                .currently_playing
                                .iter()
                                .chain(&queue.queue)
                                .find(|item| item.uri == uri)
                        })
                });
                describe(
                    uri,
                    self.catalog.get(uri).and_then(Option::as_ref),
                    web,
                    playback.filter(|p| p.uri == uri),
                )
            });
            json!({"globalTrackId": id, "source": {"kind": "search", "id": "spotify-connect", "entryId": index},
                "shufflePackageId": null})
        };
        let current = playback.filter(|p| track_uri(&p.uri));
        let current_entry = current.map(|p| entry(&p.uri, 0));
        let upcoming: Vec<_> = current
            .into_iter()
            .flat_map(|p| self.next(&p.uri))
            .enumerate()
            .map(|(index, uri)| entry(uri, index + 1))
            .collect();
        let history: Vec<_> = current
            .into_iter()
            .flat_map(|p| self.previous(&p.uri))
            .enumerate()
            .map(|(index, uri)| {
                let mut item = entry(uri, index + upcoming.len() + 1);
                item["historyId"] = json!(format!("spotify-{index}-{uri}"));
                item["playedAt"] = json!("");
                item
            })
            .collect();
        let tracks: std::collections::BTreeMap<_, _> = tracks.into_iter().collect();
        let mut snapshot = json!({"version": 1, "current": current_entry, "upcoming": upcoming,
            "history": history, "tracks": tracks.values().collect::<Vec<_>>()});
        // Keep remote revisions within JS's exact integer range and apart from the saved queue.
        let mut hash = DefaultHasher::new();
        snapshot.hash(&mut hash);
        snapshot["revision"] = json!((1_u64 << 52) | (hash.finish() & ((1_u64 << 52) - 1)));
        snapshot
    }
}

fn global_id(uri: &str) -> String {
    if let Some(id) = uri.strip_prefix("spotify:track:") {
        format!("spotify:{id}")
    } else {
        uri.to_owned()
    }
}

fn describe(
    uri: &str,
    catalog: Option<&TrackMetadata>,
    web: Option<&web::Item>,
    playback: Option<&Playback>,
) -> Value {
    let id = uri.rsplit(':').next().unwrap_or_default();
    let album = catalog.and_then(|track| track.album.as_ref());
    let web_album = web.and_then(|item| item.album.as_ref().or(item.show.as_ref()));
    let cover = album
        .and_then(|album| album.cover_url.as_deref())
        .or_else(|| {
            web_album
                .into_iter()
                .flat_map(|album| &album.images)
                .chain(web.into_iter().flat_map(|item| &item.images))
                .next()
                .map(|image| image.url.as_str())
        })
        .unwrap_or_default();
    let version = catalog.and_then(|track| track.version.as_deref());
    let title = catalog
        .map(|track| track.title.as_str())
        .or_else(|| web.map(|item| item.name.as_str()))
        .or_else(|| playback.map(|p| p.title.as_str()))
        .unwrap_or("Spotify track");
    let name = version.map_or_else(
        || title.to_owned(),
        |version| format!("{title} ({version})"),
    );
    let artist = catalog
        .map(|track| track.primary_artist.name.as_str())
        .or_else(|| {
            web.and_then(|item| {
                item.artists
                    .first()
                    .map(|artist| artist.name.as_str())
                    .or_else(|| item.show.as_ref().map(|show| show.name.as_str()))
            })
        })
        .unwrap_or_default();
    let duration = playback
        .map(|p| f64::from(p.duration_ms) / 1000.0)
        .or_else(|| catalog.map(|track| track.duration_seconds as f64))
        .or_else(|| web.map(|item| f64::from(item.duration_ms) / 1000.0))
        .unwrap_or_default();
    json!({
        "globalId": global_id(uri), "provider": "spotify", "providerTrackId": id,
        "playbackKind": "direct", "audio": "", "cover": cover,
        "nativeCover": (!cover.is_empty()).then_some(cover), "name": name, "version": version,
        "album": album.map(|album| album.title.as_str()).or_else(|| web_album.map(|album| album.name.as_str())).unwrap_or_default(),
        "albumId": album.map(|album| &album.provider_id), "albumVersion": album.and_then(|album| album.version.as_deref()),
        "artist": artist, "artists": catalog.map(|track| track.artists.as_slice()).unwrap_or_default(),
        "albumArtists": album.map(|album| album.artists.as_slice()).unwrap_or_default(),
        "durationSeconds": duration, "trackNumber": catalog.and_then(|track| track.track_number),
        "discNumber": catalog.and_then(|track| track.disc_number), "isrc": catalog.and_then(|track| track.isrc.as_deref()),
        "releaseDate": album.and_then(|album| album.release_date.as_deref()),
        "explicit": catalog.is_some_and(|track| track.explicit), "copyright": null, "label": null,
        "genres": [], "upc": null, "quality": null, "maximumSamplingRateKHz": null, "maximumBitDepth": null
    })
}

pub(super) async fn match_uri(provider: &SpotifyProvider, track: &Value) -> ProviderResult<String> {
    let source: MatchTrack = serde_json::from_value(track.clone())?;
    if source.provider == "spotify" {
        let uri = if track["globalId"]
            .as_str()
            .is_some_and(|id| id.starts_with("spotify:episode:"))
        {
            format!("spotify:episode:{}", source.provider_track_id)
        } else {
            format!("spotify:track:{}", source.provider_track_id)
        };
        if track_uri(&uri) {
            return Ok(uri);
        }
    } else if matches!(source.provider.as_str(), "qobuz" | "tidal") {
        let name = format!("{} {}", source.name, source.artist)
            .chars()
            .take(200)
            .collect();
        let mut visited = HashSet::new();
        for query in source
            .isrc
            .iter()
            .map(|isrc| format!("isrc:{isrc}"))
            .chain(std::iter::once(name))
        {
            let candidates = match provider.search_track_ids(&query, 10, 0).await {
                Err(_) if query.starts_with("isrc:") => continue,
                result => result?,
            };
            let matches = futures_util::stream::iter(
                candidates
                    .into_iter()
                    .filter(|id| visited.insert(id.clone())),
            )
            .map(|id| async move { provider.track_metadata(&id).await.ok() })
            .buffered(4);
            futures_util::pin_mut!(matches);
            while let Some(candidate) = matches.next().await {
                if let Some(candidate) = candidate.filter(|track| source.same_recording(track)) {
                    return Ok(format!("spotify:track:{}", candidate.provider_track_id));
                }
            }
        }
    }
    Err(std::io::Error::other(format!(
        "No matching Spotify recording found for “{}”.",
        source.name
    ))
    .into())
}
