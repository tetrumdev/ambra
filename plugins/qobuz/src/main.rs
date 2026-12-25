//! Qobuz for Ambra Server. The server starts this program and calls it over a private socket.
mod provider;

use ambra_provider_api::{credits, loudness, models, playlists, recommendations, support};
use ambra_provider_api::{
    Error, Provider, ProviderId, Result,
    credits::{AlbumInfo, CreditGroup},
    loudness::Loudness,
    methods::{Account, AlbumTracks, Audio, Location, LoginStart, PlaybackSource, Quality},
    models::{ArtistProfileMetadata, CatalogAlbumsPage, CatalogArtist, CatalogSearchPage, SearchPage, TrackMetadata},
    playlists::{PlaylistContents, PlaylistEntry, PlaylistMove, ServicePlaylist},
    recommendations::{MixArtwork, Recommendations},
};
use futures_util::StreamExt;
use provider::{PlaybackLocation, QobuzLogin, QobuzProvider};
use std::sync::{Arc, RwLock};
use tokio::sync::Mutex;

pub const ID: ProviderId = ProviderId::from_static("qobuz");
const CAPABILITIES: [&str; 12] = [
    "search", "catalog", "playback", "downloads", "playlists", "playlistEdit", "recommendations", "radio", "credits", "biography",
    "artworkUpgrade", "flacStreams",
];

#[derive(Default)]
struct Qobuz {
    session: RwLock<Option<QobuzProvider>>,
    pending_login: Mutex<Option<QobuzLogin>>,
    /// Signing in, out and restoring happen one at a time.
    login: Mutex<()>,
}

impl Qobuz {
    /// Calls own a cheap clone; signing out can remove the active session.
    fn session(&self) -> Result<QobuzProvider> {
        self.session.read().unwrap_or_else(|e| e.into_inner()).clone().ok_or_else(Error::not_signed_in)
    }
    fn set(&self, session: Option<QobuzProvider>) {
        *self.session.write().unwrap_or_else(|e| e.into_inner()) = session;
    }
    fn current(&self) -> Account {
        let Ok(session) = self.session() else { return Account::default() };
        let entitlements = session.entitlements();
        let mut capabilities: Vec<String> = CAPABILITIES.map(str::to_owned).into();
        if entitlements.lossless_streaming || entitlements.hires_streaming {
            capabilities.push("lossless".into());
        }
        Account { signed_in: true, capabilities, entitlements: serde_json::to_value(entitlements).ok() }
    }
}

fn qobuz_quality(quality: Quality) -> qbz_models::Quality {
    match quality {
        Quality::Max => qbz_models::Quality::UltraHiRes,
        Quality::HiRes => qbz_models::Quality::HiRes,
        Quality::Cd => qbz_models::Quality::Lossless,
        Quality::Lossy => qbz_models::Quality::Mp3,
    }
}

async fn source(session: &QobuzProvider, track_id: &str, quality: Option<Quality>) -> Result<provider::PlaybackSource> {
    Ok(match quality {
        Some(quality) => session.download_source(track_id, qobuz_quality(quality)).await?,
        None => session.playback_source(track_id).await?,
    })
}

impl Provider for Qobuz {
    async fn restore(&self) -> Result<Account> {
        let _login = self.login.lock().await;
        if self.session().is_err() {
            self.set(QobuzProvider::authenticate_if_configured().await?);
        }
        Ok(self.current())
    }
    async fn account(&self, _live: bool) -> Result<Account> {
        Ok(self.current())
    }
    async fn login_start(&self, _browser: bool) -> Result<LoginStart> {
        let _login = self.login.lock().await;
        if self.session().is_ok() {
            return Ok(LoginStart { connected: true, url: None });
        }
        let (login, url) = QobuzProvider::start_login().await?;
        *self.pending_login.lock().await = Some(login);
        Ok(LoginStart { connected: false, url: Some(url) })
    }
    async fn login_complete(&self, callback_url: String) -> Result<Account> {
        let _login = self.login.lock().await;
        let login = self.pending_login.lock().await.take()
            .ok_or_else(|| Error::new(ambra_provider_api::ErrorCode::InvalidRequest, "Start service sign-in before completing it"))?;
        self.set(Some(QobuzProvider::complete_login(login, &callback_url).await?));
        Ok(self.current())
    }
    async fn login_cancel(&self) -> Result<()> {
        self.pending_login.lock().await.take();
        Ok(())
    }
    async fn logout(&self) -> Result<()> {
        let _login = self.login.lock().await;
        self.pending_login.lock().await.take();
        QobuzProvider::forget(|| self.set(None))?;
        Ok(())
    }

    async fn track(&self, track_id: String) -> Result<TrackMetadata> {
        Ok(self.session()?.track_metadata(&track_id).await?)
    }
    async fn album_tracks(&self, album_id: String, concurrency: usize) -> Result<AlbumTracks> {
        let mut album = AlbumTracks::default();
        for (id, track) in self.session()?.album_tracks(&album_id, concurrency.clamp(1, 32)).await? {
            match track {
                Ok(track) => album.tracks.push(track),
                Err(error) => album.failed.push((id, error.to_string())),
            }
        }
        Ok(album)
    }
    async fn album_track_ids(&self, album_id: String) -> Result<Vec<String>> {
        Ok(self.session()?.album_track_ids(&album_id).await?)
    }
    async fn album_from_link(&self, link: String) -> Result<Option<String>> {
        Ok(provider::album_id_from_link(&link))
    }
    async fn artist(&self, artist_id: String) -> Result<CatalogArtist> {
        Ok(self.session()?.artist_details(&artist_id).await?)
    }
    async fn artist_profile(&self, artist_id: String) -> Result<ArtistProfileMetadata> {
        Ok(self.session()?.artist_profile(&artist_id).await?)
    }
    async fn artist_albums(&self, artist_id: String, offset: u32, limit: u32) -> Result<CatalogAlbumsPage> {
        Ok(self.session()?.artist_albums(&artist_id, offset, limit).await?)
    }
    async fn search_tracks(&self, query: String, limit: u32, offset: u32) -> Result<SearchPage> {
        Ok(self.session()?.search_tracks(&query, limit, offset).await?)
    }
    async fn search_catalog(&self, query: String, limit: u32) -> Result<CatalogSearchPage> {
        Ok(self.session()?.search_catalog(&query, limit).await?)
    }
    async fn track_radio(&self, track_id: String, limit: usize) -> Result<Vec<TrackMetadata>> {
        let id = provider::validate_track_id(&track_id)?;
        Ok(self.session()?.track_radio(id, limit).await?)
    }

    async fn playback_source(&self, track_id: String, quality: Option<Quality>, _duration_seconds: Option<u64>) -> Result<PlaybackSource> {
        let source = source(&self.session()?, &track_id, quality).await?;
        Ok(PlaybackSource {
            location: match source.location {
                PlaybackLocation::Direct(url) => Location::Url { url },
                PlaybackLocation::Cmaf(_) => Location::Stream,
            },
            mime_type: source.mime_type,
            quality: source.quality,
            sampling_rate_khz: source.sampling_rate_khz,
            bit_depth: source.bit_depth,
        })
    }
    async fn loudness(&self, track_id: String) -> Result<Loudness> {
        Ok(self.session()?.loudness(&track_id).await)
    }
    async fn open_audio(&self, track_id: String, quality: Option<Quality>) -> Result<Audio> {
        let session = self.session()?;
        let source = source(&session, &track_id, quality).await?;
        // The source can only have changed to a direct one if the short cache expired in between.
        let PlaybackLocation::Cmaf(cmaf) = source.location else {
            return Err(Error::new(ambra_provider_api::ErrorCode::Conflict, "This track is served directly now. Ask for its source again"));
        };
        Ok(Audio {
            mime_type: source.mime_type,
            length: cmaf.content_length(),
            quality: Some(source.quality),
            container: Some("flac".into()),
            loudness: Box::pin(async move { session.loudness(&track_id).await }),
            read: Box::new(move |range| cmaf.bytes(range).boxed()),
        })
    }

    async fn playlists(&self) -> Result<Vec<ServicePlaylist>> {
        Ok(self.session()?.playlists().await?)
    }
    async fn playlist(&self, id: String) -> Result<PlaylistContents> {
        Ok(self.session()?.playlist(&id).await?)
    }
    async fn playlist_add(&self, id: String, track_id: String, revision: String) -> Result<()> {
        Ok(self.session()?.add_playlist_track(&id, &track_id, &revision).await?)
    }
    async fn playlist_remove(&self, id: String, entries: Vec<PlaylistEntry>, revision: String) -> Result<()> {
        Ok(self.session()?.remove_playlist_tracks(&id, &entries, &revision).await?)
    }
    async fn playlist_move(&self, id: String, moves: Vec<PlaylistMove>, entries: Vec<PlaylistEntry>, _revision: String) -> Result<()> {
        Ok(self.session()?.move_playlist_tracks(&id, &moves, &entries).await?)
    }
    async fn playlist_rename(&self, id: String, name: String, revision: String) -> Result<()> {
        Ok(self.session()?.rename_playlist(&id, &name, &revision).await?)
    }
    async fn playlist_delete(&self, id: String) -> Result<()> {
        Ok(self.session()?.delete_playlist(&id).await?)
    }

    async fn recommendations(&self) -> Result<Recommendations> {
        Ok(self.session()?.recommendations().await?)
    }
    async fn recommendation_tracks(&self, id: String, recent_track_ids: Vec<String>) -> Result<Vec<TrackMetadata>> {
        Ok(self.session()?.recommendation_tracks(&id, &numeric(&recent_track_ids)).await?)
    }
    async fn recommendation_artwork(&self, id: String, recent_track_ids: Vec<String>) -> Result<MixArtwork> {
        if !QobuzProvider::is_daily_mix(&id) {
            return Err(Error::unsupported("artwork for this mix"));
        }
        Ok(self.session()?.daily_mix_artwork(&id, &numeric(&recent_track_ids)).await?)
    }

    async fn track_credits(&self, track_id: String) -> Result<Vec<CreditGroup>> {
        Ok(self.session()?.track_credits(&track_id).await?)
    }
    async fn album_info(&self, album_id: String) -> Result<AlbumInfo> {
        Ok(self.session()?.album_info(&album_id).await?)
    }
    async fn album_id_by_upc(&self, upc: String) -> Result<Option<String>> {
        Ok(self.session()?.album_id_by_upc(&upc).await?)
    }
    async fn album_artwork_by_upc(&self, upc: String) -> Result<Option<String>> {
        Ok(self.session()?.exact_album_artwork_by_upc(&upc).await?)
    }
}

fn numeric(ids: &[String]) -> Vec<u64> {
    ids.iter().filter_map(|id| id.parse().ok()).collect()
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    ambra_provider_api::plugin::run(ID, env!("CARGO_PKG_VERSION"), Arc::new(Qobuz::default())).await
}
