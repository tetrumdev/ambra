mod recommendations;
mod credits;
mod playlists;

use std::{
    collections::HashMap,
    fs,
    future::Future,
    io::{self, Write},
    path::PathBuf,
    sync::{Arc, Weak},
    time::{Duration, Instant},
};

use crate::media_cache::MediaCache;
use crate::loudness::Loudness;
use base64::{Engine, engine::general_purpose};
use quick_xml::{Reader, events::Event};
use serde::Deserialize;
use tidlers::{
    TidalClient,
    auth::TidalAuth,
    client::models::{
        album::AlbumResponse,
        search::{SearchAlbumHit, SearchArtistHit, SearchArtistSummary, SearchResultSection},
        track::{
            Track as TidalTrack,
            playback::{DashManifest, JsonTrackManifest},
        },
    },
    error::TidalError,
    requests::RequestClientError,
    resources::uuid_to_url_with_size,
};
use futures_util::{StreamExt, stream};
use tokio::sync::{Mutex, RwLock};

use crate::models::{
    AlbumMetadata, ArtistMetadata, PlaybackKind, PlaybackMetadata, SearchPage,
    TrackMetadata, TrackPlaybackMetadata, search_next_offset,
};

const PLAYBACK_SOURCE_TTL: Duration = Duration::from_secs(30 * 60);
const TIDAL_MAX_AUDIO_QUALITY: &str = "HI_RES_LOSSLESS";
const TIDAL_API_BASE_URL: &str = "https://api.tidal.com/v1";
pub type ProviderResult<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Clone)]
pub struct TidalProvider {
    pub(crate) media_cache: Arc<RwLock<MediaCache>>,
    client: Arc<Mutex<TidalClient>>,
    http_client: reqwest::Client,
    playback_sources: Arc<Mutex<HashMap<String, CachedPlaybackSource>>>,
    playback_fetches: Arc<Mutex<HashMap<String, Weak<Mutex<()>>>>>,
    maximum_playback_cache: Arc<Mutex<HashMap<String, CachedMaximumPlayback>>>,
    loudness: Arc<Mutex<HashMap<String, Loudness>>>,
    recommendation_cache: Arc<super::recommendations::Cache>,
    track_metadata_cache: Arc<Mutex<HashMap<String, TrackMetadata>>>,
    track_metadata_cache_path: Arc<PathBuf>,
}

pub struct TidalLogin {
    client: TidalClient,
}

#[derive(Clone, Debug)]
pub enum PlaybackSource {
    Direct {
        url: String,
        mime_type: String,
    },
    Dash {
        initialization_url: String,
        media_url_template: String,
        mime_type: String,
        codecs: String,
        bandwidth: Option<u32>,
        timescale: u32,
        segment_duration: u32,
        start_number: u32,
        segment_count: Option<u32>,
        track_duration_seconds: f64,
    },
}

/// A download's source, with the quality Tidal reports for it.
pub struct TidalDownload {
    pub source: PlaybackSource,
    pub quality: String,
    pub sampling_rate_khz: Option<f64>,
    pub bit_depth: Option<u32>,
}

struct CachedPlaybackSource {
    source: PlaybackSource,
    cached_at: Instant,
}

struct CachedMaximumPlayback {
    playback: RawPlaybackInfo,
    cached_at: Instant,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPlaybackInfo {
    audio_quality: String,
    manifest: String,
    track_replay_gain: Option<f64>,
    track_peak_amplitude: Option<f64>,
    album_replay_gain: Option<f64>,
    album_peak_amplitude: Option<f64>,
}

// Search album summaries can omit artwork, including an explicit null cover.
// Model only the metadata we consume rather than the library's required cover.
#[derive(Deserialize)]
struct SearchResponse {
    tracks: Option<SearchResultSection<SearchTrackHit>>,
    artists: Option<SearchResultSection<SearchArtistHit>>,
    albums: Option<SearchResultSection<SearchAlbumHit>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchTrackHit {
    id: u64,
    title: String,
    album: Option<SearchAlbumSummary>,
    artists: Vec<SearchArtistSummary>,
    version: Option<String>,
    duration: u64,
    track_number: Option<u32>,
    volume_number: Option<u32>,
    explicit: bool,
    audio_quality: Option<String>,
    allow_streaming: Option<bool>,
    stream_ready: Option<bool>,
    genres: Option<Vec<String>>,
    isrc: Option<String>,
    copyright: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchAlbumSummary {
    id: u64,
    title: String,
    version: Option<String>,
    cover: Option<String>,
    release_date: Option<String>,
}

enum MaximumPlaybackManifest {
    Direct(JsonTrackManifest),
    Dash(DashManifest),
}

struct MaximumPlaybackInfo {
    audio_quality: String,
    manifest: MaximumPlaybackManifest,
    sampling_rate_khz: Option<f64>,
    bit_depth: Option<u32>,
}

impl TidalProvider {
    pub async fn authenticate_if_configured(interactive: bool) -> ProviderResult<Option<Self>> {
        if !interactive && crate::service_auth::disconnected("tidal") { return Ok(None); }
        let Some(client) = authenticated_client(interactive).await? else {
            return Ok(None);
        };

        Ok(Some(Self::from_client(client)?))
    }

    pub fn start_login() -> ProviderResult<(TidalLogin, String)> {
        let auth = TidalAuth::with_pkce();
        let mut client = TidalClient::new(&auth);
        let login_url = client.initiate_pkce_login()?.to_string();
        Ok((TidalLogin { client }, login_url))
    }

    pub async fn complete_login(mut login: TidalLogin, callback_url: &str) -> ProviderResult<Self> {
        login.client.finish_pkce_login(callback_url.trim()).await?;
        login.client.refresh_user_info().await?;
        crate::service_auth::set_disconnected("tidal", false)?;
        save_session(&login.client)?;
        Ok(Self::from_client(login.client)?)
    }

    fn from_client(client: TidalClient) -> ProviderResult<Self> {
        let track_metadata_cache_path = track_metadata_cache_path();
        let track_metadata_cache = load_track_metadata_cache(&track_metadata_cache_path);

        Ok(Self {
            media_cache: Arc::new(RwLock::new(MediaCache::default())),
            client: Arc::new(Mutex::new(client)),
            http_client: crate::http_client::builder()
                .connect_timeout(Duration::from_secs(3))
                .timeout(Duration::from_secs(15))
                .pool_idle_timeout(Duration::from_secs(90))
                .tcp_keepalive(Duration::from_secs(30))
                .build()?,
            playback_sources: Arc::new(Mutex::new(HashMap::new())),
            playback_fetches: Arc::new(Mutex::new(HashMap::new())),
            maximum_playback_cache: Arc::new(Mutex::new(HashMap::new())),
            loudness: Arc::new(Mutex::new(HashMap::new())),
            track_metadata_cache: Arc::new(Mutex::new(track_metadata_cache)),
            recommendation_cache: Arc::default(),
            track_metadata_cache_path: Arc::new(track_metadata_cache_path),
        })
    }

    async fn refreshed_client(
        &self,
        rejected_token: Option<String>,
    ) -> ProviderResult<TidalClient> {
        let mut client = self.client.lock().await;
        // Another search or playback request may already have refreshed this token.
        let force = rejected_token.is_some() && rejected_token == client.session.auth.access_token;
        if client.refresh_access_token(force).await? {
            save_session(&client)?;
        }
        Ok(client.clone())
    }

    async fn authenticated_request<T, F, Fut>(&self, request: F) -> ProviderResult<T>
    where
        F: Fn(TidalClient) -> Fut,
        Fut: Future<Output = Result<T, TidalError>>,
    {
        request_with_refreshed_session(|token| self.refreshed_client(token), request).await
    }

    pub async fn track_metadata(&self, track_id: &str) -> ProviderResult<TrackMetadata> {
        validate_track_id(track_id)?;

        {
            let cache = self.track_metadata_cache.lock().await;
            if let Some(cached) = cache.get(track_id) {
                return Ok(cached.clone());
            }
        }

        let (track, album_details) = {
            let client = self.client.lock().await.clone();
            let track = client.get_track(track_id).await?;
            let album_details = match track.album.as_ref() {
                Some(album) => client.get_album(album.id.to_string()).await.ok(),
                None => None,
            };
            (track, album_details)
        };

        self.metadata_from_track(track, album_details.as_ref()).await
    }

    /// Album pages already carry every track's details. Building metadata from
    /// them leaves only the per-track playback lookup, instead of refetching
    /// each track and the same album once per track.
    pub async fn album_tracks(
        &self,
        album_id: &str,
        concurrency: usize,
    ) -> ProviderResult<Vec<(String, ProviderResult<TrackMetadata>)>> {
        validate_album_id(album_id)?;

        let client = self.client.lock().await.clone();
        let album_details = client.get_album(album_id.to_owned()).await.ok();
        let mut tracks = Vec::new();
        let mut offset = 0_u64;
        loop {
            let page = client
                .get_album_items(album_id.to_owned(), Some(100), Some(offset))
                .await?;
            let page_length = page.items.len();
            tracks.extend(page.items.into_iter().map(|entry| entry.item));
            if page_length == 0 || tracks.len() >= page.total_number_of_items.max(0) as usize {
                break;
            }
            offset += page_length as u64;
        }

        let album_details = album_details.as_ref();
        Ok(stream::iter(tracks)
            .map(|track| async move {
                let track_id = track.id.to_string();
                let cached = self.track_metadata_cache.lock().await.get(&track_id).cloned();
                let result = match cached {
                    Some(metadata) => Ok(metadata),
                    None => self.metadata_from_track(track, album_details).await,
                };
                (track_id, result)
            })
            .buffered(concurrency)
            .collect()
            .await)
    }

    async fn metadata_from_track(
        &self,
        track: TidalTrack,
        album_details: Option<&AlbumResponse>,
    ) -> ProviderResult<TrackMetadata> {
        let track_id = &track.id.to_string();
        if !track.allow_streaming || !track.stream_ready {
            return Err(io::Error::other("Tidal reports that this track is not streamable").into());
        }

        let playback = self.playback_metadata(track_id).await?;
        let metadata = describe_track(track, album_details, playback);
        self.track_metadata_cache
            .lock()
            .await
            .insert(track_id.to_owned(), metadata.clone());
        crate::write_behind::schedule(
            self.track_metadata_cache.clone(),
            self.track_metadata_cache_path.clone(),
            "Tidal metadata cache",
            |path, cache| save_track_metadata_cache(&path.to_path_buf(), cache),
        );

        Ok(metadata)
    }

    pub async fn album_track_ids(&self, album_id: &str) -> ProviderResult<Vec<String>> {
        validate_album_id(album_id)?;

        let client = self.client.lock().await.clone();
        let mut track_ids = Vec::new();
        let mut offset = 0_u64;

        loop {
            let page = client
                .get_album_items(album_id.to_owned(), Some(100), Some(offset))
                .await?;
            let page_length = page.items.len();
            track_ids.extend(
                page.items
                    .into_iter()
                    .map(|entry| entry.item.id.to_string()),
            );

            if page_length == 0 || track_ids.len() >= page.total_number_of_items.max(0) as usize {
                break;
            }

            offset += page_length as u64;
        }

        Ok(track_ids)
    }

    pub async fn artist_details(
        &self,
        artist_id: &str,
    ) -> ProviderResult<crate::models::CatalogArtist> {
        if artist_id.is_empty() || !artist_id.chars().all(|c| c.is_ascii_digit()) {
            return Err(io::Error::other("Invalid Tidal artist ID").into());
        }
        let artist = self
            .authenticated_request(
                |client| async move { client.get_artist(artist_id.to_owned()).await },
            )
            .await?;
        Ok(crate::models::CatalogArtist {
            id: format!("tidal:{}", artist.id),
            provider: crate::TIDAL,
            name: artist.name,
            image_url: artist
                .picture
                .filter(|picture| !picture.is_empty())
                .map(|picture| uuid_to_url_with_size(&picture, 750)),
        })
    }

    pub async fn artist_profile(
        &self,
        artist_id: &str,
    ) -> ProviderResult<crate::models::ArtistProfileMetadata> {
        use crate::models::ArtistProfileMetadata;
        if artist_id.is_empty() || !artist_id.chars().all(|c| c.is_ascii_digit()) {
            return Err(io::Error::other("Invalid Tidal artist ID").into());
        }
        let (artist, top, biography) = tokio::join!(
            self.artist_details(artist_id),
            self.authenticated_request(|client| async move {
                client
                    .get_artist_tracks(artist_id.to_owned(), Some(10), Some(0))
                    .await
            }),
            self.authenticated_request(|client| async move {
                client.get_artist_bio(artist_id.to_owned()).await
            }),
        );
        let artist = artist?;
        let biography = biography.ok();
        let popular_tracks_error = top
            .as_ref()
            .err()
            .map(|_| "Popular tracks couldn't be loaded.".to_owned());
        Ok(ArtistProfileMetadata {
            artist,
            biography: biography
                .as_ref()
                .map(|bio| crate::credits::plain_tidal_text(&bio.text)),
            biography_source: biography.map(|bio| bio.source),
            popular_track_ids: top
                .map(|page| {
                    page.items
                        .into_iter()
                        .filter(|track| track.allow_streaming && track.stream_ready)
                        .map(|track| track.id.to_string())
                        .collect()
                })
                .unwrap_or_default(),
            popular_tracks_error,
        })
    }

    pub async fn artist_albums(
        &self,
        artist_id: &str,
        offset: u32,
        limit: u32,
    ) -> ProviderResult<crate::models::CatalogAlbumsPage> {
        use crate::models::{CatalogAlbum, CatalogAlbumsPage, search_next_offset};
        if artist_id.is_empty() || !artist_id.chars().all(|c| c.is_ascii_digit()) {
            return Err(io::Error::other("Invalid Tidal artist ID").into());
        }
        let (albums, singles) = tokio::try_join!(
            self.authenticated_request(|client| async move {
                client
                    .get_artist_albums(
                        artist_id.to_owned(),
                        Some(limit as u64),
                        Some(offset as u64),
                    )
                    .await
            }),
            self.artist_singles(artist_id, offset, limit)
        )?;
        let next_offset =
            search_next_offset(offset, albums.items.len(), albums.total_number_of_items)
                .into_iter()
                .chain(search_next_offset(
                    offset,
                    singles.items.len(),
                    singles.total_number_of_items,
                ))
                .max();
        let albums = albums
            .items
            .into_iter()
            .chain(singles.items)
            .filter(|album| album.allow_streaming && album.stream_ready)
            .map(|album| CatalogAlbum {
                maximum_bit_depth: album_bit_depth(
                    Some(&album.audio_quality),
                    Some(&album.media_metadata.tags),
                ),
                maximum_sampling_rate_khz: None,
                id: format!("tidal:{}", album.id),
                provider: crate::TIDAL,
                title: album.title,
                artist: album
                    .artists
                    .iter()
                    .map(|artist| artist.name.clone())
                    .collect::<Vec<_>>()
                    .join(", "),
                artists: album
                    .artists
                    .into_iter()
                    .map(|artist| ArtistMetadata {
                        provider_id: artist.id.to_string(),
                        name: artist.name,
                        image_url: None,
                    })
                    .collect(),
                image_url: Some(uuid_to_url_with_size(&album.cover, 640)),
                upc: Some(album.upc),
                release_date: Some(album.release_date),
                release_type: Some(album.album_type),
                version: album.version,
                explicit: Some(album.explicit),
            })
            .collect();
        Ok(CatalogAlbumsPage {
            albums,
            next_offset,
        })
    }

    async fn artist_singles(
        &self,
        artist_id: &str,
        offset: u32,
        limit: u32,
    ) -> ProviderResult<tidlers::client::models::artist::ArtistAlbumsResponse> {
        // The library's album helper omits the filter required for EPs and singles.
        let mut client = self.refreshed_client(None).await?;
        for attempt in 0..2 {
            let token = client
                .session
                .auth
                .access_token
                .as_deref()
                .ok_or_else(|| io::Error::other("Tidal access token is missing"))?;
            let country = client
                .user_info
                .as_ref()
                .ok_or_else(|| io::Error::other("Tidal account country is missing"))?
                .country_code
                .as_str();
            let response = self
                .http_client
                .get(format!("{TIDAL_API_BASE_URL}/artists/{artist_id}/albums"))
                .bearer_auth(token)
                .query(&[
                    ("countryCode", country.to_owned()),
                    ("filter", "EPSANDSINGLES".to_owned()),
                    ("offset", offset.to_string()),
                    ("limit", limit.to_string()),
                ])
                .send()
                .await?;
            if response.status() == reqwest::StatusCode::UNAUTHORIZED && attempt == 0 {
                client = self.refreshed_client(Some(token.to_owned())).await?;
                continue;
            }
            return Ok(response.error_for_status()?.json().await?);
        }
        Err(io::Error::other("Tidal artist releases could not be loaded").into())
    }

    pub async fn album_upc(&self, album_id: &str) -> ProviderResult<Option<String>> {
        validate_album_id(album_id)?;
        let album = self
            .client
            .lock()
            .await
            .clone()
            .get_album(album_id.to_owned())
            .await?;
        Ok((!album.upc.is_empty()).then_some(album.upc))
    }

    pub async fn search_catalog(
        &self,
        query: &str,
        limit: u32,
    ) -> ProviderResult<crate::models::CatalogSearchPage> {
        use crate::models::{CatalogAlbum, CatalogArtist, CatalogSearchPage};
        let response = self
            .search_response(query, "TRACKS,ARTISTS,ALBUMS", limit, 0)
            .await?;
        Ok(CatalogSearchPage {
            tracks: response
                .tracks
                .into_iter()
                .flat_map(|section| section.items)
                .filter(|track| {
                    track.allow_streaming.unwrap_or(true) && track.stream_ready.unwrap_or(true)
                })
                .map(search_track_metadata)
                .collect(),
            artists: response
                .artists
                .into_iter()
                .flat_map(|section| section.items)
                .map(|artist| CatalogArtist {
                    id: format!("tidal:{}", artist.id),
                    provider: crate::TIDAL,
                    name: artist.name,
                    image_url: artist
                        .picture
                        .filter(|picture| !picture.is_empty())
                        .map(|picture| uuid_to_url_with_size(&picture, 320)),
                })
                .collect(),
            albums: response
                .albums
                .into_iter()
                .flat_map(|section| section.items)
                .filter(|album| {
                    album.allow_streaming.unwrap_or(true) && album.stream_ready.unwrap_or(true)
                })
                .map(|album| CatalogAlbum {
                    // Search summaries report quality as tags, without exact bit depth or rate.
                    maximum_bit_depth: album_bit_depth(
                        album.audio_quality.as_deref(),
                        album.media_metadata.as_ref().map(|metadata| metadata.tags.as_slice()),
                    ),
                    maximum_sampling_rate_khz: None,
                    id: format!("tidal:{}", album.id),
                    provider: crate::TIDAL,
                    title: album.title,
                    artist: album
                        .artists
                        .iter()
                        .filter_map(|artist| artist.name.clone())
                        .collect::<Vec<_>>()
                        .join(", "),
                    artists: album
                        .artists
                        .into_iter()
                        .filter_map(|artist| {
                            Some(ArtistMetadata {
                                provider_id: artist.id?.to_string(),
                                name: artist.name?,
                                image_url: None,
                            })
                        })
                        .collect(),
                    image_url: album
                        .cover
                        .filter(|cover| !cover.is_empty())
                        .map(|cover| uuid_to_url_with_size(&cover, 320)),
                    upc: album.upc,
                    release_date: album.release_date,
                    release_type: album.album_type,
                    version: album.version,
                    explicit: album.explicit,
                })
                .collect(),
        })
    }

    pub async fn search_tracks(
        &self,
        query: &str,
        limit: u32,
        offset: u32,
    ) -> ProviderResult<SearchPage> {
        let results = self
            .search_response(query, "TRACKS", limit, offset)
            .await?;

        let Some(section) = results.tracks else {
            return Ok(SearchPage {
                tracks: Vec::new(),
                next_offset: None,
                track_ids: Vec::new(),
            });
        };
        let next_offset =
            search_next_offset(offset, section.items.len(), section.total_number_of_items);
        let tracks = section
            .items
            .into_iter()
            .filter(|track| track.allow_streaming.unwrap_or(true))
            .filter(|track| track.stream_ready.unwrap_or(true))
            .map(search_track_metadata)
            .collect();
        Ok(SearchPage {
            tracks,
            next_offset,
            track_ids: Vec::new(),
        })
    }

    async fn search_response(
        &self,
        query: &str,
        types: &str,
        limit: u32,
        offset: u32,
    ) -> ProviderResult<SearchResponse> {
        self.authenticated_request(|client| async move {
            let token = client
                .session
                .auth
                .access_token
                .as_deref()
                .ok_or(TidalError::NotAuthenticated)?;
            let country = &client
                .user_info
                .as_ref()
                .ok_or(TidalError::NotAuthenticated)?
                .country_code;
            let response = self
                .http_client
                .get("https://tidal.com/v2/search")
                // The web search endpoint requires the library's browser user agent.
                .header(
                    reqwest::header::USER_AGENT,
                    "Mozilla/5.0 (Linux; Android 12; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/91.0.4472.114 Safari/537.36",
                )
                .bearer_auth(token)
                .query(&[
                    ("query", query),
                    ("types", types),
                    ("countryCode", country.as_str()),
                    ("locale", client.session.locale.as_str()),
                    ("includeContributors", "false"),
                    ("includeUserPlaylists", "false"),
                    ("supportsUserData", "false"),
                    ("includeDidYouMean", "true"),
                ])
                .query(&[("limit", limit), ("offset", offset)])
                .send()
                .await?;
            if response.status() == reqwest::StatusCode::UNAUTHORIZED {
                return Err(TidalError::RequestClient(RequestClientError::Unauthorized));
            }
            Ok(response.error_for_status()?.json().await?)
        })
        .await
    }

    pub async fn playback_metadata(&self, track_id: &str) -> ProviderResult<TrackPlaybackMetadata> {
        validate_track_id(track_id)?;

        let playback = self.maximum_playback_info(track_id).await?;
        let quality = tidal_stream_quality_label(
            &playback.manifest,
            playback.sampling_rate_khz,
            playback.bit_depth,
            &playback.audio_quality,
        );
        let bitrate_kbps = match &playback.manifest {
            MaximumPlaybackManifest::Dash(manifest) => manifest
                .bitrate
                .filter(|bitrate| *bitrate > 0)
                .map(|bitrate| f64::from(bitrate) / 1000.0),
            MaximumPlaybackManifest::Direct(_) => None,
        };
        let metadata = match playback.manifest {
            MaximumPlaybackManifest::Direct(_) => PlaybackMetadata {
                kind: PlaybackKind::Direct,
                url: format!("/api/providers/tidal/tracks/{track_id}/stream"),
            },
            MaximumPlaybackManifest::Dash(_) => PlaybackMetadata {
                kind: PlaybackKind::Dash,
                url: format!("/api/providers/tidal/tracks/{track_id}/manifest.mpd"),
            },
        };

        Ok(TrackPlaybackMetadata {
            quality,
            maximum_sampling_rate_khz: playback.sampling_rate_khz,
            maximum_bit_depth: playback.bit_depth,
            bitrate_kbps,
            playback: metadata,
        })
    }

    /// The loudness from the track's playback info, once its stream has been resolved.
    pub async fn loudness(&self, track_id: &str) -> Loudness {
        self.loudness
            .lock()
            .await
            .get(track_id)
            .copied()
            .unwrap_or_default()
    }

    pub async fn playback_source(&self, track_id: &str) -> ProviderResult<PlaybackSource> {
        validate_track_id(track_id)?;

        {
            let cache = self.playback_sources.lock().await;
            if let Some(cached) = cache.get(track_id)
                && cached.cached_at.elapsed() < PLAYBACK_SOURCE_TTL
            {
                return Ok(cached.source.clone());
            }
        }

        let known_duration = self
            .track_metadata_cache
            .lock()
            .await
            .get(track_id)
            .map(|track| track.duration_seconds)
            .filter(|duration| *duration > 0);
        if let Some(duration) = known_duration {
            return self.playback_source_with_duration(track_id, duration).await;
        }

        let client = {
            let mut client = self.client.lock().await;
            if client.refresh_access_token(false).await? {
                save_session(&client)?;
            }
            client.clone()
        };

        let mut track = client.get_track(track_id).await;
        if track.as_ref().is_err_and(is_unauthorized) {
            let client = {
                let mut client = self.client.lock().await;
                client.refresh_access_token(true).await?;
                save_session(&client)?;
                client.clone()
            };
            track = client.get_track(track_id).await;
        }
        let track = track?;
        self.playback_source_with_duration(track_id, track.duration)
            .await
    }

    pub async fn playback_source_with_duration(
        &self,
        track_id: &str,
        duration_seconds: u64,
    ) -> ProviderResult<PlaybackSource> {
        validate_track_id(track_id)?;

        // Search warming and a play click can resolve the same song concurrently.
        // Share its work without blocking resolutions for other songs.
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

        {
            let cache = self.playback_sources.lock().await;
            if let Some(cached) = cache.get(track_id)
                && cached.cached_at.elapsed() < PLAYBACK_SOURCE_TTL
            {
                return Ok(cached.source.clone());
            }
        }

        let playback = self.maximum_playback_info(track_id).await?;

        let source = match playback.manifest {
            MaximumPlaybackManifest::Direct(manifest) => {
                let url = manifest.urls.into_iter().next().ok_or_else(|| {
                    io::Error::other("Tidal playback manifest contains no stream URL")
                })?;

                PlaybackSource::Direct {
                    url: normalize_dash_url(&url),
                    mime_type: manifest.mime_type,
                }
            }
            MaximumPlaybackManifest::Dash(manifest) => {
                playback_source_from_dash(
                    &self.http_client,
                    &self.media_cache,
                    manifest,
                    duration_seconds,
                )
                .await?
            }
        };
        self.playback_sources.lock().await.insert(
            track_id.to_owned(),
            CachedPlaybackSource {
                source: source.clone(),
                cached_at: Instant::now(),
            },
        );

        Ok(source)
    }

    /// Where to fetch `track_id` at `audio_quality` (`HI_RES_LOSSLESS`, `LOSSLESS` or `HIGH`)
    /// for a download, and what Tidal says it is. Bypasses the playback caches: a download may
    /// ask for a different quality than playback uses.
    pub async fn download_source(
        &self,
        track_id: &str,
        audio_quality: &str,
        duration_seconds: u64,
    ) -> ProviderResult<TidalDownload> {
        validate_track_id(track_id)?;
        let mut client = {
            let mut client = self.client.lock().await;
            if client.refresh_access_token(false).await? {
                save_session(&client)?;
            }
            client.clone()
        };
        let mut response = self.playback_response(&client, track_id, audio_quality).await?;
        if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            client = {
                let mut client = self.client.lock().await;
                client.refresh_access_token(true).await?;
                save_session(&client)?;
                client.clone()
            };
            response = self.playback_response(&client, track_id, audio_quality).await?;
        }
        let raw = response.error_for_status()?.json::<RawPlaybackInfo>().await?;
        let playback = parse_maximum_playback_info(raw)?;
        let quality = tidal_stream_quality_label(
            &playback.manifest,
            playback.sampling_rate_khz,
            playback.bit_depth,
            &playback.audio_quality,
        );
        let source = match playback.manifest {
            MaximumPlaybackManifest::Direct(manifest) => PlaybackSource::Direct {
                url: normalize_dash_url(manifest.urls.first().ok_or_else(|| {
                    io::Error::other("Tidal playback manifest contains no stream URL")
                })?),
                mime_type: manifest.mime_type,
            },
            MaximumPlaybackManifest::Dash(manifest) => {
                playback_source_from_dash(&self.http_client, &self.media_cache, manifest, duration_seconds).await?
            }
        };
        Ok(TidalDownload {
            source,
            quality,
            sampling_rate_khz: playback.sampling_rate_khz,
            bit_depth: playback.bit_depth,
        })
    }

    async fn maximum_playback_info(&self, track_id: &str) -> ProviderResult<MaximumPlaybackInfo> {
        {
            let cache = self.maximum_playback_cache.lock().await;
            if let Some(cached) = cache.get(track_id)
                && cached.cached_at.elapsed() < PLAYBACK_SOURCE_TTL
            {
                return parse_maximum_playback_info(cached.playback.clone());
            }
        }

        let mut client = {
            let mut client = self.client.lock().await;
            if client.refresh_access_token(false).await? {
                save_session(&client)?;
            }
            client.clone()
        };
        let mut response = self.playback_response(&client, track_id, TIDAL_MAX_AUDIO_QUALITY).await?;

        if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            client = {
                let mut client = self.client.lock().await;
                client.refresh_access_token(true).await?;
                save_session(&client)?;
                client.clone()
            };
            response = self.playback_response(&client, track_id, TIDAL_MAX_AUDIO_QUALITY).await?;
        }

        let response = response.error_for_status()?;
        let raw = response.json::<RawPlaybackInfo>().await?;
        let parsed = parse_maximum_playback_info(raw.clone())?;
        // Tidal's playback info carries standard ReplayGain values.
        self.loudness.lock().await.insert(
            track_id.to_owned(),
            Loudness {
                track_gain_db: raw.track_replay_gain,
                track_peak: raw.track_peak_amplitude.filter(|peak| *peak > 0.0),
                album_gain_db: raw.album_replay_gain,
                album_peak: raw.album_peak_amplitude.filter(|peak| *peak > 0.0),
            },
        );
        self.maximum_playback_cache.lock().await.insert(
            track_id.to_owned(),
            CachedMaximumPlayback {
                playback: raw,
                cached_at: Instant::now(),
            },
        );
        Ok(parsed)
    }

    async fn playback_response(
        &self,
        client: &TidalClient,
        track_id: &str,
        audio_quality: &str,
    ) -> ProviderResult<reqwest::Response> {
        let access_token = client
            .session
            .auth
            .access_token
            .as_deref()
            .ok_or_else(|| io::Error::other("Tidal access token is missing"))?;
        let country_code = client
            .user_info
            .as_ref()
            .map(|user| user.country_code.as_str())
            .ok_or_else(|| io::Error::other("Tidal account country is missing"))?;

        Ok(self
            .http_client
            .get(format!(
                "{TIDAL_API_BASE_URL}/tracks/{track_id}/playbackinfopostpaywall"
            ))
            .bearer_auth(access_token)
            .query(&[
                ("countryCode", country_code),
                ("audioquality", audio_quality),
                ("playbackmode", "STREAM"),
                ("assetpresentation", "FULL"),
            ])
            .send()
            .await?)
    }
}

fn parse_maximum_playback_info(raw: RawPlaybackInfo) -> ProviderResult<MaximumPlaybackInfo> {
    let decoded = general_purpose::STANDARD.decode(&raw.manifest)?;

    if let Ok(manifest) = serde_json::from_slice::<JsonTrackManifest>(&decoded) {
        return Ok(MaximumPlaybackInfo {
            audio_quality: raw.audio_quality,
            manifest: MaximumPlaybackManifest::Direct(manifest),
            sampling_rate_khz: None,
            bit_depth: None,
        });
    }

    let xml = std::str::from_utf8(&decoded)?;
    let (manifest, sampling_rate_khz, bit_depth) = parse_dash_manifest(xml)?;
    Ok(MaximumPlaybackInfo {
        audio_quality: raw.audio_quality,
        manifest: MaximumPlaybackManifest::Dash(manifest),
        sampling_rate_khz,
        bit_depth,
    })
}

fn parse_dash_manifest(xml: &str) -> ProviderResult<(DashManifest, Option<f64>, Option<u32>)> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    let mut urls = Vec::new();
    let mut mime_type = String::new();
    let mut codecs = String::new();
    let mut bitrate = None;
    let mut initialization_url = None;
    let mut media_url_template = None;
    let mut timescale = None;
    let mut duration = None;
    let mut timeline_duration = None;
    let mut in_segment_timeline = false;
    let mut start_number = None;
    let mut sampling_rate_hz = None;
    let mut bit_depth = None;
    let mut buffer = Vec::new();

    loop {
        match reader.read_event_into(&mut buffer) {
            Ok(Event::Empty(element)) | Ok(Event::Start(element)) => {
                match element.name().as_ref() {
                    b"AdaptationSet" => {
                        for attribute in element.attributes().flatten() {
                            if attribute.key.as_ref() == b"mimeType" {
                                mime_type = String::from_utf8_lossy(&attribute.value).to_string();
                            }
                        }
                    }
                    b"Representation" => {
                        for attribute in element.attributes().flatten() {
                            let value = String::from_utf8_lossy(&attribute.value);
                            match attribute.key.as_ref() {
                                b"id" => {
                                    bit_depth = value
                                        .rsplit(',')
                                        .next()
                                        .and_then(|value| value.parse::<u32>().ok());
                                }
                                b"codecs" => codecs = value.to_string(),
                                b"bandwidth" => bitrate = value.parse::<u32>().ok(),
                                b"audioSamplingRate" => {
                                    sampling_rate_hz = value.parse::<u32>().ok()
                                }
                                _ => {}
                            }
                        }
                    }
                    b"SegmentTemplate" => {
                        for attribute in element.attributes().flatten() {
                            let value = String::from_utf8_lossy(&attribute.value).to_string();
                            match attribute.key.as_ref() {
                                b"initialization" => initialization_url = Some(value),
                                b"media" => media_url_template = Some(value),
                                b"timescale" => timescale = value.parse::<u32>().ok(),
                                b"duration" => duration = value.parse::<u32>().ok(),
                                b"startNumber" => start_number = value.parse::<u32>().ok(),
                                _ => {}
                            }
                        }
                    }
                    b"SegmentTimeline" => in_segment_timeline = true,
                    b"S" if in_segment_timeline && timeline_duration.is_none() => {
                        // A one-segment track has no second fragment to probe for timing.
                        // Use the first timeline duration; the final entry can be shorter.
                        timeline_duration = element
                            .attributes()
                            .flatten()
                            .find(|attribute| attribute.key.as_ref() == b"d")
                            .and_then(|attribute| {
                                String::from_utf8_lossy(&attribute.value).parse::<u32>().ok()
                            })
                            .filter(|duration| *duration > 0);
                    }
                    b"BaseURL" => {
                        if let Ok(Event::Text(text)) = reader.read_event_into(&mut buffer) {
                            let url = String::from_utf8_lossy(text.as_ref()).to_string();
                            if !url.is_empty() {
                                urls.push(url);
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::End(element)) if element.name().as_ref() == b"SegmentTimeline" => {
                in_segment_timeline = false;
            }
            Ok(Event::Eof) => break,
            Err(error) => {
                return Err(io::Error::other(format!(
                    "Could not parse Tidal DASH manifest: {error}"
                ))
                .into());
            }
            _ => {}
        }
        buffer.clear();
    }

    if let Some(url) = initialization_url.as_ref() {
        urls.push(url.clone());
    }
    if let Some(url) = media_url_template.as_ref() {
        urls.push(url.clone());
    }
    if urls.is_empty() {
        return Err(io::Error::other("Tidal DASH manifest contains no stream URLs").into());
    }

    let sampling_rate_khz = sampling_rate_hz.map(|rate| f64::from(rate) / 1_000.0);
    Ok((
        DashManifest {
            mime_type,
            codecs,
            urls,
            bitrate,
            initialization_url,
            media_url_template,
            timescale,
            duration: duration.filter(|duration| *duration > 0).or(timeline_duration),
            start_number,
        },
        sampling_rate_khz,
        bit_depth,
    ))
}

fn tidal_stream_quality_label(
    manifest: &MaximumPlaybackManifest,
    sampling_rate_khz: Option<f64>,
    bit_depth: Option<u32>,
    provider_quality: &str,
) -> String {
    let codec = match manifest {
        MaximumPlaybackManifest::Dash(manifest) => manifest.codecs.as_str(),
        MaximumPlaybackManifest::Direct(manifest) => manifest.codecs.as_str(),
    };
    let codec = if codec.eq_ignore_ascii_case("flac") {
        "FLAC"
    } else if codec.starts_with("mp4a") {
        "AAC"
    } else if codec.is_empty() {
        provider_quality
    } else {
        codec
    };

    match (bit_depth, sampling_rate_khz) {
        (Some(depth), Some(rate)) => {
            let rate = if rate.fract() == 0.0 {
                format!("{rate:.0}")
            } else {
                format!("{rate:.1}")
            };
            format!("{codec} {depth}-bit/{rate} kHz")
        }
        _ if codec == "AAC" && provider_quality == "HIGH" => "AAC 320 kbps".to_owned(),
        _ => codec.to_owned(),
    }
}

fn describe_track(
    track: TidalTrack,
    album_details: Option<&AlbumResponse>,
    playback: TrackPlaybackMetadata,
) -> TrackMetadata {
    let track_id = track.id.to_string();
    let primary_artist = ArtistMetadata {
        provider_id: track.artist.id.to_string(),
        name: track.artist.name.clone(),
        image_url: track
            .artist
            .picture
            .as_deref()
            .map(|picture| uuid_to_url_with_size(picture, 750)),
    };
    let artists = if track.artists.is_empty() {
        vec![primary_artist.clone()]
    } else {
        track
            .artists
            .iter()
            .map(|artist| ArtistMetadata {
                provider_id: artist.id.to_string(),
                name: artist.name.clone(),
                image_url: artist
                    .picture
                    .as_deref()
                    .map(|picture| uuid_to_url_with_size(picture, 750)),
            })
            .collect()
    };
    let album = track.album.as_ref().map(|album| AlbumMetadata {
        provider_id: album.id.to_string(),
        title: album.title.clone(),
        version: album_details
            .as_ref()
            .and_then(|album| album.version.clone()),
        artists: album_details
            .as_ref()
            .map(|album| {
                album
                    .artists
                    .iter()
                    .map(|artist| ArtistMetadata {
                        provider_id: artist.id.to_string(),
                        name: artist.name.clone(),
                        image_url: artist
                            .picture
                            .as_deref()
                            .map(|picture| uuid_to_url_with_size(picture, 750)),
                    })
                    .collect()
            })
            .filter(|artists: &Vec<_>| !artists.is_empty())
            .unwrap_or_else(|| vec![primary_artist.clone()]),
        cover_url: album
            .cover
            .as_deref()
            .map(|cover| uuid_to_url_with_size(cover, 1280)),
        release_date: album.release_date.clone().or_else(|| {
            album_details
                .as_ref()
                .map(|album| album.release_date.clone())
        }),
        label: None,
        genres: Vec::new(),
        upc: album_details
            .as_ref()
            .map(|album| album.upc.clone())
            .filter(|upc| !upc.is_empty()),
    });

    TrackMetadata {
        id: format!("tidal:{track_id}"),
        provider: crate::TIDAL,
        provider_track_id: track_id,
        title: track.title,
        version: track.version,
        primary_artist,
        artists,
        album,
        duration_seconds: track.duration,
        track_number: Some(track.track_number),
        disc_number: Some(track.volume_number),
        explicit: track.explicit,
        isrc: track.isrc,
        copyright: track.copyright,
        quality: Some(playback.quality),
        maximum_sampling_rate_khz: playback.maximum_sampling_rate_khz,
        maximum_bit_depth: playback.maximum_bit_depth,
        playback: playback.playback,
    }
}

fn search_track_metadata(track: SearchTrackHit) -> TrackMetadata {
    let track_id = track.id.to_string();
    let mut artists = track
        .artists
        .into_iter()
        .filter_map(|artist| {
            let name = artist.name.filter(|name| !name.trim().is_empty())?;
            Some(ArtistMetadata {
                provider_id: artist.id.map(|id| id.to_string()).unwrap_or_default(),
                name,
                image_url: artist
                    .picture
                    .filter(|picture| !picture.is_empty())
                    .map(|picture| uuid_to_url_with_size(&picture, 750)),
            })
        })
        .collect::<Vec<_>>();
    if artists.is_empty() {
        artists.push(ArtistMetadata {
            provider_id: String::new(),
            name: "Unknown Artist".to_owned(),
            image_url: None,
        });
    }
    let primary_artist = artists[0].clone();
    let album = track.album.map(|album| AlbumMetadata {
        provider_id: album.id.to_string(),
        title: album.title,
        version: album.version,
        artists: artists.clone(),
        cover_url: album
            .cover
            .filter(|cover| !cover.is_empty())
            .map(|cover| uuid_to_url_with_size(&cover, 1280)),
        release_date: album.release_date,
        label: None,
        genres: track.genres.clone().unwrap_or_default(),
        upc: None,
    });

    TrackMetadata {
        id: format!("tidal:{track_id}"),
        provider: crate::TIDAL,
        provider_track_id: track_id.clone(),
        title: track.title,
        version: track.version,
        primary_artist,
        artists,
        album,
        duration_seconds: track.duration,
        track_number: track.track_number,
        disc_number: track.volume_number,
        explicit: track.explicit,
        isrc: track.isrc,
        copyright: track.copyright,
        quality: track.audio_quality.map(|quality| match quality.as_str() {
            "HI_RES" | "HI_RES_LOSSLESS" | "LOSSLESS" => "FLAC".to_owned(),
            "HIGH" => "AAC 320 kbps".to_owned(),
            _ => quality,
        }),
        maximum_sampling_rate_khz: None,
        maximum_bit_depth: None,
        playback: PlaybackMetadata {
            kind: PlaybackKind::Dash,
            url: format!("/api/providers/tidal/tracks/{track_id}/manifest.mpd"),
        },
    }
}

fn is_unauthorized(error: &TidalError) -> bool {
    matches!(
        error,
        TidalError::RequestClient(RequestClientError::Unauthorized)
    )
}

// Refresh before taking a request snapshot, then retry a rejected token once.
// Keep the network request outside the session lock so searches can run together.
async fn request_with_refreshed_session<T, C, CFut, F, Fut>(
    get_client: C,
    request: F,
) -> ProviderResult<T>
where
    C: Fn(Option<String>) -> CFut,
    CFut: Future<Output = ProviderResult<TidalClient>>,
    F: Fn(TidalClient) -> Fut,
    Fut: Future<Output = Result<T, TidalError>>,
{
    let client = get_client(None).await?;
    let token = client.session.auth.access_token.clone();
    match request(client).await {
        Err(error) if is_unauthorized(&error) => {
            let client = get_client(token).await?;
            Ok(request(client).await?)
        }
        result => Ok(result?),
    }
}

async fn playback_source_from_dash(
    http_client: &reqwest::Client,
    media_cache: &RwLock<MediaCache>,
    manifest: DashManifest,
    track_duration_seconds: u64,
) -> ProviderResult<PlaybackSource> {
    let initialization_url = manifest
        .get_init_url()
        .ok_or_else(|| io::Error::other("Tidal DASH manifest has no initialization segment"))?;
    let media_url_template = manifest
        .get_media_template()
        .ok_or_else(|| io::Error::other("Tidal DASH manifest has no media template"))?;
    let timescale = manifest.timescale.unwrap_or(1);
    let start_number = manifest.start_number.unwrap_or(1);
    let normalized_media_template = normalize_dash_url(media_url_template);
    let initialization_url = normalize_dash_url(initialization_url);
    let timing = async {
        Ok::<u32, Box<dyn std::error::Error + Send + Sync>>(match manifest.duration {
            Some(duration) if duration > 0 => duration,
            _ => {
                infer_segment_duration(
                    http_client,
                    media_cache,
                    &normalized_media_template,
                    start_number,
                    timescale,
                )
                .await?
            }
        })
    };
    let (segment_duration, initialization) = tokio::try_join!(
        timing,
        download_dash_fragment(http_client, media_cache, &initialization_url)
    )?;
    let track_duration_seconds =
        movie_duration_seconds(&initialization).unwrap_or(track_duration_seconds as f64);

    Ok(PlaybackSource::Dash {
        initialization_url,
        media_url_template: normalized_media_template,
        mime_type: manifest.mime_type.clone(),
        codecs: manifest.codecs.clone(),
        bandwidth: manifest.bitrate,
        timescale,
        segment_duration,
        start_number,
        segment_count: dash_segment_count(timescale, segment_duration, track_duration_seconds),
        track_duration_seconds,
    })
}

async fn infer_segment_duration(
    client: &reqwest::Client,
    media_cache: &RwLock<MediaCache>,
    media_url_template: &str,
    start_number: u32,
    timescale: u32,
) -> ProviderResult<u32> {
    let next_number = start_number
        .checked_add(1)
        .ok_or_else(|| io::Error::other("DASH segment number overflowed"))?;
    let first_url = media_url_template.replace("$Number$", &start_number.to_string());
    let next_url = media_url_template.replace("$Number$", &next_number.to_string());
    let (first, next) = tokio::try_join!(
        download_dash_fragment(client, media_cache, &first_url),
        download_dash_fragment(client, media_cache, &next_url)
    )?;
    let first_time = base_media_decode_time(&first)
        .ok_or_else(|| io::Error::other("First DASH fragment has no tfdt timestamp"))?;
    let next_time = base_media_decode_time(&next)
        .ok_or_else(|| io::Error::other("Second DASH fragment has no tfdt timestamp"))?;
    let duration = next_time
        .checked_sub(first_time)
        .and_then(|duration| duration.try_into().ok())
        .filter(|duration: &u32| *duration > 0)
        .ok_or_else(|| io::Error::other("DASH fragment timestamps do not increase"))?;

    if timescale == 0 {
        return Err(io::Error::other("Tidal DASH manifest has a zero timescale").into());
    }

    Ok(duration)
}

async fn download_dash_fragment(
    client: &reqwest::Client,
    media_cache: &RwLock<MediaCache>,
    url: &str,
) -> ProviderResult<bytes::Bytes> {
    if let Some(bytes) = media_cache.write().await.get(url) {
        return Ok(bytes);
    }
    let response = client.get(url).send().await?;
    if !response.status().is_success() {
        return Err(io::Error::other(format!(
            "Tidal returned HTTP {} while reading DASH timing",
            response.status()
        ))
        .into());
    }
    let bytes = response.bytes().await?;
    media_cache
        .write()
        .await
        .insert(url.to_owned(), bytes.clone());
    Ok(bytes)
}

fn base_media_decode_time(fragment: &[u8]) -> Option<u64> {
    let type_offset = fragment.windows(4).position(|bytes| bytes == b"tfdt")?;
    let version = *fragment.get(type_offset + 4)?;
    let value_offset = type_offset + 8;

    if version == 1 {
        Some(u64::from_be_bytes(
            fragment
                .get(value_offset..value_offset + 8)?
                .try_into()
                .ok()?,
        ))
    } else {
        Some(u64::from(u32::from_be_bytes(
            fragment
                .get(value_offset..value_offset + 4)?
                .try_into()
                .ok()?,
        )))
    }
}

fn dash_segment_count(
    timescale: u32,
    segment_duration: u32,
    track_duration_seconds: f64,
) -> Option<u32> {
    if timescale == 0
        || segment_duration == 0
        || !track_duration_seconds.is_finite()
        || track_duration_seconds <= 0.0
    {
        return None;
    }
    let count =
        (track_duration_seconds * f64::from(timescale) / f64::from(segment_duration) - 1e-9).ceil();
    (count >= 1.0 && count <= u32::MAX as f64).then_some(count as u32)
}

// Movie fragment duration (mehd) is authoritative for fragmented MP4;
// catalog durations can refer to a different edit or include rounded seconds.
fn movie_duration_seconds(initialization: &[u8]) -> Option<f64> {
    fn atom<'a>(mut bytes: &'a [u8], kind: &[u8; 4]) -> Option<&'a [u8]> {
        while bytes.len() >= 8 {
            let size = u32::from_be_bytes(bytes[..4].try_into().ok()?);
            let (length, header) = match size {
                0 => (bytes.len(), 8),
                1 => (
                    usize::try_from(u64::from_be_bytes(bytes.get(8..16)?.try_into().ok()?)).ok()?,
                    16,
                ),
                _ => (size as usize, 8),
            };
            if length < header || length > bytes.len() {
                return None;
            }
            let payload = &bytes[header..length];
            if &bytes[4..8] == kind {
                return Some(payload);
            }
            bytes = &bytes[length..];
        }
        None
    }
    let moov = atom(initialization, b"moov")?;
    let mvhd = atom(moov, b"mvhd")?;
    let offset = match *mvhd.first()? {
        0 => 12,
        1 => 20,
        _ => return None,
    };
    let scale = u32::from_be_bytes(mvhd.get(offset..offset + 4)?.try_into().ok()?);
    if scale == 0 {
        return None;
    }
    let mehd = atom(atom(moov, b"mvex")?, b"mehd")?;
    let ticks = match *mehd.first()? {
        0 => u64::from(u32::from_be_bytes(mehd.get(4..8)?.try_into().ok()?)),
        1 => u64::from_be_bytes(mehd.get(4..12)?.try_into().ok()?),
        _ => return None,
    };
    let seconds = ticks as f64 / f64::from(scale);
    (seconds > 0.0 && seconds <= 86_400.0).then_some(seconds)
}

fn normalize_dash_url(url: &str) -> String {
    url.replace("&amp;", "&")
}

async fn authenticated_client(interactive: bool) -> ProviderResult<Option<TidalClient>> {
    if let Some(client) = restore_session().await? {
        println!("Using saved Tidal session");
        return Ok(Some(client));
    }
    if !interactive {
        return Ok(None);
    }

    let auth = TidalAuth::with_pkce();
    let mut client = TidalClient::new(&auth);
    let login_url = client.initiate_pkce_login()?;

    println!("Visit this URL and sign in:\n{login_url}\n");
    print!("Paste the full callback URL: ");
    io::stdout().flush()?;

    let mut redirect_url = String::new();
    io::stdin().read_line(&mut redirect_url)?;
    client.finish_pkce_login(redirect_url.trim()).await?;
    client.refresh_user_info().await?;
    save_session(&client)?;

    let username = client
        .user_info
        .as_ref()
        .map(|user| user.username.as_str())
        .unwrap_or("unknown user");
    println!("Logged in as {username}");

    Ok(Some(client))
}

async fn restore_session() -> ProviderResult<Option<TidalClient>> {
    let session_json = match fs::read_to_string(session_path()) {
        Ok(session_json) => session_json,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };

    let mut client = match TidalClient::from_json(&session_json) {
        Ok(client) => client,
        Err(error) => {
            eprintln!("Saved Tidal session is invalid ({error}); signing in again");
            return Ok(None);
        }
    };

    if let Err(error) = client.refresh_access_token(false).await {
        eprintln!("Saved Tidal session cannot be refreshed ({error}); signing in again");
        return Ok(None);
    }

    if let Err(error) = client.refresh_user_info().await {
        eprintln!("Saved Tidal session cannot load the user ({error}); signing in again");
        return Ok(None);
    }

    save_session(&client)?;
    Ok(Some(client))
}

fn save_session(client: &TidalClient) -> ProviderResult<()> {
    let _credentials = crate::service_auth::credentials_guard();
    if crate::service_auth::disconnected("tidal") { return Ok(()); }
    let path = session_path();
    let mut options = fs::OpenOptions::new();
    options.create(true).truncate(true).write(true);

    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }

    let mut file = options.open(path)?;
    file.write_all(client.get_json().as_bytes())?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }

    Ok(())
}

fn session_path() -> PathBuf {
    crate::storage::config_path("tidal-session.json")
}

fn track_metadata_cache_path() -> PathBuf {
    crate::storage::cache_path("tidal-metadata-cache.json")
}

fn load_track_metadata_cache(path: &PathBuf) -> HashMap<String, TrackMetadata> {
    let encoded = match fs::read(path) {
        Ok(encoded) => encoded,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return HashMap::new(),
        Err(error) => {
            eprintln!("Could not read Tidal metadata cache: {error}");
            return HashMap::new();
        }
    };

    let mut cache = serde_json::from_slice::<HashMap<String, TrackMetadata>>(&encoded)
        .unwrap_or_else(|error| {
            eprintln!("Could not decode Tidal metadata cache: {error}");
            HashMap::new()
        });
    cache.retain(|_, metadata| {
        !matches!(
            metadata.quality.as_deref(),
            Some("LOW" | "HIGH" | "LOSSLESS" | "HI_RES" | "HI_RES_LOSSLESS")
        )
    });
    cache
}

fn save_track_metadata_cache(
    path: &PathBuf,
    cache: &HashMap<String, TrackMetadata>,
) -> ProviderResult<()> {
    let temporary_path = path.with_extension(format!("{}.tmp", std::process::id()));
    fs::write(&temporary_path, serde_json::to_vec(cache)?)?;
    fs::rename(temporary_path, path)?;
    Ok(())
}

fn validate_track_id(track_id: &str) -> ProviderResult<()> {
    track_id.parse::<u64>().map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("'{track_id}' is not a numeric Tidal track ID"),
        )
    })?;
    Ok(())
}

fn validate_album_id(album_id: &str) -> ProviderResult<()> {
    album_id.parse::<u64>().map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("'{album_id}' is not a numeric Tidal album ID"),
        )
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        MaximumPlaybackManifest, base_media_decode_time, dash_segment_count,
        movie_duration_seconds, normalize_dash_url, parse_dash_manifest,
        tidal_stream_quality_label,
    };

    #[tokio::test]
    async fn search_session_refreshes_before_request_and_retries_rejected_token_once() {
        use super::{
            RequestClientError, TidalAuth, TidalClient, TidalError, request_with_refreshed_session,
        };
        use std::sync::Mutex;

        // The acquisition callback represents the persisted, refreshed session.
        let refreshes = Mutex::new(Vec::new());
        let requests = Mutex::new(Vec::new());
        let result = request_with_refreshed_session(
            |rejected| {
                let token = if rejected.is_some() {
                    "replacement"
                } else {
                    "unexpired"
                };
                refreshes.lock().unwrap().push(rejected);
                std::future::ready(Ok(TidalClient::new(&TidalAuth::with_access_token(
                    token.into(),
                ))))
            },
            |client| {
                let token = client.session.auth.access_token.unwrap();
                requests.lock().unwrap().push(token.clone());
                std::future::ready(if token == "unexpired" {
                    Err(TidalError::RequestClient(RequestClientError::Unauthorized))
                } else {
                    Ok("search results")
                })
            },
        )
        .await
        .unwrap();

        assert_eq!(result, "search results");
        assert_eq!(
            *refreshes.lock().unwrap(),
            vec![None, Some("unexpired".into())]
        );
        assert_eq!(*requests.lock().unwrap(), vec!["unexpired", "replacement"]);
    }

    #[tokio::test]
    async fn search_session_does_not_loop_or_refresh_on_unrelated_errors() {
        use super::{
            RequestClientError, TidalAuth, TidalClient, TidalError, request_with_refreshed_session,
        };
        use std::sync::atomic::{AtomicUsize, Ordering};

        for unauthorized in [true, false] {
            let acquisitions = AtomicUsize::new(0);
            let requests = AtomicUsize::new(0);
            let result: super::ProviderResult<()> = request_with_refreshed_session(
                |_| {
                    acquisitions.fetch_add(1, Ordering::SeqCst);
                    std::future::ready(Ok(TidalClient::new(&TidalAuth::with_access_token(
                        "token".into(),
                    ))))
                },
                |_| {
                    requests.fetch_add(1, Ordering::SeqCst);
                    std::future::ready(Err(TidalError::RequestClient(if unauthorized {
                        RequestClientError::Unauthorized
                    } else {
                        RequestClientError::Timeout
                    })))
                },
            )
            .await;
            assert!(result.is_err());
            let expected = if unauthorized { 2 } else { 1 };
            assert_eq!(requests.load(Ordering::SeqCst), expected);
            assert_eq!(acquisitions.load(Ordering::SeqCst), expected);
        }
    }

    #[tokio::test]
    async fn search_session_stops_when_refresh_fails() {
        use super::request_with_refreshed_session;

        let result: super::ProviderResult<()> = request_with_refreshed_session(
            |_| std::future::ready(Err(std::io::Error::other("refresh failed").into())),
            |_| async { panic!("must not search with stale credentials") },
        )
        .await;
        assert_eq!(result.unwrap_err().to_string(), "refresh failed");
    }

    #[tokio::test]
    async fn concurrent_rejection_reuses_an_already_refreshed_session() {
        use super::{TidalAuth, TidalClient, TidalProvider};

        let mut auth = TidalAuth::with_access_token("replacement".into());
        auth.refresh_token = Some("unused-refresh-token".into());
        auth.last_refresh_time = Some(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs(),
        );
        auth.refresh_expiry = Some(3600);
        let provider = TidalProvider::from_client(TidalClient::new(&auth)).unwrap();
        // If this forces another refresh, it will attempt a real request with
        // invalid credentials and fail instead of returning the current token.
        let client = provider
            .refreshed_client(Some("old-token".into()))
            .await
            .unwrap();
        assert_eq!(
            client.session.auth.access_token.as_deref(),
            Some("replacement")
        );
    }

    #[tokio::test]
    async fn timing_downloads_run_together_and_warm_playback_cache() {
        use crate::media_cache::MediaCache;
        use axum::{Router, http::Uri};
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        use tokio::sync::RwLock;

        let requests = Arc::new(AtomicUsize::new(0));
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let app = Router::new().fallback({
            let requests = requests.clone();
            let active = active.clone();
            let peak = peak.clone();
            move |uri: Uri| {
                let requests = requests.clone();
                let active = active.clone();
                let peak = peak.clone();
                async move {
                    requests.fetch_add(1, Ordering::SeqCst);
                    let concurrent = active.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(concurrent, Ordering::SeqCst);
                    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                    active.fetch_sub(1, Ordering::SeqCst);
                    let mut fragment = vec![0, 0, 0, 16, b't', b'f', b'd', b't', 0, 0, 0, 0];
                    fragment.extend_from_slice(
                        &if uri.path() == "/2" { 176_128u32 } else { 0u32 }.to_be_bytes(),
                    );
                    fragment
                }
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let xml = format!(
            r#"<MPD><Period><AdaptationSet mimeType="audio/mp4"><Representation codecs="flac"><SegmentTemplate timescale="44100" initialization="{base}/init" media="{base}/$Number$" /></Representation></AdaptationSet></Period></MPD>"#
        );
        let (manifest, _, _) = parse_dash_manifest(&xml).unwrap();
        let client = reqwest::Client::new();
        let cache = RwLock::new(MediaCache::default());
        let source = super::playback_source_from_dash(&client, &cache, manifest, 8)
            .await
            .unwrap();
        assert!(matches!(
            source,
            super::PlaybackSource::Dash {
                segment_duration: 176_128,
                ..
            }
        ));
        for path in ["init", "1", "2"] {
            let url = format!("{base}/{path}");
            assert!(cache.write().await.get(&url).is_some());
            super::download_dash_fragment(&client, &cache, &url)
                .await
                .unwrap();
        }
        assert_eq!(requests.load(Ordering::SeqCst), 3);
        assert_eq!(peak.load(Ordering::SeqCst), 3);
        server.abort();
    }

    #[test]
    fn reads_exact_hi_res_quality_from_tidal_manifest() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<MPD><Period><AdaptationSet mimeType="audio/mp4"><Representation id="FLAC_HIRES,192000,24" codecs="flac" bandwidth="5607961" audioSamplingRate="192000"><SegmentTemplate timescale="192000" duration="768000" startNumber="1" initialization="https://audio.example/init" media="https://audio.example/$Number$" /></Representation></AdaptationSet></Period></MPD>"#;

        let (manifest, sampling_rate_khz, bit_depth) = parse_dash_manifest(xml).unwrap();

        assert_eq!(manifest.codecs, "flac");
        assert_eq!(manifest.bitrate, Some(5_607_961));
        assert_eq!(sampling_rate_khz, Some(192.0));
        assert_eq!(bit_depth, Some(24));
        assert_eq!(
            tidal_stream_quality_label(
                &MaximumPlaybackManifest::Dash(manifest),
                sampling_rate_khz,
                bit_depth,
                "HI_RES_LOSSLESS",
            ),
            "FLAC 24-bit/192 kHz"
        );
    }

    #[tokio::test]
    async fn single_segment_timeline_resolves_without_probing_another_segment() {
        use crate::media_cache::MediaCache;
        use axum::{
            Router,
            http::{StatusCode, Uri},
        };
        use std::sync::{Arc, Mutex};
        use tokio::sync::RwLock;

        fn atom(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
            let mut bytes = ((payload.len() + 8) as u32).to_be_bytes().to_vec();
            bytes.extend_from_slice(kind);
            bytes.extend_from_slice(payload);
            bytes
        }
        let mut mvhd = vec![0; 12];
        mvhd.extend_from_slice(&44_100u32.to_be_bytes());
        let mut mehd = vec![0; 4];
        mehd.extend_from_slice(&43_928u32.to_be_bytes());
        let mut moov = atom(b"mvhd", &mvhd);
        moov.extend(atom(b"mvex", &atom(b"mehd", &mehd)));
        let initialization = atom(b"moov", &moov);
        let requests = Arc::new(Mutex::new(Vec::new()));
        let app = Router::new().fallback({
            let requests = requests.clone();
            move |uri: Uri| {
                let initialization = initialization.clone();
                let requests = requests.clone();
                async move {
                    requests.lock().unwrap().push(uri.path().to_owned());
                    if uri.path() == "/init" {
                        (StatusCode::OK, initialization)
                    } else {
                        (StatusCode::BAD_REQUEST, Vec::new())
                    }
                }
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let xml = format!(
            r#"<MPD><Period><AdaptationSet mimeType="audio/mp4"><Representation codecs="flac"><SegmentTemplate timescale="44100" startNumber="1" initialization="{base}/init" media="{base}/$Number$"><SegmentTimeline><S d="43928" /></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>"#
        );
        let (manifest, _, _) = parse_dash_manifest(&xml).unwrap();
        let result = super::playback_source_from_dash(
            &reqwest::Client::new(),
            &RwLock::new(MediaCache::default()),
            manifest,
            1,
        )
        .await;
        server.abort();
        match result.unwrap() {
            super::PlaybackSource::Dash {
                segment_duration, segment_count, track_duration_seconds, ..
            } => {
                assert_eq!(segment_duration, 43_928);
                assert_eq!(segment_count, Some(1));
                assert_eq!(track_duration_seconds, 43_928.0 / 44_100.0);
            }
            _ => panic!("expected segmented playback"),
        }
        assert_eq!(*requests.lock().unwrap(), ["/init"]);
    }

    #[test]
    fn timeline_timing_keeps_the_first_duration_and_preserves_explicit_timing() {
        for (attributes, expected_duration) in [
            ("", 176_128),
            (r#"duration="0""#, 176_128),
            (r#"duration="192000""#, 192_000),
        ] {
            let xml = format!(
                r#"<MPD><Period><AdaptationSet><Representation><SegmentTemplate {attributes} timescale="44100" initialization="https://audio.example/init" media="https://audio.example/$Number$"><SegmentTimeline><S t="0" d="176128" r="57"></S><S d="113972" /></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>"#
            );
            let (manifest, _, _) = parse_dash_manifest(&xml).unwrap();
            assert_eq!(manifest.duration, Some(expected_duration));
            assert_eq!(manifest.timescale, Some(44_100));
        }
    }

    #[test]
    fn decodes_xml_entities_in_signed_dash_urls() {
        let encoded = "https://audio.example/segment?token=abc&amp;expires=123";

        assert_eq!(
            normalize_dash_url(encoded),
            "https://audio.example/segment?token=abc&expires=123"
        );
    }

    #[test]
    fn calculates_dash_segment_count_from_track_duration() {
        assert_eq!(dash_segment_count(1_000, 4_000, 230.0), Some(58));
    }

    #[test]
    fn uses_fragmented_movie_duration_instead_of_rounded_catalog_duration() {
        fn atom(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
            let mut bytes = ((payload.len() + 8) as u32).to_be_bytes().to_vec();
            bytes.extend_from_slice(kind);
            bytes.extend_from_slice(payload);
            bytes
        }
        for version in [0, 1] {
            let mut mvhd = vec![0; if version == 0 { 12 } else { 20 }];
            mvhd[0] = version;
            mvhd.extend_from_slice(&44_100u32.to_be_bytes());
            let mut mehd = vec![version, 0, 0, 0];
            if version == 0 {
                mehd.extend_from_slice(&10_329_396u32.to_be_bytes());
            } else {
                mehd.extend_from_slice(&10_329_396u64.to_be_bytes());
            }
            let mut moov = atom(b"mvhd", &mvhd);
            moov.extend(atom(b"mvex", &atom(b"mehd", &mehd)));
            let initialization = atom(b"moov", &moov);
            let duration = movie_duration_seconds(&initialization).unwrap();
            assert_eq!(dash_segment_count(44_100, 176_128, duration), Some(59));
            assert_eq!(dash_segment_count(44_100, 176_128, 237.0), Some(60));
            for end in 0..initialization.len() {
                assert_eq!(movie_duration_seconds(&initialization[..end]), None);
            }
        }
    }

    #[test]
    fn reads_version_one_fragment_timestamp() {
        let fragment = [
            0, 0, 0, 20, b't', b'f', b'd', b't', 1, 0, 0, 0, 0, 0, 0, 0, 0, 2, 176, 0,
        ];

        assert_eq!(base_media_decode_time(&fragment), Some(176_128));
    }
}

/// Album summaries only name a quality tier: hi-res means 24-bit, lossless means CD quality.
fn album_bit_depth(audio_quality: Option<&str>, tags: Option<&[String]>) -> Option<u32> {
    let tags = tags.unwrap_or_default();
    let has = |tag: &str| tags.iter().any(|value| value == tag);
    if has("HIRES_LOSSLESS") || matches!(audio_quality, Some("HI_RES_LOSSLESS" | "HI_RES")) {
        Some(24)
    } else if has("LOSSLESS") || audio_quality == Some("LOSSLESS") {
        Some(16)
    } else {
        None
    }
}
