//! A music provider that needs no account: every track is generated. It is the example to start
//! a new provider from, and what the server's own tests and benchmarks run against.
//!
//! A track's ID says how it behaves: `stream-1000000` is that many bytes only the plugin can
//! produce, and `url-…` is an address the server fetches itself.
use ambra_provider_api::{
    Error, ErrorCode, Provider, ProviderId, Result,
    connect::{Command, Playback},
    loudness::Loudness,
    methods::{Account, Audio, ConnectSnapshot, Location, LoginStart, PlaybackSource, Quality},
    models::{ArtistMetadata, PlaybackKind, PlaybackMetadata, SearchPage, TrackMetadata},
    plugin::{Event, Host},
    support::{storage, write_private},
};
use bytes::Bytes;
use futures_util::StreamExt;
use std::sync::Arc;

const ID: ProviderId = ProviderId::from_static("demo");
const CHUNK: u64 = 64 * 1024;

struct Demo;

/// The byte at `offset` of every generated track, so a listener can check what it received.
fn byte_at(offset: u64) -> u8 {
    (offset.wrapping_mul(31) ^ (offset >> 8)) as u8
}

fn session() -> std::path::PathBuf {
    storage::config_path("session")
}

fn account() -> Account {
    if !session().is_file() {
        return Account::default();
    }
    Account { signed_in: true, capabilities: ["search", "playback", "lossless", "downloads"].map(str::to_owned).into(), entitlements: None }
}

fn signed_in() -> Result<()> {
    if session().is_file() { Ok(()) } else { Err(Error::not_signed_in()) }
}

fn length(track_id: &str) -> Result<u64> {
    track_id.rsplit('-').next().and_then(|length| length.parse().ok()).filter(|length| *length > 0)
        .ok_or_else(|| Error::new(ErrorCode::NotFound, "There is no such track"))
}

fn track(id: &str) -> TrackMetadata {
    let artist = ArtistMetadata { provider_id: "1".into(), name: "Demo".into(), image_url: None };
    TrackMetadata {
        id: format!("{ID}:{id}"),
        provider: ID,
        provider_track_id: id.to_owned(),
        title: format!("Track {id}"),
        version: None,
        primary_artist: artist.clone(),
        artists: vec![artist],
        album: None,
        duration_seconds: 180,
        track_number: None,
        disc_number: None,
        explicit: false,
        isrc: None,
        copyright: None,
        quality: Some("Lossless".into()),
        maximum_sampling_rate_khz: Some(44.1),
        maximum_bit_depth: Some(16),
        playback: PlaybackMetadata { kind: PlaybackKind::Direct, url: format!("/api/providers/{ID}/tracks/{id}/stream") },
    }
}

impl Provider for Demo {
    async fn restore(&self) -> Result<Account> {
        Ok(account())
    }
    async fn account(&self, _live: bool) -> Result<Account> {
        Ok(account())
    }
    async fn login_start(&self, _browser: bool) -> Result<LoginStart> {
        let url = "https://demo.example/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A8790%2Fdemo";
        Ok(LoginStart { connected: false, url: Some(url.into()) })
    }
    async fn login_complete(&self, _callback_url: String) -> Result<Account> {
        write_private(&session(), b"signed in").map_err(|error| Error::new(ErrorCode::Internal, error))?;
        Ok(account())
    }
    async fn login_cancel(&self) -> Result<()> {
        Ok(())
    }
    async fn logout(&self) -> Result<()> {
        Ok(std::fs::remove_file(session())?)
    }

    async fn track(&self, track_id: String) -> Result<TrackMetadata> {
        signed_in()?;
        length(&track_id)?;
        Ok(track(&track_id))
    }
    async fn search_tracks(&self, query: String, _limit: u32, _offset: u32) -> Result<SearchPage> {
        signed_in()?;
        if query == "crash" {
            std::process::abort();
        }
        // One found with its details, and one the server has to look up.
        Ok(SearchPage { tracks: vec![track("stream-1000")], track_ids: vec!["stream-2000".into()], next_offset: None })
    }

    async fn shutdown(&self) {
        // Stands in for a provider with much to put away.
        if std::path::Path::new("slow-to-stop").exists() {
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        }
    }

    async fn playback_source(&self, track_id: String, _quality: Option<Quality>, _duration_seconds: Option<u64>) -> Result<PlaybackSource> {
        signed_in()?;
        length(&track_id)?;
        let location = match std::env::var("AMBRA_DEMO_CDN") {
            Ok(cdn) if track_id.starts_with("url-") => Location::Url { url: format!("{cdn}/{track_id}") },
            _ => Location::Stream,
        };
        Ok(PlaybackSource { location, mime_type: "audio/flac".into(), quality: "Lossless".into(), sampling_rate_khz: Some(44.1), bit_depth: Some(16) })
    }
    async fn loudness(&self, _track_id: String) -> Result<Loudness> {
        Ok(Loudness { track_gain_db: Some(-7.5), ..Loudness::default() })
    }
    async fn open_audio(&self, track_id: String, _quality: Option<Quality>) -> Result<Audio> {
        signed_in()?;
        Ok(Audio {
            mime_type: "audio/flac".into(),
            length: length(&track_id)?,
            quality: Some("Lossless".into()),
            container: Some("flac".into()),
            loudness: Box::pin(async { Loudness { track_gain_db: Some(-7.5), ..Loudness::default() } }),
            read: Box::new(|range| {
                // Generated once per opened track: a benchmark should measure the way, not the source.
                let pattern: Bytes = (0..CHUNK + 256 * 256).map(byte_at).collect::<Vec<_>>().into();
                futures_util::stream::unfold(range.start, move |start| {
                    let (pattern, end) = (pattern.clone(), range.end);
                    async move {
                        if start >= end {
                            return None;
                        }
                        let length = CHUNK.min(end - start);
                        let phase = (start % (256 * 256)) as usize;
                        Some((Ok(pattern.slice(phase..phase + length as usize)), start + length))
                    }
                }).boxed()
            }),
        })
    }

    /// A pretend speaker that can take over what the server plays.
    async fn connect_snapshot(&self) -> Result<ConnectSnapshot> {
        Ok(ConnectSnapshot::default())
    }
    async fn connect_command(&self, command: Command) -> Result<()> {
        let host = Host::from_env()?;
        match command {
            Command::Transfer { device_id } => {
                let handoff = host.connect_handoff().await?;
                // Refused once playback has moved on since that moment.
                if host.connect_position(&handoff).await?.is_none() {
                    return Err(Error::new(ErrorCode::Conflict, "Playback changed"));
                }
                host.connect_enter(&handoff).await?;
                let mut snapshot = ConnectSnapshot::default();
                snapshot.session.output.device_id = Some(device_id);
                snapshot.session.playback = Some(Playback {
                    uri: "demo:1".into(), title: "Remote song".into(), position_ms: 1000, duration_ms: 180_000, playing: true, buffering: false,
                });
                host.send(Event::Connect(Box::new(snapshot))).await
            }
            Command::Disconnect => host.connect_leave().await,
            _ => Err(Error::unsupported("this")),
        }
    }

    /// Extra routes: `/api/demo/hello` for every app, `/api/local/demo/settings` for the server's computer.
    fn routes(&self) -> axum::Router {
        use axum::{extract::RawQuery, http::HeaderMap, routing::{get, post}};
        axum::Router::new()
            .route("/shared/demo/hello", get(|RawQuery(query): RawQuery, headers: HeaderMap| async move {
                axum::Json(serde_json::json!({ "query": query, "authorization": headers.contains_key("cookie") }))
            }))
            .route("/shared/connect/demo", post(|axum::Json(command): axum::Json<Command>| async move {
                Demo.connect_command(command).await.map(|()| axum::Json(()))
            }))
            .route("/local/demo/settings", post(|body: String| async move { (axum::http::StatusCode::ACCEPTED, body) }))
    }
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    // Stands in for a release that starts, and then turns out to be broken in use.
    if std::path::Path::new("broken-in-use").exists() && storage::data_path("x").parent().is_some_and(|data| data.ends_with("demo/data")) {
        tokio::spawn(async {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            std::process::abort();
        });
    }
    ambra_provider_api::plugin::run(ID, env!("CARGO_PKG_VERSION"), Arc::new(Demo)).await
}
