//! The one list of calls the server can make. The trait plugins implement, the plugin's
//! dispatcher and the server's client are all generated from it, so they can't disagree.
use crate::{
    Error, ErrorCode, Result,
    connect::{Command, SessionPlayback, Status},
    credits::{AlbumInfo, CreditGroup},
    live::{LivePreload, LivePromote, LiveReserve, LiveStatus, StreamInfo},
    loudness::Loudness,
    models::*,
    playlists::{PlaylistContents, PlaylistEntry, PlaylistMove, ServicePlaylist},
    recommendations::{MixArtwork, Recommendations},
};
use bytes::Bytes;
use futures_util::{future::BoxFuture, stream::BoxStream};
use serde::{Deserialize, Serialize};
use std::{future::Future, ops::Range};

/// The signed-in account, as far as the server and apps need to know it.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Account {
    pub signed_in: bool,
    /// What this account can do on this platform, out of the manifest's capabilities.
    pub capabilities: Vec<String>,
    /// Service-specific subscription details, passed on to the apps unread.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entitlements: Option<serde_json::Value>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginStart {
    /// Already signed in, or signed in without needing a page.
    pub connected: bool,
    /// The page the listener signs in on.
    pub url: Option<String>,
}

/// How good a download should be.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Quality {
    Max,
    HiRes,
    Cd,
    Lossy,
}

/// Where a track's audio comes from.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackSource {
    pub location: Location,
    pub mime_type: String,
    pub quality: String,
    pub sampling_rate_khz: Option<f64>,
    pub bit_depth: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Location {
    /// The server fetches this address itself, so the audio never crosses the plugin's socket.
    Url { url: String },
    /// Numbered segments the server fetches itself.
    Segmented(Segments),
    /// Only the plugin can produce the bytes: `Provider::open_audio`.
    Stream,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Segments {
    pub initialization_url: String,
    /// `$Number$` stands for the segment's number.
    pub media_url_template: String,
    pub codecs: String,
    pub bandwidth: Option<u32>,
    pub timescale: u32,
    pub segment_duration: u32,
    pub start_number: u32,
    pub segment_count: Option<u32>,
    pub track_duration_seconds: f64,
}

/// An album's playable tracks in order, and those that couldn't be loaded.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AlbumTracks {
    pub tracks: Vec<TrackMetadata>,
    pub failed: Vec<(String, String)>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ConnectSnapshot {
    pub status: Status,
    pub session: SessionPlayback,
}

/// Audio only the plugin can produce, opened but not yet read.
pub struct Audio {
    pub mime_type: String,
    pub length: u64,
    pub quality: Option<String>,
    /// The file extension a download of it gets.
    pub container: Option<String>,
    /// Awaited beside the opening bytes, only when the stream is read from its start.
    pub loudness: BoxFuture<'static, Loudness>,
    pub read: Box<dyn FnOnce(Range<u64>) -> BoxStream<'static, std::io::Result<Bytes>> + Send>,
}

/// A live renderer's stream, already framed (`ambra_shared::live_pcm`).
pub type LiveBody = BoxStream<'static, std::io::Result<Bytes>>;

macro_rules! methods {
    ($($(#[$doc:meta])* $name:ident($($argument:ident: $type:ty),*) -> $answer:ty;)*) => {
        /// A music service. Every call a provider doesn't implement answers `unsupported`.
        pub trait Provider: Send + Sync + 'static {
            $($(#[$doc])* #[allow(unused_variables)]
            fn $name(&self, $($argument: $type),*) -> impl Future<Output = Result<$answer>> + Send {
                async { Err(Error::unsupported(stringify!($name))) }
            })*

            /// Opens audio whose source is `Location::Stream`.
            #[allow(unused_variables)]
            fn open_audio(&self, track_id: String, quality: Option<Quality>) -> impl Future<Output = Result<Audio>> + Send {
                async { Err(Error::unsupported("audio streams")) }
            }
            /// Opens a reserved live stream for `client`, or for this computer when it's none.
            #[allow(unused_variables)]
            fn open_live(&self, stream_id: String, client: Option<String>, compressed: bool) -> impl Future<Output = Result<LiveBody>> + Send {
                async { Err(Error::unsupported("live streams")) }
            }
            /// The provider's own routes: `/shared/...` for paired apps and `/local/...` for the
            /// server's computer. The server has already checked who is calling.
            fn routes(&self) -> axum::Router {
                axum::Router::new()
            }
            /// Finishes what must not be cut off; the process ends when this returns.
            fn shutdown(&self) -> impl Future<Output = ()> + Send {
                async {}
            }
        }

        pub(crate) async fn dispatch<P: Provider>(provider: &P, method: &str, body: &[u8]) -> Result<Vec<u8>> {
            match method {
                $(stringify!($name) => {
                    #[derive(Deserialize)]
                    struct Arguments { $($argument: $type),* }
                    #[allow(unused_variables)]
                    let arguments: Arguments = serde_json::from_slice(body)
                        .map_err(|error| Error::new(ErrorCode::InvalidRequest, format!("{method}: {error}")))?;
                    let answer = provider.$name($(arguments.$argument),*).await?;
                    serde_json::to_vec(&answer).map_err(|error| Error::new(ErrorCode::Internal, error.to_string()))
                })*
                _ => Err(Error::unsupported(method)),
            }
        }

        impl crate::host::Client {
            $($(#[$doc])* pub async fn $name(&self, $($argument: $type),*) -> Result<$answer> {
                self.call(stringify!($name), &serde_json::json!({ $(stringify!($argument): $argument),* })).await
            })*
        }
    };
}

methods! {
    /// Signs in with the saved login, if there is one. An error means it may work later.
    restore() -> Account;
    /// The current account; `live` asks the service whether the session still works.
    account(live: bool) -> Account;
    /// `browser`: the page opens on the listener's device, which sends the callback back.
    login_start(browser: bool) -> LoginStart;
    login_complete(callback_url: String) -> Account;
    login_cancel() -> ();
    /// Forgets the account and deletes its credentials.
    logout() -> ();

    track(track_id: String) -> TrackMetadata;
    /// `unsupported` makes the server load each of `album_track_ids` instead.
    album_tracks(album_id: String, concurrency: usize) -> AlbumTracks;
    album_track_ids(album_id: String) -> Vec<String>;
    album_upc(album_id: String) -> Option<String>;
    /// The album a link on one of the manifest's `linkHosts` opens.
    album_from_link(link: String) -> Option<String>;
    artist(artist_id: String) -> CatalogArtist;
    artist_profile(artist_id: String) -> ArtistProfileMetadata;
    artist_albums(artist_id: String, offset: u32, limit: u32) -> CatalogAlbumsPage;
    search_tracks(query: String, limit: u32, offset: u32) -> SearchPage;
    search_catalog(query: String, limit: u32) -> CatalogSearchPage;
    track_radio(track_id: String, limit: usize) -> Vec<TrackMetadata>;

    /// No `quality` is what playback uses; downloads ask for one.
    playback_source(track_id: String, quality: Option<Quality>, duration_seconds: Option<u64>) -> PlaybackSource;
    playback_metadata(track_id: String) -> TrackPlaybackMetadata;
    loudness(track_id: String) -> Loudness;

    playlists() -> Vec<ServicePlaylist>;
    playlist(id: String) -> PlaylistContents;
    playlist_add(id: String, track_id: String, revision: String) -> ();
    playlist_remove(id: String, entries: Vec<PlaylistEntry>, revision: String) -> ();
    playlist_move(id: String, moves: Vec<PlaylistMove>, entries: Vec<PlaylistEntry>, revision: String) -> ();
    playlist_rename(id: String, name: String, revision: String) -> ();
    playlist_delete(id: String) -> ();
    /// `unsupported` makes the server keep the cover itself. Base64-encoded JPEG.
    playlist_set_cover(id: String, jpeg: String) -> ();

    recommendations() -> Recommendations;
    /// `recent_track_ids`: this provider's tracks in the listening history, latest first.
    recommendation_tracks(id: String, recent_track_ids: Vec<String>) -> Vec<TrackMetadata>;
    recommendation_artwork(id: String, recent_track_ids: Vec<String>) -> MixArtwork;

    track_credits(track_id: String) -> Vec<CreditGroup>;
    album_info(album_id: String) -> AlbumInfo;
    album_id_by_upc(upc: String) -> Option<String>;
    /// The largest cover of exactly this release.
    album_artwork_by_upc(upc: String) -> Option<String>;

    connect_snapshot() -> ConnectSnapshot;
    connect_command(command: Command) -> ();
    /// Changes the remote queue. False: it moved on from revision `base` meanwhile.
    connect_queue(base: u64, queue: serde_json::Value, play: Option<String>) -> bool;
    /// Whether someone has the device list open, so it is kept fresher.
    connect_watch(watching: bool) -> ();

    live_status() -> LiveStatus;
    live_reserve(request: LiveReserve) -> StreamInfo;
    live_preload(request: LivePreload) -> Option<StreamInfo>;
    live_promote(request: LivePromote) -> bool;
    live_stop() -> ();
    live_pause() -> ();
    live_retry() -> ();
    /// Ends the current stream at once, without waiting for the renderer to exit.
    live_interrupt() -> ();
    /// Which renderer an output is really playing: live, not live, or none.
    live_report(live: Option<bool>) -> ();
}
