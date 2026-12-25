use crate::ProviderId;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtistMetadata {
    pub provider_id: String,
    pub name: String,
    #[serde(default)]
    pub image_url: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumMetadata {
    pub provider_id: String,
    pub title: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub artists: Vec<ArtistMetadata>,
    pub cover_url: Option<String>,
    pub release_date: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub genres: Vec<String>,
    #[serde(default)]
    pub upc: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PlaybackKind {
    Direct,
    Dash,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackMetadata {
    pub kind: PlaybackKind,
    pub url: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackPlaybackMetadata {
    pub quality: String,
    #[serde(rename = "maximumSamplingRateKHz")]
    pub maximum_sampling_rate_khz: Option<f64>,
    pub maximum_bit_depth: Option<u32>,
    /// Encoded bandwidth from the selected representation, not PCM output rate.
    pub bitrate_kbps: Option<f64>,
    pub playback: PlaybackMetadata,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackMetadata {
    /// Stable application-wide ID. Provider prefix prevents collisions.
    pub id: String,
    pub provider: ProviderId,
    pub provider_track_id: String,
    pub title: String,
    #[serde(default)]
    pub version: Option<String>,
    pub primary_artist: ArtistMetadata,
    pub artists: Vec<ArtistMetadata>,
    pub album: Option<AlbumMetadata>,
    pub duration_seconds: u64,
    pub track_number: Option<u32>,
    pub disc_number: Option<u32>,
    pub explicit: bool,
    pub isrc: Option<String>,
    #[serde(default)]
    pub copyright: Option<String>,
    pub quality: Option<String>,
    #[serde(default, rename = "maximumSamplingRateKHz")]
    pub maximum_sampling_rate_khz: Option<f64>,
    #[serde(default)]
    pub maximum_bit_depth: Option<u32>,
    /// Provider-neutral playback descriptor. Desktop never receives provider credentials.
    pub playback: PlaybackMetadata,
}

/// Pagination is measured before availability filtering, so a short playable page is not exhaustion.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPage {
    pub tracks: Vec<TrackMetadata>,
    /// Results a provider can only name; the server loads each one, in order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub track_ids: Vec<String>,
    pub next_offset: Option<u32>,
}

pub fn search_next_offset(offset: u32, raw_count: usize, total: u32) -> Option<u32> {
    let next = offset.saturating_add(raw_count as u32);
    (raw_count > 0 && next < total && next > offset).then_some(next)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryResponse {
    pub tracks: Vec<TrackMetadata>,
    /// Saved tracks that could not be loaded this time (`provider:id`). The app
    /// keeps its cached copies instead of treating them as removed.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unavailable_track_ids: Vec<String>,
}

impl LibraryResponse {
    pub fn new(tracks: Vec<TrackMetadata>) -> Self {
        Self {
            tracks,
            unavailable_track_ids: Vec::new(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub status: &'static str,
}

#[cfg(test)]
mod tests {
    use super::{
        ArtistMetadata, PlaybackKind, PlaybackMetadata, TrackMetadata,
        TrackPlaybackMetadata,
    };

    #[test]
    fn playback_details_preserve_desktop_field_names_and_encoded_bitrate() {
        let details = TrackPlaybackMetadata {
            quality: "FLAC 24-bit/192 kHz".into(),
            maximum_sampling_rate_khz: Some(192.0),
            maximum_bit_depth: Some(24),
            bitrate_kbps: Some(5607.961),
            playback: PlaybackMetadata {
                kind: PlaybackKind::Dash,
                url: "/api/providers/tidal/tracks/1/manifest.mpd".into(),
            },
        };
        let json = serde_json::to_value(details).unwrap();
        assert_eq!(json["maximumSamplingRateKHz"], 192.0);
        assert_eq!(json["maximumBitDepth"], 24);
        assert_eq!(json["bitrateKbps"], 5607.961);
        assert_eq!(json["playback"]["kind"], "dash");
    }

    #[test]
    fn serializes_provider_neutral_metadata_for_desktop() {
        let track = TrackMetadata {
            id: "qobuz:1".into(),
            provider: crate::ProviderId::from_static("qobuz"),
            provider_track_id: "1".into(),
            title: "Track".into(),
            version: None,
            primary_artist: ArtistMetadata {
                provider_id: "2".into(),
                name: "Artist".into(),
                image_url: Some("https://images.example/artist.jpg".into()),
            },
            artists: Vec::new(),
            album: None,
            duration_seconds: 180,
            track_number: Some(1),
            disc_number: Some(1),
            explicit: false,
            isrc: None,
            copyright: None,
            quality: Some("FLAC 24-bit/192 kHz".into()),
            maximum_sampling_rate_khz: Some(192.0),
            maximum_bit_depth: Some(24),
            playback: PlaybackMetadata {
                kind: PlaybackKind::Direct,
                url: "/api/providers/qobuz/tracks/1/stream".into(),
            },
        };

        let json = serde_json::to_value(track).unwrap();
        assert_eq!(json["provider"], "qobuz");
        assert_eq!(
            json["primaryArtist"]["imageUrl"],
            "https://images.example/artist.jpg"
        );
        assert_eq!(json["maximumSamplingRateKHz"], 192.0);
        assert_eq!(json["playback"]["kind"], "direct");
    }
}

#[cfg(test)]
mod search_tests {
    use super::search_next_offset;
    #[test]
    fn pagination_uses_raw_count_and_total() {
        assert_eq!(search_next_offset(0, 20, 100), Some(20));
        assert_eq!(search_next_offset(20, 7, 100), Some(27));
        assert_eq!(search_next_offset(20, 0, 100), None);
        assert_eq!(search_next_offset(80, 20, 100), None);
        assert_eq!(search_next_offset(u32::MAX, 20, u32::MAX), None);
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogArtist {
    pub id: String,
    pub provider: ProviderId,
    pub name: String,
    pub image_url: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogAlbum {
    pub id: String,
    pub provider: ProviderId,
    pub title: String,
    pub artist: String,
    /// Credited album artists, so each one can open its own page.
    pub artists: Vec<ArtistMetadata>,
    pub image_url: Option<String>,
    pub upc: Option<String>,
    pub release_date: Option<String>,
    pub release_type: Option<String>,
    pub version: Option<String>,
    pub explicit: Option<bool>,
    pub maximum_bit_depth: Option<u32>,
    #[serde(rename = "maximumSamplingRateKHz")]
    pub maximum_sampling_rate_khz: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CatalogSearchPage {
    pub tracks: Vec<TrackMetadata>,
    pub artists: Vec<CatalogArtist>,
    pub albums: Vec<CatalogAlbum>,
}

impl CatalogSearchPage {
    /// The artists and albums that `tracks` name.
    pub fn from_tracks(tracks: Vec<TrackMetadata>) -> Self {
        let artists = tracks.iter().flat_map(|track| track.artists.iter().map(|artist| CatalogArtist {
            id: format!("{}:{}", track.provider, artist.provider_id),
            provider: track.provider,
            name: artist.name.clone(),
            image_url: artist.image_url.clone(),
        })).collect();
        let albums = tracks.iter().filter_map(|track| Some((track.provider, track.album.as_ref()?))).map(|(provider, album)| CatalogAlbum {
            id: format!("{provider}:{}", album.provider_id),
            provider,
            title: album.title.clone(),
            artist: album.artists.iter().map(|artist| artist.name.clone()).collect::<Vec<_>>().join(", "),
            artists: album.artists.clone(),
            image_url: album.cover_url.clone(),
            upc: album.upc.clone(),
            release_date: album.release_date.clone(),
            release_type: None,
            version: album.version.clone(),
            explicit: None,
            maximum_bit_depth: None,
            maximum_sampling_rate_khz: None,
        }).collect();
        Self { tracks, artists, albums }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogAlbumsPage {
    pub albums: Vec<CatalogAlbum>,
    pub next_offset: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogArtistProfile {
    pub artist: CatalogArtist,
    pub biography: Option<String>,
    pub biography_source: Option<String>,
    pub popular_tracks: Vec<TrackMetadata>,
    pub popular_tracks_error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtistProfileMetadata {
    pub artist: CatalogArtist,
    pub biography: Option<String>,
    pub biography_source: Option<String>,
    pub popular_track_ids: Vec<String>,
    pub popular_tracks_error: Option<String>,
}
