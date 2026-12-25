mod recommendations;
mod cmaf;
mod credits;
mod playlists;

use std::{
    collections::HashMap,
    env, fs,
    io,
    path::{Path, PathBuf},
    sync::{Arc, Weak},
    time::{Duration, Instant},
};

use futures_util::{StreamExt, stream};
use qbz_models::{Album, AlbumSummary, Artist, Entitlements, Quality, Track, UserSession};
use qbz_qobuz::{ApiError, QobuzClient, cmaf::setup_streaming_with_http, performers::parse_performers};

use self::cmaf::CmafSource;
use tokio::sync::Mutex;

use crate::{ID, support::upc::same_release_upc};
use crate::loudness::Loudness;
use crate::models::{
    AlbumMetadata, ArtistMetadata, CatalogAlbum, PlaybackKind, PlaybackMetadata, SearchPage,
    TrackMetadata, search_next_offset,
};

const PLAYBACK_SOURCE_TTL: Duration = Duration::from_secs(30 * 60);
const OAUTH_REDIRECT_URL: &str = "http://127.0.0.1:8788/qobuz";

pub type ProviderResult<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Clone)]
pub struct QobuzProvider {
    client: Arc<QobuzClient>,
    cdn: reqwest::Client,
    entitlements: Entitlements,
    preferred_quality: Quality,
    playback_sources: Arc<Mutex<HashMap<String, CachedPlaybackSource>>>,
    playback_fetches: Arc<Mutex<HashMap<String, Weak<Mutex<()>>>>>,
    albums: Arc<Mutex<HashMap<String, Album>>>,
    /// Tracks without loudness values are remembered too, so each is asked about once.
    loudness: Arc<Mutex<HashMap<String, Loudness>>>,
    recommendation_cache: Arc<crate::recommendations::Cache>,
    daily_mix: Arc<crate::recommendations::Cached<Arc<recommendations::DailyMix>, bool>>,
    track_metadata_cache: Arc<Mutex<HashMap<String, TrackMetadata>>>,
    track_metadata_cache_path: Arc<PathBuf>,
}

pub struct QobuzLogin {
    client: QobuzClient,
}

#[derive(Clone)]
pub enum PlaybackLocation {
    Direct(String),
    Cmaf(Arc<CmafSource>),
}

#[derive(Clone)]
pub struct PlaybackSource {
    pub location: PlaybackLocation,
    pub mime_type: String,
    pub quality: String,
    pub sampling_rate_khz: Option<f64>,
    pub bit_depth: Option<u32>,
}

struct CachedPlaybackSource {
    source: PlaybackSource,
    cached_at: Instant,
}

impl QobuzProvider {
    /// Uses the saved session or AMBRA_QOBUZ_USER_AUTH_TOKEN; none is not an error.
    pub async fn authenticate_if_configured() -> ProviderResult<Option<Self>> {
        if crate::support::service_auth::disconnected(ID) { return Ok(None); }
        let environment_token = env::var("AMBRA_QOBUZ_USER_AUTH_TOKEN")
            .ok()
            .filter(|token| !token.trim().is_empty());
        let saved_session = if environment_token.is_none() && session_path().is_file() {
            Some(load_session()?)
        } else {
            None
        };
        if saved_session.is_none() && environment_token.is_none() {
            return Ok(None);
        }

        let client = QobuzClient::new()?;
        client.init().await?;

        let session = if let Some(token) = environment_token {
            client.login_with_token(token.trim()).await?
        } else if let Some(session) = saved_session {
            client.login_with_token(&session.user_auth_token).await?
        } else {
            return Ok(None);
        };
        save_session(&session)?;

        eprintln!("Qobuz logged in as {}", session.display_name);
        Ok(Some(Self::from_client(client, session.entitlements)?))
    }

    pub async fn start_login() -> ProviderResult<(QobuzLogin, String)> {
        let client = QobuzClient::new()?;
        client.init().await?;
        let app_id = client.app_id().await?;
        let login_url = format!(
            "https://www.qobuz.com/signin/oauth?ext_app_id={app_id}&redirect_url={}",
            urlencoding::encode(OAUTH_REDIRECT_URL)
        );
        Ok((QobuzLogin { client }, login_url))
    }

    pub async fn complete_login(login: QobuzLogin, callback_url: &str) -> ProviderResult<Self> {
        let code = oauth_code(callback_url.trim()).ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "No Qobuz OAuth code found")
        })?;
        let session = login.client.login_with_oauth_code(&code).await?;
        crate::support::service_auth::set_disconnected(ID, false)?;
        save_session(&session)?;
        eprintln!("Qobuz logged in as {}", session.display_name);
        Self::from_client(login.client, session.entitlements)
    }

    /// Marks the sign-out first, so a request in flight can't write the credentials back.
    pub fn forget(clear: impl FnOnce()) -> io::Result<()> {
        let _credentials = crate::support::service_auth::credentials_guard();
        crate::support::service_auth::set_disconnected(ID, true)?;
        clear();
        crate::support::service_auth::remove(session_path())
    }

    fn from_client(client: QobuzClient, entitlements: Entitlements) -> ProviderResult<Self> {
        let track_metadata_cache_path = track_metadata_cache_path();
        let track_metadata_cache = load_track_metadata_cache(&track_metadata_cache_path);

        Ok(Self {
            client: Arc::new(client),
            cdn: crate::support::http_client::builder()
                .connect_timeout(Duration::from_secs(10))
                .no_gzip()
                .build()?,
            preferred_quality: preferred_quality(&entitlements),
            entitlements,
            playback_sources: Arc::new(Mutex::new(HashMap::new())),
            playback_fetches: Arc::new(Mutex::new(HashMap::new())),
            albums: Arc::new(Mutex::new(HashMap::new())),
            loudness: Arc::new(Mutex::new(HashMap::new())),
            track_metadata_cache: Arc::new(Mutex::new(track_metadata_cache)),
            recommendation_cache: Arc::default(),
            daily_mix: Arc::default(),
            track_metadata_cache_path: Arc::new(track_metadata_cache_path),
        })
    }

    pub async fn album_track_ids(&self, album_id: &str) -> ProviderResult<Vec<String>> {
        validate_album_id(album_id)?;
        let album = self.client.get_album(album_id).await?;
        let track_ids = album
            .tracks
            .as_ref()
            .map(|tracks| {
                tracks
                    .items
                    .iter()
                    .map(|track| track.id.to_string())
                    .collect()
            })
            .unwrap_or_default();
        self.albums.lock().await.insert(album_id.to_owned(), album);
        Ok(track_ids)
    }

    pub async fn artist_details(
        &self,
        artist_id: &str,
    ) -> ProviderResult<crate::models::CatalogArtist> {
        let id = artist_id
            .parse::<u64>()
            .map_err(|_| io::Error::other("Invalid Qobuz artist ID"))?;
        let artist = self.client.get_artist(id, false).await?;
        Ok(crate::models::CatalogArtist {
            id: format!("qobuz:{}", artist.id),
            provider: ID,
            name: artist.name,
            image_url: artist.image.and_then(|image| image.best().cloned()),
        })
    }

    pub async fn artist_profile(
        &self,
        artist_id: &str,
    ) -> ProviderResult<crate::models::ArtistProfileMetadata> {
        use crate::models::{ArtistProfileMetadata, CatalogArtist};
        let id = artist_id
            .parse::<u64>()
            .map_err(|_| io::Error::other("Invalid Qobuz artist ID"))?;
        let (page, basic) = tokio::join!(
            self.client.get_artist_page(id, None),
            self.artist_details(artist_id)
        );
        let page = page?;
        let image_url = basic
            .ok()
            .and_then(|artist| artist.image_url);
        let biography = page.biography;
        Ok(ArtistProfileMetadata {
            artist: CatalogArtist {
                id: format!("qobuz:{}", page.id),
                provider: ID,
                name: page.name.display,
                image_url,
            },
            biography: biography.as_ref().and_then(|bio| bio.content.clone()),
            biography_source: biography.and_then(|bio| bio.source).and_then(|source| {
                source.as_str().map(str::to_owned).or_else(|| {
                    source
                        .get("name")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_owned)
                })
            }),
            popular_track_ids: page
                .top_tracks
                .unwrap_or_default()
                .into_iter()
                .filter(|track| {
                    !track
                        .rights
                        .as_ref()
                        .is_some_and(|rights| rights.streamable == Some(false))
                })
                .take(10)
                .map(|track| track.id.to_string())
                .collect(),
            popular_tracks_error: None,
        })
    }

    pub async fn artist_albums(
        &self,
        artist_id: &str,
        offset: u32,
        limit: u32,
    ) -> ProviderResult<crate::models::CatalogAlbumsPage> {
        use crate::models::{CatalogAlbum, CatalogAlbumsPage};
        let id = artist_id
            .parse::<u64>()
            .map_err(|_| io::Error::other("Invalid Qobuz artist ID"))?;
        // The legacy /artist/get albums omit release types. Use the same groups
        // as Qobuz's artist page and paginate each group without guessing from titles.
        let artist = self.client.get_artist_page(id, None).await?;
        let groups: Vec<_> = artist
            .releases
            .unwrap_or_default()
            .into_iter()
            .filter(|group| group.release_type != "awardedRelease")
            .collect();
        let pages = futures_util::future::try_join_all(groups.iter().map(|group| async {
            let page = self
                .client
                .get_releases_grid(id, &group.release_type, limit, offset, None)
                .await?;
            Ok::<_, qbz_qobuz::ApiError>((group.release_type.clone(), page))
        }))
        .await?;
        let next_offset = pages
            .iter()
            .filter_map(|(_, page)| {
                (page.has_more && !page.items.is_empty())
                    .then(|| offset.saturating_add(page.items.len() as u32))
            })
            .max();
        let albums = pages
            .into_iter()
            .flat_map(|(release_type, page)| {
                page.items
                    .into_iter()
                    .map(move |album| (release_type.clone(), album))
            })
            .filter(|(_, album)| {
                !album
                    .rights
                    .as_ref()
                    .is_some_and(|rights| rights.streamable == Some(false))
            })
            .map(|(release_type, album)| CatalogAlbum {
                artists: vec![album.artist.as_ref().map_or_else(
                    || ArtistMetadata {
                        provider_id: id.to_string(),
                        name: artist.name.display.clone(),
                        image_url: None,
                    },
                    |credit| ArtistMetadata {
                        provider_id: credit.id.to_string(),
                        name: credit.name.display.clone(),
                        image_url: None,
                    },
                )],
                id: format!("qobuz:{}", album.id),
                provider: ID,
                title: album.title,
                artist: album
                    .artist
                    .map(|artist| artist.name.display)
                    .unwrap_or_else(|| artist.name.display.clone()),
                image_url: album.image.and_then(|image| image.best().cloned()),
                upc: None,
                release_date: album
                    .dates
                    .and_then(|dates| dates.original.or(dates.stream)),
                release_type: Some(release_type),
                version: album.version,
                explicit: album.parental_warning,
                maximum_bit_depth: album
                    .audio_info
                    .as_ref()
                    .and_then(|audio| audio.maximum_bit_depth),
                maximum_sampling_rate_khz: album
                    .audio_info
                    .and_then(|audio| audio.maximum_sampling_rate)
                    .and_then(normalize_sampling_rate),
            })
            .collect();
        Ok(CatalogAlbumsPage {
            albums,
            next_offset,
        })
    }

    pub async fn search_catalog(
        &self,
        query: &str,
        limit: u32,
    ) -> ProviderResult<crate::models::CatalogSearchPage> {
        use crate::models::{CatalogArtist, CatalogSearchPage};
        let response = self.client.catalog_search(query, limit, 0).await?;
        if !response.get("tracks").is_some()
            && !response.get("artists").is_some()
            && !response.get("albums").is_some()
        {
            return Err(io::Error::other("Qobuz catalog search did not return a catalog").into());
        }
        let items = |section: &str| {
            response
                .get(section)
                .and_then(|v| v.get("items"))
                .cloned()
                .unwrap_or_else(|| serde_json::json!([]))
        };
        let tracks: Vec<Track> = serde_json::from_value(items("tracks"))?;
        let artists: Vec<Artist> = serde_json::from_value(items("artists"))?;
        let albums: Vec<Album> = serde_json::from_value(items("albums"))?;
        Ok(CatalogSearchPage {
            tracks: tracks
                .into_iter()
                .filter(Track::is_streamable)
                .map(map_search_track)
                .collect(),
            artists: artists
                .into_iter()
                .map(|artist| CatalogArtist {
                    id: format!("qobuz:{}", artist.id),
                    provider: ID,
                    name: artist.name,
                    image_url: artist.image.and_then(|image| image.best().cloned()),
                })
                .collect(),
            albums: albums
                .into_iter()
                .filter(|album| album.streamable != Some(false))
                .map(catalog_album)
                .collect(),
        })
    }

    pub async fn search_tracks(
        &self,
        query: &str,
        limit: u32,
        offset: u32,
    ) -> ProviderResult<SearchPage> {
        let page = self
            .client
            .search_tracks(query, limit, offset, None)
            .await?;
        let next_offset = search_next_offset(offset, page.items.len(), page.total);
        let tracks = page
            .items
            .into_iter()
            .filter(Track::is_streamable)
            .map(map_search_track)
            .collect();
        Ok(SearchPage {
            tracks,
            track_ids: Vec::new(),
            next_offset,
        })
    }

    pub async fn exact_album_artwork_by_upc(&self, upc: &str) -> ProviderResult<Option<String>> {
        let albums = self.client.search_albums(upc, 10, 0, None).await?;
        Ok(albums
            .items
            .into_iter()
            .find(|album| {
                album
                    .upc
                    .as_deref()
                    .is_some_and(|candidate| same_release_upc(upc, candidate))
            })
            .and_then(|album| album.image.best().cloned())
            .and_then(|url| qobuz_max_artwork_url(&url)))
    }

    pub async fn track_metadata(&self, track_id: &str) -> ProviderResult<TrackMetadata> {
        let numeric_track_id = validate_track_id(track_id)?;

        {
            let cache = self.track_metadata_cache.lock().await;
            if let Some(cached) = cache.get(track_id) {
                return Ok(cached.clone());
            }
        }

        let track = self.client.get_track(numeric_track_id).await?;
        if !track.is_streamable() {
            return Err(io::Error::other("Qobuz reports that this track is not streamable").into());
        }

        let full_album = match track.album.as_ref() {
            Some(summary) => self.album(&summary.id).await.ok(),
            None => None,
        };
        let playback_source = self.playback_source(track_id).await?;
        let metadata = map_track(track_id, track, full_album.as_ref(), &playback_source);
        self.remember_metadata(track_id, &metadata).await;
        Ok(metadata)
    }

    /// The album response already embeds each track, so only the stream
    /// lookup remains per track instead of a full track request as well.
    pub async fn album_tracks(
        &self,
        album_id: &str,
        concurrency: usize,
    ) -> ProviderResult<Vec<(String, ProviderResult<TrackMetadata>)>> {
        validate_album_id(album_id)?;
        let album = self.album(album_id).await?;
        let summary = AlbumSummary {
            id: album.id.clone(),
            title: album.title.clone(),
            image: album.image.clone(),
            label: album.label.clone(),
            genre: album.genre.clone(),
            release_date_original: album.release_date_original.clone(),
            release_date_stream: album.release_date_stream.clone(),
            artist: Some(album.artist.clone()),
            version: album.version.clone(),
            streamable: album.streamable,
            streamable_at: None,
        };
        let tracks = album
            .tracks
            .as_ref()
            .map(|tracks| tracks.items.clone())
            .unwrap_or_default();
        let album = &album;
        let summary = &summary;
        Ok(stream::iter(tracks)
            .map(|mut track| async move {
                let track_id = track.id.to_string();
                let cached = self.track_metadata_cache.lock().await.get(&track_id).cloned();
                if let Some(metadata) = cached {
                    return (track_id, Ok(metadata));
                }
                if !track.is_streamable() {
                    let error = io::Error::other("Qobuz reports that this track is not streamable");
                    return (track_id, Err(error.into()));
                }
                // Tracks nested in an album response omit their album summary.
                track.album.get_or_insert_with(|| summary.clone());
                let result = match self.playback_source(&track_id).await {
                    Ok(source) => {
                        let metadata = map_track(&track_id, track, Some(album), &source);
                        self.remember_metadata(&track_id, &metadata).await;
                        Ok(metadata)
                    }
                    Err(error) => Err(error),
                };
                (track_id, result)
            })
            .buffered(concurrency)
            .collect()
            .await)
    }

    async fn remember_metadata(&self, track_id: &str, metadata: &TrackMetadata) {
        self.track_metadata_cache
            .lock()
            .await
            .insert(track_id.to_owned(), metadata.clone());
        crate::support::write_behind::schedule(
            self.track_metadata_cache.clone(),
            self.track_metadata_cache_path.clone(),
            "Qobuz metadata cache",
            save_track_metadata_cache,
        );
    }

    /// The track's ReplayGain values, and its album's. Qobuz reports no album gain, so it is
    /// worked out from the album's tracks: without it, album normalization would level each
    /// song on its own and flatten the album's dynamics.
    pub async fn loudness(&self, track_id: &str) -> Loudness {
        if let Some(loudness) = self.loudness.lock().await.get(track_id).copied() {
            return loudness;
        }
        let Ok(numeric_track_id) = validate_track_id(track_id) else {
            return Loudness::default();
        };
        // A failed lookup may succeed later, so only an answer is remembered.
        let Ok(track) = self.client.get_track(numeric_track_id).await else {
            return Loudness::default();
        };
        let mut loudness = track_loudness(&track);
        let album_id = track.album.as_ref().map(|album| album.id.clone()).filter(|id| !id.is_empty());
        if let Some(album_id) = album_id
            && let Ok(album) = self.album(&album_id).await
            && let Some((gain, peak)) = album_loudness(album.tracks.iter().flat_map(|tracks| &tracks.items).map(|track| {
                let info = track.audio_info.as_ref();
                (
                    f64::from(track.duration),
                    info.and_then(|info| info.replaygain_track_gain),
                    info.and_then(|info| info.replaygain_track_peak),
                )
            }))
        {
            loudness.album_gain_db = Some(gain);
            loudness.album_peak = peak;
        }
        self.loudness
            .lock()
            .await
            .insert(track_id.to_owned(), loudness);
        loudness
    }

    pub async fn playback_source(&self, track_id: &str) -> ProviderResult<PlaybackSource> {
        let numeric_track_id = validate_track_id(track_id)?;

        if let Some(source) = self.cached_source(track_id).await {
            return Ok(source);
        }

        // Coalesce hover/queue warming with an overlapping play click, while
        // allowing different tracks to resolve independently.
        let fetch_lock = {
            let mut fetches = self.playback_fetches.lock().await;
            fetches.retain(|_, lock| lock.strong_count() > 0);
            if let Some(lock) = fetches.get(track_id).and_then(Weak::upgrade) {
                lock
            } else {
                let lock = Arc::new(Mutex::new(()));
                fetches.insert(track_id.to_owned(), Arc::downgrade(&lock));
                lock
            }
        };
        let _guard = fetch_lock.lock().await;

        if let Some(source) = self.cached_source(track_id).await {
            return Ok(source);
        }

        let source = self.resolve_source(numeric_track_id, self.preferred_quality).await?;
        let mut cache = self.playback_sources.lock().await;
        cache.retain(|_, entry| entry.cached_at.elapsed() < PLAYBACK_SOURCE_TTL);
        if cache.len() >= 256 {
            if let Some(oldest) = cache
                .iter()
                .min_by_key(|(_, entry)| entry.cached_at)
                .map(|(key, _)| key.clone())
            {
                cache.remove(&oldest);
            }
        }
        cache.insert(
            track_id.to_owned(),
            CachedPlaybackSource {
                source: source.clone(),
                cached_at: Instant::now(),
            },
        );
        Ok(source)
    }

    async fn cached_source(&self, track_id: &str) -> Option<PlaybackSource> {
        self.playback_sources.lock().await.get(track_id)
            .filter(|entry| entry.cached_at.elapsed() < PLAYBACK_SOURCE_TTL)
            .map(|entry| entry.source.clone())
    }

    /// A fresh source, since a download can ask for a different quality.
    pub async fn download_source(&self, track_id: &str, quality: Quality) -> ProviderResult<PlaybackSource> {
        self.resolve_source(validate_track_id(track_id)?, quality.min(self.preferred_quality)).await
    }

    async fn resolve_source(&self, track_id: u64, quality: Quality) -> ProviderResult<PlaybackSource> {
        let direct_error = match self.client.get_full_stream_url(track_id, quality).await {
            Ok(stream) => {
                let fallback_mime = if stream.format_id == Quality::Mp3.id() { "audio/mpeg" } else { "audio/flac" };
                return Ok(PlaybackSource {
                    location: PlaybackLocation::Direct(stream.url),
                    mime_type: nonempty(stream.mime_type).unwrap_or_else(|| fallback_mime.to_owned()),
                    quality: stream_quality_label(stream.format_id, stream.sampling_rate, stream.bit_depth),
                    sampling_rate_khz: normalize_sampling_rate(stream.sampling_rate),
                    bit_depth: stream.bit_depth,
                });
            }
            Err(error @ (ApiError::TrackUnavailable(_) | ApiError::NoQualityAvailable))
                if quality >= Quality::Lossless
                    && (self.entitlements.lossless_streaming || self.entitlements.hires_streaming) => error,
            Err(error) => return Err(error.into()),
        };

        // Preserve the cheap seekable direct stream. When the direct catalog
        // endpoint cannot deliver audio, try the equivalent lossless CMAF tiers.
        for &tier in Quality::fallback_order().iter().filter(|&&tier| tier <= quality && tier >= Quality::Lossless) {
            match setup_streaming_with_http(&self.client, &self.cdn, track_id, tier).await {
                Ok(setup) => {
                    let rate = setup.sampling_rate.map(f64::from).unwrap_or_default();
                    return Ok(PlaybackSource {
                        mime_type: "audio/flac".to_owned(),
                        quality: stream_quality_label(setup.format_id, rate, setup.bit_depth),
                        sampling_rate_khz: normalize_sampling_rate(rate),
                        bit_depth: setup.bit_depth,
                        location: PlaybackLocation::Cmaf(Arc::new(CmafSource::new(setup, self.cdn.clone()))),
                    });
                }
                Err(ApiError::NoQualityAvailable) => continue,
                Err(ApiError::TrackUnavailable(_)) => break,
                Err(error) => return Err(error.into()),
            }
        }
        Err(direct_error.into())
    }

    pub fn entitlements(&self) -> &Entitlements {
        &self.entitlements
    }

    /// Qobuz radio from one explicitly selected track. Listening history stays local.
    pub async fn track_radio(&self, track_id: u64, limit: usize) -> ProviderResult<Vec<TrackMetadata>> {
        let radio = self.client.get_radio_track(&track_id.to_string()).await?;
        let mut seen = std::collections::HashSet::from([track_id]);
        Ok(radio.tracks.items.into_iter().filter(|track| track.is_streamable() && seen.insert(track.id))
            .take(limit).map(map_search_track).collect())
    }

    async fn album(&self, album_id: &str) -> ProviderResult<Album> {
        if let Some(album) = self.albums.lock().await.get(album_id).cloned() {
            return Ok(album);
        }
        let album = self.client.get_album(album_id).await?;
        self.albums
            .lock()
            .await
            .insert(album_id.to_owned(), album.clone());
        Ok(album)
    }
}

fn preferred_quality(entitlements: &Entitlements) -> Quality {
    if entitlements.hires_streaming || entitlements.hires_purchases_streaming || entitlements.is_member_only() {
        // Members can still hold purchased playback rights independently.
        Quality::UltraHiRes
    } else if entitlements.lossless_streaming {
        Quality::Lossless
    } else {
        Quality::Mp3
    }
}

fn catalog_album(album: Album) -> CatalogAlbum {
    CatalogAlbum {
        artists: album_artists(&album),
        id: format!("qobuz:{}", album.id),
        provider: ID,
        title: album.title,
        artist: album.artist.name,
        image_url: album.image.best().cloned(),
        upc: album.upc,
        release_type: None,
        release_date: album.release_date_original,
        version: album.version,
        explicit: album.parental_warning,
        maximum_bit_depth: album.maximum_bit_depth,
        maximum_sampling_rate_khz: album
            .maximum_sampling_rate
            .and_then(normalize_sampling_rate),
    }
}

fn map_search_track(track: Track) -> TrackMetadata {
    let track_id = track.id.to_string();
    let performer = track.performer.as_ref().map(artist_metadata);
    let artists = track_artists(track.performers.as_deref(), performer, &[]);
    let primary_artist = artists[0].clone();
    let album = track.album.as_ref().map(|summary| AlbumMetadata {
        provider_id: summary.id.clone(),
        title: summary.title.clone(),
        version: summary.version.clone(),
        artists: summary.artist.as_ref().map(artist_metadata)
            .map_or_else(|| artists.clone(), |artist| vec![artist]),
        cover_url: summary.image.best().cloned(),
        // Lets the app tell the album a song first came out on from later compilations.
        release_date: summary.release_date_original.clone(),
        label: summary.label.as_ref().map(|label| label.name.clone()),
        genres: summary
            .genre
            .as_ref()
            .map(|genre| vec![genre.name.clone()])
            .unwrap_or_default(),
        upc: None,
    });
    let quality = match (track.maximum_bit_depth, track.maximum_sampling_rate) {
        (Some(depth), Some(rate)) => stream_quality_label(
            if depth > 16 {
                if normalize_sampling_rate(rate).is_some_and(|rate| rate > 96.0) {
                    Quality::UltraHiRes.id()
                } else {
                    Quality::HiRes.id()
                }
            } else {
                Quality::Lossless.id()
            },
            rate,
            Some(depth),
        ),
        _ => {
            if track.hires {
                Quality::HiRes.label().to_owned()
            } else {
                Quality::Lossless.label().to_owned()
            }
        }
    };

    TrackMetadata {
        id: format!("qobuz:{track_id}"),
        provider: ID,
        provider_track_id: track_id.clone(),
        title: track.title,
        version: track.version,
        primary_artist,
        artists,
        album,
        duration_seconds: u64::from(track.duration),
        track_number: nonzero(track.track_number),
        disc_number: track.media_number.and_then(nonzero),
        explicit: track.parental_warning,
        isrc: track.isrc,
        copyright: track.copyright,
        quality: Some(quality),
        maximum_sampling_rate_khz: track
            .maximum_sampling_rate
            .and_then(normalize_sampling_rate),
        maximum_bit_depth: track.maximum_bit_depth,
        playback: PlaybackMetadata {
            kind: PlaybackKind::Direct,
            url: format!("/api/providers/qobuz/tracks/{track_id}/stream"),
        },
    }
}

fn map_track(
    track_id: &str,
    track: Track,
    full_album: Option<&Album>,
    source: &PlaybackSource,
) -> TrackMetadata {
    let performer = track
        .performer
        .as_ref()
        .map(artist_metadata)
        .or_else(|| full_album.map(|album| artist_metadata(&album.artist)));
    let known_album_artists = full_album.map(album_artists).unwrap_or_default();
    let artists = track_artists(track.performers.as_deref(), performer, &known_album_artists);
    let primary_artist = artists[0].clone();
    let album = track.album.as_ref().map(|summary| {
        let album_artists = full_album
            .map(album_artists)
            .filter(|artists| !artists.is_empty())
            .unwrap_or_else(|| vec![primary_artist.clone()]);
        AlbumMetadata {
            provider_id: summary.id.clone(),
            title: summary.title.clone(),
            version: full_album.and_then(|album| album.version.clone()).or_else(|| summary.version.clone()),
            artists: album_artists,
            cover_url: full_album
                .and_then(|album| album.image.best().cloned())
                .or_else(|| summary.image.best().cloned()),
            release_date: full_album.and_then(|album| {
                album
                    .dates
                    .as_ref()
                    .and_then(|dates| dates.original.clone())
                    .or_else(|| album.release_date_original.clone())
            })
            .or_else(|| summary.release_date_original.clone()),
            label: full_album
                .and_then(|album| album.label.as_ref())
                .map(|label| label.name.clone())
                .or_else(|| summary.label.as_ref().map(|label| label.name.clone())),
            genres: full_album
                .and_then(|album| album.genre.as_ref())
                .or(summary.genre.as_ref())
                .map(|genre| vec![genre.name.clone()])
                .unwrap_or_default(),
            upc: full_album.and_then(|album| album.upc.clone()),
        }
    });

    TrackMetadata {
        id: format!("qobuz:{track_id}"),
        provider: ID,
        provider_track_id: track_id.to_owned(),
        title: track.title,
        version: track.version,
        primary_artist,
        artists,
        album,
        duration_seconds: u64::from(track.duration),
        track_number: nonzero(track.track_number),
        disc_number: track.media_number.and_then(nonzero),
        explicit: track.parental_warning,
        isrc: track.isrc,
        copyright: track.copyright,
        quality: Some(source.quality.clone()),
        maximum_sampling_rate_khz: track.maximum_sampling_rate.or(source.sampling_rate_khz),
        maximum_bit_depth: track.maximum_bit_depth.or(source.bit_depth),
        playback: PlaybackMetadata {
            kind: PlaybackKind::Direct,
            url: format!("/api/providers/qobuz/tracks/{track_id}/stream"),
        },
    }
}

fn album_artists(album: &Album) -> Vec<ArtistMetadata> {
    let mut artists = vec![artist_metadata(&album.artist)];
    if let Some(contributors) = album.artists.as_ref() {
        for contributor in contributors {
            push_unique_artist(
                &mut artists,
                ArtistMetadata {
                    provider_id: contributor.id.to_string(),
                    name: contributor.name.clone(),
                    image_url: None,
                },
            );
        }
    }
    artists.retain(|artist| !artist.name.is_empty());
    artists
}

fn artist_metadata(artist: &Artist) -> ArtistMetadata {
    ArtistMetadata {
        provider_id: artist.id.to_string(),
        name: artist.name.clone(),
        image_url: artist
            .image
            .as_ref()
            .and_then(|images| images.best().cloned()),
    }
}

fn unknown_artist() -> ArtistMetadata {
    ArtistMetadata {
        provider_id: String::new(),
        name: "Unknown Artist".to_owned(),
        image_url: None,
    }
}

/// Qobuz's single `performer` is sometimes a producer rather than the act (Billy
/// Joel's "She's Got a Way" names Artie Ripp). The `performers` credits mark who
/// fronts the track, so prefer their main then featured artists, reusing IDs and
/// portraits from artists already known by name. Without such credits, keep the
/// `performer`.
///
/// Qobuz also marks publishers ("Warner Chappell Music Publishing Ltd."), producers
/// and a band's individual members as main artists. Only the act and its real
/// collaborators are performers, so the lead act always stays, featured artists stay,
/// and another main artist is dropped when it has a behind-the-scenes role, is a
/// member playing in a group's recording, or is another spelling of someone credited.
fn track_artists(
    performers: Option<&str>,
    performer: Option<ArtistMetadata>,
    album_artists: &[ArtistMetadata],
) -> Vec<ArtistMetadata> {
    let known: Vec<&ArtistMetadata> = performer.iter().chain(album_artists).collect();
    let credits = parse_performers(performers.unwrap_or_default());
    let roles = |credit: &qbz_qobuz::performers::Performer| -> Vec<String> {
        credit
            .roles
            .iter()
            .map(|role| {
                role.chars()
                    .filter(|c| c.is_alphanumeric())
                    .collect::<String>()
                    .to_lowercase()
            })
            .collect()
    };
    let has_role = |credit: &qbz_qobuz::performers::Performer, wanted: &str| {
        roles(credit).iter().any(|role| role == wanted)
    };
    let mains: Vec<_> = credits
        .iter()
        .filter(|credit| has_role(credit, "mainartist"))
        .collect();
    // The `performer` leads when it is one of the main artists; credits list them in no set order.
    let lead = performer
        .as_ref()
        .and_then(|performer| {
            mains
                .iter()
                .find(|credit| credit.name.eq_ignore_ascii_case(&performer.name))
        })
        .or(mains.first())
        .copied();
    let lead_is_group =
        lead.is_some_and(|lead| roles(lead).iter().all(|role| is_artist_role(role)));
    let mut kept = Vec::new();
    if let Some(lead) = lead {
        kept.push(lead);
    }
    for credit in mains.iter().copied().filter(|credit| Some(*credit) != lead) {
        let credit_roles = roles(credit);
        let behind_the_scenes = credit_roles
            .iter()
            .any(|role| is_behind_the_scenes_role(role))
            || is_publisher_name(&credit.name);
        let member = lead_is_group
            && credit_roles
                .iter()
                .any(|role| !is_artist_role(role) && !is_writing_role(role));
        let variant = credits
            .iter()
            .any(|other| !std::ptr::eq(other, credit) && names_overlap(&credit.name, &other.name));
        if !behind_the_scenes && !member && !variant {
            kept.push(credit);
        }
    }
    kept.extend(
        credits
            .iter()
            .filter(|credit| has_role(credit, "featuredartist") && !has_role(credit, "mainartist")),
    );

    let mut artists = Vec::new();
    for credit in kept {
        let artist = known
            .iter()
            .find(|artist| artist.name.eq_ignore_ascii_case(&credit.name))
            .map(|artist| (*artist).clone())
            .unwrap_or_else(|| ArtistMetadata {
                provider_id: String::new(),
                name: credit.name.clone(),
                image_url: None,
            });
        push_unique_artist(&mut artists, artist);
    }
    if artists.is_empty() {
        artists.push(performer.unwrap_or_else(unknown_artist));
    }
    artists
}

fn is_artist_role(role: &str) -> bool {
    matches!(role, "mainartist" | "featuredartist" | "artist")
}

fn is_writing_role(role: &str) -> bool {
    ["writer", "composer", "lyricist", "songwriter", "author"]
        .iter()
        .any(|word| role.contains(word))
}

fn is_behind_the_scenes_role(role: &str) -> bool {
    [
        "publisher",
        "producer",
        "engineer",
        "mixer",
        "mixing",
        "mastering",
        "programm",
        "label",
        "copyright",
        "aandr",
        "coordinat",
        "management",
        "studio",
    ]
    .iter()
    .any(|word| role.contains(word))
}

fn is_publisher_name(name: &str) -> bool {
    let name = name.to_lowercase();
    name.contains("publishing") || name == "copyright control"
}

/// Whether one name is the other plus extra words, like "Edward Van Halen" and
/// "Van Halen", or "TED" and "Ted Templeman".
fn names_overlap(name: &str, other: &str) -> bool {
    let words = |name: &str| -> Vec<String> {
        name.split(|c: char| !c.is_alphanumeric())
            .filter(|word| !word.is_empty())
            .map(str::to_lowercase)
            .collect()
    };
    let (name, other) = (words(name), words(other));
    if name.is_empty() || other.is_empty() || name == other {
        return false;
    }
    let (short, long) = if name.len() < other.len() {
        (&name, &other)
    } else {
        (&other, &name)
    };
    long.windows(short.len())
        .any(|window| window == short.as_slice())
}

fn push_unique_artist(artists: &mut Vec<ArtistMetadata>, artist: ArtistMetadata) {
    if !artist.name.is_empty()
        && !artists.iter().any(|existing| {
            (!artist.provider_id.is_empty() && existing.provider_id == artist.provider_id)
                || existing.name.eq_ignore_ascii_case(&artist.name)
        })
    {
        artists.push(artist);
    }
}

/// An album's ReplayGain gain and peak from its tracks' (seconds, gain, peak): their loudness
/// averaged as energy over playing time, which is how measuring the album whole sums it, and the
/// loudest peak. None when any track's gain is unknown; the peak is None when any is unknown.
fn album_loudness(tracks: impl IntoIterator<Item = (f64, Option<f64>, Option<f64>)>) -> Option<(f64, Option<f64>)> {
    let (mut energy, mut seconds, mut peak) = (0.0, 0.0, Some(0.0_f64));
    for (duration, gain, track_peak) in tracks {
        let gain = gain.filter(|gain| gain.is_finite())?;
        let duration = duration.max(1.0);
        // A track's loudness is the reference minus its gain, so its energy goes as 10^(-gain/10).
        energy += duration * 10_f64.powf(-gain / 10.0);
        seconds += duration;
        peak = peak.zip(track_peak.filter(|peak| peak.is_finite() && *peak > 0.0)).map(|(a, b)| a.max(b));
    }
    (seconds > 0.0).then(|| (-10.0 * (energy / seconds).log10(), peak))
}

fn track_loudness(track: &Track) -> Loudness {
    let Some(info) = track.audio_info.as_ref() else { return Loudness::default() };
    Loudness {
        track_gain_db: info.replaygain_track_gain,
        track_peak: info.replaygain_track_peak.filter(|peak| *peak > 0.0),
        ..Loudness::default()
    }
}

fn stream_quality_label(format_id: u32, sampling_rate: f64, bit_depth: Option<u32>) -> String {
    let codec = if format_id == Quality::Mp3.id() {
        "MP3"
    } else {
        "FLAC"
    };
    match (bit_depth, normalize_sampling_rate(sampling_rate)) {
        (Some(depth), Some(rate)) => {
            let rate = if rate.fract() == 0.0 {
                format!("{rate:.0}")
            } else {
                format!("{rate:.1}")
            };
            format!("{codec} {depth}-bit/{rate} kHz")
        }
        (Some(depth), None) => format!("{codec} {depth}-bit"),
        _ => Quality::from_id(format_id)
            .map(|quality| quality.label().to_owned())
            .unwrap_or_else(|| codec.to_owned()),
    }
}

fn normalize_sampling_rate(rate: f64) -> Option<f64> {
    if !rate.is_finite() || rate <= 0.0 {
        None
    } else if rate >= 1_000.0 {
        Some(rate / 1_000.0)
    } else {
        Some(rate)
    }
}

fn nonzero(value: u32) -> Option<u32> {
    (value > 0).then_some(value)
}

fn nonempty(value: String) -> Option<String> {
    (!value.trim().is_empty()).then_some(value)
}

fn oauth_code(input: &str) -> Option<String> {
    if input.is_empty() {
        return None;
    }
    if !input.contains("?") {
        return (!input.contains("://")).then(|| input.to_owned());
    }
    let query = input.split_once('?')?.1.split('#').next()?;
    let mut fallback = None;
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=')?;
        let decoded = urlencoding::decode(value).ok()?.into_owned();
        if key == "code_autorisation" {
            return Some(decoded);
        }
        if key == "code" {
            fallback = Some(decoded);
        }
    }
    fallback
}

fn qobuz_max_artwork_url(url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(url).ok()?;
    if parsed.scheme() != "https" || parsed.host_str() != Some("static.qobuz.com") {
        return None;
    }

    let filename_start = url.rfind('/')? + 1;
    let filename = &url[filename_start..];
    let variant_start = filename.rfind('_')?;
    let extension_start = filename[variant_start..].find('.')? + variant_start;
    let extension = &filename[extension_start..];

    Some(format!(
        "{}{}_max{}",
        &url[..filename_start],
        &filename[..variant_start],
        extension
    ))
}

pub fn validate_track_id(track_id: &str) -> ProviderResult<u64> {
    Ok(track_id.parse::<u64>().map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("'{track_id}' is not a numeric Qobuz track ID"),
        )
    })?)
}

pub fn album_id_from_link(link: &str) -> Option<String> {
    let link = link.trim();
    let without_scheme = link
        .strip_prefix("https://")
        .or_else(|| link.strip_prefix("http://"))?;
    let (host, path) = without_scheme.split_once('/')?;
    let host = host.split(':').next()?.to_ascii_lowercase();
    if !matches!(
        host.as_str(),
        "qobuz.com" | "www.qobuz.com" | "play.qobuz.com" | "open.qobuz.com"
    ) {
        return None;
    }

    let clean_path = path.split(['?', '#']).next()?;
    let segments = clean_path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect::<Vec<_>>();
    let album_index = segments.iter().position(|segment| *segment == "album")?;
    let album_id = segments.get(album_index + 1..)?.last()?;
    (!album_id.is_empty()
        && album_id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-'))
    .then(|| (*album_id).to_owned())
}

fn validate_album_id(album_id: &str) -> ProviderResult<()> {
    if album_id.is_empty()
        || !album_id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("'{album_id}' is not a valid Qobuz album ID"),
        )
        .into());
    }
    Ok(())
}

fn session_path() -> PathBuf {
    crate::support::storage::config_path("qobuz-session.json")
}

fn load_session() -> ProviderResult<UserSession> {
    Ok(serde_json::from_slice(&fs::read(session_path())?)?)
}

fn save_session(session: &UserSession) -> ProviderResult<()> {
    let _credentials = crate::support::service_auth::credentials_guard();
    if crate::support::service_auth::disconnected(ID) { return Ok(()); }
    write_private_json(&session_path(), session)
}

fn track_metadata_cache_path() -> PathBuf {
    // v2: artists come from main/featured credits. The version bump makes
    // tracks cached with a producer as their artist load again.
    // v3: publishers, producers and band members credited as main artists are dropped.
    crate::support::storage::cache_path("qobuz-metadata-cache.v3.json")
}

fn load_track_metadata_cache(path: &Path) -> HashMap<String, TrackMetadata> {
    let encoded = match fs::read(path) {
        Ok(encoded) => encoded,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return HashMap::new(),
        Err(error) => {
            eprintln!("Could not read Qobuz metadata cache: {error}");
            return HashMap::new();
        }
    };
    serde_json::from_slice(&encoded).unwrap_or_else(|error| {
        eprintln!("Could not decode Qobuz metadata cache: {error}");
        HashMap::new()
    })
}

fn save_track_metadata_cache(
    path: &Path,
    cache: &HashMap<String, TrackMetadata>,
) -> ProviderResult<()> {
    write_private_json(path, cache)
}

fn write_private_json(path: &Path, value: &impl serde::Serialize) -> ProviderResult<()> {
    let directory = path.parent().ok_or_else(|| io::Error::other("Missing Qobuz data directory"))?;
    let mut file = tempfile::NamedTempFile::new_in(directory)?;
    serde_json::to_writer(file.as_file_mut(), value)?;
    file.persist(path).map_err(|error| error.error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{album_loudness, normalize_sampling_rate, oauth_code, stream_quality_label, track_artists};

    #[test]
    fn album_gain_sums_track_loudness_as_energy_and_takes_the_loudest_peak() {
        // One track: the album is that track.
        let (gain, peak) = album_loudness([(200.0, Some(-4.0), Some(0.9))]).unwrap();
        assert!((gain + 4.0).abs() < 1e-9);
        assert_eq!(peak, Some(0.9));
        // Equal lengths, 10 dB apart: the louder track dominates the energy, as a meter would hear it.
        let (gain, peak) = album_loudness([(100.0, Some(0.0), Some(0.5)), (100.0, Some(-10.0), Some(0.99))]).unwrap();
        assert!((gain - -10.0 * ((1.0 + 10.0) / 2.0_f64).log10()).abs() < 1e-9, "{gain}");
        assert_eq!(peak, Some(0.99));
        // An unknown gain leaves the album unknown; an unknown peak leaves only the peak unknown.
        assert_eq!(album_loudness([(100.0, Some(-3.0), Some(0.5)), (100.0, None, Some(0.5))]), None);
        assert_eq!(album_loudness([(100.0, Some(-3.0), None)]).unwrap().1, None);
        assert_eq!(album_loudness([]), None);
    }
    use crate::models::ArtistMetadata;

    fn artist(provider_id: &str, name: &str) -> ArtistMetadata {
        ArtistMetadata {
            provider_id: provider_id.to_owned(),
            name: name.to_owned(),
            image_url: None,
        }
    }

    #[test]
    fn credits_main_artists_over_a_producer_performer() {
        let artists = track_artists(
            Some("Billy Joel, MainArtist, Composer - Artie Ripp, Producer"),
            Some(artist("406054", "Artie Ripp")),
            &[artist("11412", "Billy Joel")],
        );
        assert_eq!(artists.len(), 1);
        assert_eq!(artists[0].provider_id, "11412");
        assert_eq!(artists[0].name, "Billy Joel");
    }

    #[test]
    fn lists_every_main_and_featured_artist_in_order() {
        let artists = track_artists(
            Some("B, FeaturedArtist - A, Main Artist - C, MainArtist - D, Mixer"),
            Some(artist("1", "A")),
            &[],
        );
        let names: Vec<_> = artists.iter().map(|artist| artist.name.as_str()).collect();
        assert_eq!(names, ["A", "C", "B"]);
        assert_eq!(artists[0].provider_id, "1");
    }

    fn names(artists: &[ArtistMetadata]) -> Vec<&str> {
        artists.iter().map(|artist| artist.name.as_str()).collect()
    }

    #[test]
    fn drops_a_publisher_credited_as_main_artist() {
        let artists = track_artists(
            Some(
                "Radiohead, MainArtist - Warner Chappell Music Publishing Ltd., MainArtist, MusicPublisher",
            ),
            Some(artist("1", "Radiohead")),
            &[],
        );
        assert_eq!(names(&artists), ["Radiohead"]);
        let artists = track_artists(
            Some("QT, MainArtist - Copyright Control, MainArtist"),
            Some(artist("1", "QT")),
            &[],
        );
        assert_eq!(names(&artists), ["QT"]);
    }

    #[test]
    fn drops_band_members_and_producers_of_a_group() {
        let artists = track_artists(
            Some(
                "Van Halen, MainArtist - MICHAEL ANTHONY, MainArtist, Bass Guitar, Background Vocals -                  Edward Van Halen, MainArtist - Alex Van Halen, MainArtist, Drums -                  David Lee Roth, MainArtist, Lead Vocals - Ted Templeman, MainArtist, Producer -                  TED, MainArtist - Eddie Van Halen, Writer, Guitar",
            ),
            Some(artist("1", "Van Halen")),
            &[],
        );
        assert_eq!(names(&artists), ["Van Halen"]);
    }

    #[test]
    fn keeps_collaborators_and_a_producing_lead() {
        let artists = track_artists(
            Some(
                "Metro Boomin, MainArtist, Producer, Mixing Engineer, Programmer - Future, MainArtist -                  Don Toliver, FeaturedArtist",
            ),
            Some(artist("1", "Metro Boomin")),
            &[],
        );
        assert_eq!(names(&artists), ["Metro Boomin", "Future", "Don Toliver"]);
        let artists = track_artists(
            Some(
                "Luisss, MainArtist - Tana, MainArtist, Mixing Engineer, Vocalist - yvngxchris, FeaturedArtist",
            ),
            Some(artist("1", "Tana")),
            &[],
        );
        assert_eq!(names(&artists), ["Tana", "Luisss", "yvngxchris"]);
    }

    #[test]
    fn keeps_the_performer_without_credits() {
        let artists = track_artists(None, Some(artist("1", "A")), &[]);
        assert_eq!(artists[0].name, "A");
    }

    #[test]
    fn extracts_oauth_code_from_qobuz_callback() {
        assert_eq!(
            oauth_code("http://127.0.0.1:8788/qobuz?code_autorisation=a%2Bb"),
            Some("a+b".to_owned())
        );
        assert_eq!(oauth_code("bare-code"), Some("bare-code".to_owned()));
    }

    #[test]
    fn normalizes_hz_and_khz_rates() {
        assert_eq!(normalize_sampling_rate(192_000.0), Some(192.0));
        assert_eq!(normalize_sampling_rate(96.0), Some(96.0));
    }

    #[test]
    fn labels_delivered_stream_quality() {
        assert_eq!(
            stream_quality_label(27, 192.0, Some(24)),
            "FLAC 24-bit/192 kHz"
        );
    }
}

#[cfg(test)]
mod transport_tests {
    use qbz_qobuz::QobuzClient;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn qobuz_client_negotiates_and_decodes_gzip() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (finished, done) = tokio::sync::oneshot::channel::<()>();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut chunk = [0_u8; 1024];
            while !request.windows(4).any(|part| part == b"\r\n\r\n") {
                let count = socket.read(&mut chunk).await.unwrap();
                assert!(count > 0 && request.len() < 8192);
                request.extend_from_slice(&chunk[..count]);
            }
            let request = String::from_utf8(request).unwrap().to_lowercase();
            assert!(
                request
                    .lines()
                    .any(|line| line.starts_with("accept-encoding:") && line.contains("gzip"))
            );
            let body: &[u8] = &[
                31, 139, 8, 0, 0, 0, 0, 0, 2, 255, 171, 86, 202, 207, 86, 178, 42, 41, 42, 77, 173,
                5, 0, 144, 95, 212, 167, 11, 0, 0, 0,
            ];
            let headers = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            socket.write_all(headers.as_bytes()).await.unwrap();
            socket.write_all(body).await.unwrap();
            // Held open until the client has its response: on Windows, closing first can reach the
            // client as a reset before it reads the response.
            let _ = done.await;
        });
        let client = QobuzClient::new().unwrap();
        let response: serde_json::Value = client
            .get_http()
            .get(format!("http://{address}/search"))
            .timeout(std::time::Duration::from_secs(2))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(response["ok"], true);
        let _ = finished.send(());
        server.await.unwrap();
    }
}
