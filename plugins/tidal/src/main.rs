//! TIDAL for Ambra Server. The server starts this program over a private socket.
mod provider;

use ambra_provider_api::{
    Error, Provider, ProviderId, Result,
    credits::{AlbumInfo, CreditGroup},
    loudness::Loudness,
    methods::{Account, AlbumTracks, Location, LoginStart, PlaybackSource, Quality, Segments},
    models::{
        ArtistProfileMetadata, CatalogAlbumsPage, CatalogArtist, CatalogSearchPage, SearchPage,
        TrackMetadata, TrackPlaybackMetadata,
    },
    playlists::{PlaylistContents, PlaylistEntry, PlaylistMove, ServicePlaylist},
    recommendations::Recommendations,
    support::service_auth,
};
use provider::{TidalLogin, TidalProvider};
use std::sync::{Arc, RwLock};
use tokio::sync::Mutex;

pub const ID: ProviderId = ProviderId::from_static("tidal");
const CAPABILITIES: [&str; 10] = [
    "search",
    "catalog",
    "playback",
    "lossless",
    "downloads",
    "playlists",
    "playlistEdit",
    "recommendations",
    "credits",
    "biography",
];

#[derive(Default)]
struct Tidal {
    session: RwLock<Option<TidalProvider>>,
    pending_login: Mutex<Option<TidalLogin>>,
    login: Mutex<()>,
}

impl Tidal {
    fn session(&self) -> Result<TidalProvider> {
        self.session
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .ok_or_else(Error::not_signed_in)
    }
    fn set(&self, session: Option<TidalProvider>) {
        *self.session.write().unwrap_or_else(|e| e.into_inner()) = session;
    }
    fn current(&self) -> Account {
        let signed_in = self.session().is_ok();
        Account {
            signed_in,
            capabilities: if signed_in {
                CAPABILITIES.map(str::to_owned).into()
            } else {
                Vec::new()
            },
            entitlements: None,
        }
    }
}

fn location(
    source: provider::PlaybackSource,
    quality: String,
    sampling_rate_khz: Option<f64>,
    bit_depth: Option<u32>,
) -> PlaybackSource {
    let (location, mime_type) = match source {
        provider::PlaybackSource::Direct { url, mime_type } => (Location::Url { url }, mime_type),
        provider::PlaybackSource::Dash {
            initialization_url,
            media_url_template,
            mime_type,
            codecs,
            bandwidth,
            timescale,
            segment_duration,
            start_number,
            segment_count,
            track_duration_seconds,
        } => (
            Location::Segmented(Segments {
                initialization_url,
                media_url_template,
                codecs,
                bandwidth,
                timescale,
                segment_duration,
                start_number,
                segment_count,
                track_duration_seconds,
            }),
            mime_type,
        ),
    };
    PlaybackSource {
        location,
        mime_type,
        quality,
        sampling_rate_khz,
        bit_depth,
    }
}

fn quality_tier(quality: Quality) -> &'static str {
    match quality {
        Quality::Max | Quality::HiRes => "HI_RES_LOSSLESS",
        Quality::Cd => "LOSSLESS",
        Quality::Lossy => "HIGH",
    }
}

impl Provider for Tidal {
    async fn restore(&self) -> Result<Account> {
        let _login = self.login.lock().await;
        if self.session().is_err() {
            self.set(TidalProvider::authenticate_if_configured().await?);
        }
        Ok(self.current())
    }
    async fn account(&self, _live: bool) -> Result<Account> {
        Ok(self.current())
    }
    async fn login_start(&self, _browser: bool) -> Result<LoginStart> {
        let _login = self.login.lock().await;
        if self.session().is_ok() {
            return Ok(LoginStart {
                connected: true,
                url: None,
            });
        }
        let (login, url) = TidalProvider::start_login()?;
        *self.pending_login.lock().await = Some(login);
        Ok(LoginStart {
            connected: false,
            url: Some(url),
        })
    }
    async fn login_complete(&self, callback_url: String) -> Result<Account> {
        let _login = self.login.lock().await;
        let login = self.pending_login.lock().await.take().ok_or_else(|| {
            Error::new(
                ambra_provider_api::ErrorCode::InvalidRequest,
                "Start TIDAL sign-in before completing it",
            )
        })?;
        self.set(Some(
            TidalProvider::complete_login(login, &callback_url).await?,
        ));
        Ok(self.current())
    }
    async fn login_cancel(&self) -> Result<()> {
        self.pending_login.lock().await.take();
        Ok(())
    }
    async fn logout(&self) -> Result<()> {
        let _login = self.login.lock().await;
        self.pending_login.lock().await.take();
        let _credentials = service_auth::credentials_guard();
        service_auth::set_disconnected(ID, true)?;
        self.set(None);
        service_auth::remove(ambra_provider_api::support::storage::config_path(
            "tidal-session.json",
        ))?;
        Ok(())
    }
    async fn track(&self, track_id: String) -> Result<TrackMetadata> {
        Ok(self.session()?.track_metadata(&track_id).await?)
    }
    async fn album_tracks(&self, album_id: String, concurrency: usize) -> Result<AlbumTracks> {
        let mut album = AlbumTracks::default();
        for (id, result) in self
            .session()?
            .album_tracks(&album_id, concurrency.clamp(1, 32))
            .await?
        {
            match result {
                Ok(track) => album.tracks.push(track),
                Err(error) => album.failed.push((id, error.to_string())),
            }
        }
        Ok(album)
    }
    async fn album_track_ids(&self, album_id: String) -> Result<Vec<String>> {
        Ok(self.session()?.album_track_ids(&album_id).await?)
    }
    async fn album_upc(&self, album_id: String) -> Result<Option<String>> {
        Ok(self.session()?.album_upc(&album_id).await?)
    }
    async fn album_from_link(&self, link: String) -> Result<Option<String>> {
        Ok(tidal_album_id(&link))
    }
    async fn artist(&self, artist_id: String) -> Result<CatalogArtist> {
        Ok(self.session()?.artist_details(&artist_id).await?)
    }
    async fn artist_profile(&self, artist_id: String) -> Result<ArtistProfileMetadata> {
        Ok(self.session()?.artist_profile(&artist_id).await?)
    }
    async fn artist_albums(
        &self,
        artist_id: String,
        offset: u32,
        limit: u32,
    ) -> Result<CatalogAlbumsPage> {
        Ok(self
            .session()?
            .artist_albums(&artist_id, offset, limit)
            .await?)
    }
    async fn search_tracks(&self, query: String, limit: u32, offset: u32) -> Result<SearchPage> {
        Ok(self.session()?.search_tracks(&query, limit, offset).await?)
    }
    async fn search_catalog(&self, query: String, limit: u32) -> Result<CatalogSearchPage> {
        Ok(self.session()?.search_catalog(&query, limit).await?)
    }
    async fn playback_source(
        &self,
        track_id: String,
        quality: Option<Quality>,
        duration_seconds: Option<u64>,
    ) -> Result<PlaybackSource> {
        let session = self.session()?;
        if let Some(quality) = quality {
            let tier = quality_tier(quality);
            let duration = match duration_seconds {
                Some(value) => value,
                None => session.track_metadata(&track_id).await?.duration_seconds,
            };
            let download = session.download_source(&track_id, tier, duration).await?;
            return Ok(location(
                download.source,
                download.quality,
                download.sampling_rate_khz,
                download.bit_depth,
            ));
        }
        let source = match duration_seconds {
            Some(value) => {
                session
                    .playback_source_with_duration(&track_id, value)
                    .await?
            }
            None => session.playback_source(&track_id).await?,
        };
        // Only labels; a song plays without them.
        let metadata = session.playback_metadata(&track_id).await.ok();
        Ok(location(
            source,
            metadata.as_ref().map(|metadata| metadata.quality.clone()).unwrap_or_default(),
            metadata.as_ref().and_then(|metadata| metadata.maximum_sampling_rate_khz),
            metadata.as_ref().and_then(|metadata| metadata.maximum_bit_depth),
        ))
    }
    async fn playback_metadata(&self, track_id: String) -> Result<TrackPlaybackMetadata> {
        Ok(self.session()?.playback_metadata(&track_id).await?)
    }
    async fn loudness(&self, track_id: String) -> Result<Loudness> {
        Ok(self.session()?.loudness(&track_id).await)
    }
    async fn playlists(&self) -> Result<Vec<ServicePlaylist>> {
        Ok(self.session()?.playlists().await?)
    }
    async fn playlist(&self, id: String) -> Result<PlaylistContents> {
        Ok(self.session()?.playlist(&id).await?)
    }
    async fn playlist_add(&self, id: String, track_id: String, revision: String) -> Result<()> {
        Ok(self
            .session()?
            .add_playlist_track(&id, &track_id, &revision)
            .await?)
    }
    async fn playlist_remove(
        &self,
        id: String,
        entries: Vec<PlaylistEntry>,
        revision: String,
    ) -> Result<()> {
        Ok(self
            .session()?
            .remove_playlist_tracks(&id, &entries, &revision)
            .await?)
    }
    async fn playlist_move(
        &self,
        id: String,
        moves: Vec<PlaylistMove>,
        _entries: Vec<PlaylistEntry>,
        revision: String,
    ) -> Result<()> {
        Ok(self
            .session()?
            .move_playlist_tracks(&id, &moves, &revision)
            .await?)
    }
    async fn playlist_rename(&self, id: String, name: String, revision: String) -> Result<()> {
        Ok(self
            .session()?
            .rename_playlist(&id, &name, &revision)
            .await?)
    }
    async fn playlist_delete(&self, id: String) -> Result<()> {
        Ok(self.session()?.delete_playlist(&id).await?)
    }
    async fn recommendations(&self) -> Result<Recommendations> {
        Ok(self.session()?.recommendations().await?)
    }
    async fn recommendation_tracks(
        &self,
        id: String,
        _recent_track_ids: Vec<String>,
    ) -> Result<Vec<TrackMetadata>> {
        Ok(self.session()?.recommendation_tracks(&id).await?)
    }
    async fn track_credits(&self, track_id: String) -> Result<Vec<CreditGroup>> {
        Ok(self.session()?.track_credits(&track_id).await?)
    }
    async fn album_info(&self, album_id: String) -> Result<AlbumInfo> {
        Ok(self.session()?.album_info(&album_id).await?)
    }
}

fn tidal_album_id(link: &str) -> Option<String> {
    let link = link.trim();
    let without_scheme = link
        .strip_prefix("https://")
        .or_else(|| link.strip_prefix("http://"))?;
    let (host, path) = without_scheme.split_once('/')?;
    let host = host.split(':').next()?.to_ascii_lowercase();
    if !matches!(
        host.as_str(),
        "tidal.com" | "www.tidal.com" | "listen.tidal.com"
    ) {
        return None;
    }

    let clean_path = path.split(['?', '#']).next()?;
    let segments = clean_path.split('/').collect::<Vec<_>>();
    segments
        .windows(2)
        .find(|segments| segments[0] == "album" && !segments[1].is_empty())
        .map(|segments| segments[1])
        .filter(|album_id| album_id.chars().all(|character| character.is_ascii_digit()))
        .map(str::to_owned)
}

#[cfg(test)]
mod link_tests {
    use super::tidal_album_id;
    #[test]
    fn extracts_tidal_album_id_from_supported_links() {
        assert_eq!(
            tidal_album_id("https://tidal.com/browse/album/353416032?u"),
            Some("353416032".to_owned())
        );
        assert_eq!(
            tidal_album_id("https://listen.tidal.com/album/12345"),
            Some("12345".to_owned())
        );
    }

    #[test]
    fn rejects_non_tidal_and_non_album_links() {
        assert_eq!(tidal_album_id("https://example.com/album/12345"), None);
        assert_eq!(tidal_album_id("https://tidal.com/browse/track/12345"), None);
    }
}

#[cfg(test)]
mod source_tests {
    use super::*;

    #[test]
    fn download_quality_uses_tidal_tiers() {
        assert_eq!(quality_tier(Quality::Max), "HI_RES_LOSSLESS");
        assert_eq!(quality_tier(Quality::HiRes), "HI_RES_LOSSLESS");
        assert_eq!(quality_tier(Quality::Cd), "LOSSLESS");
        assert_eq!(quality_tier(Quality::Lossy), "HIGH");
    }

    #[test]
    fn direct_and_dash_sources_keep_their_locations_and_timing() {
        let direct = location(
            provider::PlaybackSource::Direct {
                url: "https://example.test/song.flac".into(),
                mime_type: "audio/flac".into(),
            },
            "FLAC".into(),
            Some(96.0),
            Some(24),
        );
        assert!(matches!(direct.location, Location::Url { .. }));
        assert_eq!(direct.sampling_rate_khz, Some(96.0));
        assert_eq!(direct.bit_depth, Some(24));

        let dash = location(
            provider::PlaybackSource::Dash {
                initialization_url: "https://example.test/init".into(),
                media_url_template: "https://example.test/$Number$".into(),
                mime_type: "audio/mp4".into(),
                codecs: "flac".into(),
                bandwidth: Some(1000),
                timescale: 44100,
                segment_duration: 176128,
                start_number: 1,
                segment_count: Some(2),
                track_duration_seconds: 8.0,
            },
            "FLAC".into(),
            None,
            None,
        );
        let Location::Segmented(segments) = dash.location else {
            panic!("DASH must be segmented")
        };
        assert_eq!(segments.segment_count, Some(2));
        assert_eq!(segments.track_duration_seconds, 8.0);
    }
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    ambra_provider_api::plugin::run(ID, env!("CARGO_PKG_VERSION"), Arc::new(Tidal::default())).await
}
