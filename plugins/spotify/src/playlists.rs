pub use ambra_provider_api::playlists::{PlaylistContents, PlaylistEntry, PlaylistMove, ServicePlaylist};
use serde::Deserialize;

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
