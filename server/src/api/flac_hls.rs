//! FLAC songs as HLS for the phone (`ambra_net::flac_hls`): Apple's player can't seek inside
//! a FLAC file, so it plays `playlist.m3u8`, `dash/init` and `dash/{n}` instead of `stream`,
//! the same routes segmented songs use. Each segment is whole FLAC frames, read from
//! the same bytes `stream` serves. The server's own FLAC downloads are served the same way
//! (`/api/downloads/play/.../playlist.m3u8`), read from the vault.

use std::{
    collections::HashMap,
    ops::Range,
    sync::{Arc, Mutex},
};

use ambra_net::flac_hls::{self, Header, Scan, Segment};
use axum::{
    body::Body,
    http::{
        HeaderValue, StatusCode,
        header::{ACCEPT_ENCODING, CACHE_CONTROL, CONTENT_RANGE, CONTENT_TYPE, RANGE},
    },
    response::Response,
};
use super::{ApiError, AppState};
use ambra_provider_api::{ProviderId, host::Client, methods::Location};

/// How a song's file was cut into segments, kept so each segment doesn't read the header again.
#[derive(Clone)]
struct Plan {
    header: Header,
    segments: Arc<Vec<Segment>>,
}

static PLANS: Mutex<Option<HashMap<String, Plan>>> = Mutex::new(None);
/// Plans kept at once; a song's is cheap to work out again.
const PLANS_KEPT: usize = 64;

/// Reads byte ranges of a FLAC file: the one `stream` serves for a track, or a download.
enum File {
    Url { url: String, http: reqwest::Client },
    /// Only its provider's plugin can produce the bytes.
    Plugin { client: Client, track_id: String },
    /// The server's downloaded copy, decrypted as it's read.
    Download { downloads: Arc<super::downloads::Downloads>, file: String },
}

impl File {
    async fn open(state: &AppState, provider: ProviderId, track_id: &str) -> Result<Self, ApiError> {
        let client = state.plugins.client(provider).await?;
        let source = client.playback_source(track_id.to_owned(), None, None).await?;
        Ok(match source.location {
            Location::Url { url } => Self::Url { url, http: state.download_http_client.clone() },
            Location::Stream => Self::Plugin { client, track_id: track_id.to_owned() },
            Location::Segmented(_) => return Err(ApiError::not_found(format!("Track {track_id} is served in its own segments"))),
        })
    }

    /// The bytes in `range`, and the file's whole length.
    async fn read(&self, range: Range<u64>) -> Result<(Vec<u8>, u64), ApiError> {
        let response = match self {
            Self::Download { downloads, file } => {
                let mut reader = downloads.store()?.open_file(file).map_err(ApiError::internal)?;
                return tokio::task::spawn_blocking(move || {
                    use std::io::{Read, Seek, SeekFrom};
                    let length = reader.len();
                    let range = range.start.min(length)..range.end.min(length);
                    let mut bytes = vec![0; (range.end - range.start) as usize];
                    reader.seek(SeekFrom::Start(range.start))?;
                    reader.read_exact(&mut bytes)?;
                    Ok::<_, std::io::Error>((bytes, length))
                })
                .await
                .map_err(ApiError::internal)?
                .map_err(ApiError::internal);
            }
            Self::Plugin { client, track_id } => client.audio(track_id, None, Some(&bytes_header(&range))).await?,
            Self::Url { url, http } => http.get(url).header(ACCEPT_ENCODING, "identity").header(RANGE, bytes_header(&range))
                .send().await.map_err(|error| ApiError::upstream(error.without_url()))?,
        };
        let length = response.headers().get(CONTENT_RANGE).and_then(|value| value.to_str().ok())
            .and_then(|value| value.rsplit('/').next()).and_then(|total| total.parse().ok())
            .or_else(|| response.content_length())
            .ok_or_else(|| ApiError::upstream("The service didn't say how long the song is"))?;
        let partial = response.status() == StatusCode::PARTIAL_CONTENT;
        let bytes = response.bytes().await.map_err(|error| ApiError::upstream(error.without_url()))?;
        // A server that ignores the range sends the whole file.
        let bytes = if partial { bytes.to_vec() } else { bytes.get(range.start as usize..(range.end as usize).min(bytes.len())).unwrap_or_default().to_vec() };
        Ok((bytes, length))
    }
}

fn bytes_header(range: &Range<u64>) -> String {
    format!("bytes={}-{}", range.start, range.end.saturating_sub(1))
}

async fn plan(state: &AppState, provider: ProviderId, track_id: &str) -> Result<(File, Plan), ApiError> {
    plan_for(File::open(state, provider, track_id).await?, &format!("{provider}:{track_id}")).await
}

/// How `file` is cut into segments, kept under `track_id`.
async fn plan_for(file: File, track_id: &str) -> Result<(File, Plan), ApiError> {
    if let Some(plan) = PLANS.lock().ok().and_then(|plans| plans.as_ref()?.get(track_id).cloned()) {
        return Ok((file, plan));
    }
    let (mut head, length) = file.read(0..64 * 1024).await?;
    let header = loop {
        match flac_hls::parse_header(&head) {
            Ok(header) => break header,
            Err(Some(needed)) if needed as u64 <= length && needed > head.len() => head = file.read(0..needed as u64).await?.0,
            Err(_) => return Err(ApiError::not_found(format!("Track {track_id} isn't FLAC this player can segment"))),
        }
    };
    let segments = match header.segments(length) {
        Some(segments) => segments,
        None => {
            // shortcut: a file without a seek table is read through once (all of it) before it plays; rare, since
            // providers' FLAC files carry one.
            let mut scan = Scan::new(&header, length);
            while !scan.done() {
                let from = scan.wanted();
                let (bytes, _) = file.read(from..from + 4 * flac_hls::MAX_FRAME as u64).await?;
                if !scan.feed(&bytes) {
                    return Err(ApiError::internal(format!("Track {track_id}'s FLAC frames couldn't be followed")));
                }
            }
            scan.segments().ok_or_else(|| ApiError::internal(format!("Track {track_id} has no segments")))?
        }
    };
    let plan = Plan { header, segments: Arc::new(segments) };
    if let Ok(mut plans) = PLANS.lock() {
        let plans = plans.get_or_insert_with(HashMap::new);
        if plans.len() >= PLANS_KEPT {
            plans.clear();
        }
        plans.insert(track_id.to_owned(), plan.clone());
    }
    Ok((file, plan))
}

fn respond(content_type: &'static str, body: Vec<u8>) -> Result<Response, ApiError> {
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, HeaderValue::from_static(content_type))
        .header(CACHE_CONTROL, "no-store")
        .body(Body::from(body))
        .map_err(ApiError::internal)
}

pub async fn playlist(state: &AppState, provider: ProviderId, track_id: &str, query: &str) -> Result<Response, ApiError> {
    playlist_of(plan(state, provider, track_id).await?, query)
}

pub async fn initialization(state: &AppState, provider: ProviderId, track_id: &str) -> Result<Response, ApiError> {
    initialization_of(plan(state, provider, track_id).await?)
}

pub async fn segment(state: &AppState, provider: ProviderId, track_id: &str, index: u32) -> Result<Response, ApiError> {
    segment_of(plan(state, provider, track_id).await?, track_id, index).await
}

/// The server's FLAC download `file`, planned under its own key.
async fn download_plan(state: &AppState, file: &str) -> Result<(File, Plan), ApiError> {
    plan_for(File::Download { downloads: state.downloads.clone(), file: file.to_owned() }, &format!("download:{file}")).await
}

pub async fn download_playlist(state: &AppState, file: &str, query: &str) -> Result<Response, ApiError> {
    playlist_of(download_plan(state, file).await?, query)
}

pub async fn download_initialization(state: &AppState, file: &str) -> Result<Response, ApiError> {
    initialization_of(download_plan(state, file).await?)
}

pub async fn download_segment(state: &AppState, file: &str, index: u32) -> Result<Response, ApiError> {
    segment_of(download_plan(state, file).await?, file, index).await
}

fn playlist_of((_, plan): (File, Plan), query: &str) -> Result<Response, ApiError> {
    respond("application/vnd.apple.mpegurl", flac_hls::playlist(&plan.segments, plan.header.sample_rate, query).into_bytes())
}

fn initialization_of((_, plan): (File, Plan)) -> Result<Response, ApiError> {
    respond("audio/mp4", flac_hls::init_segment(&plan.header))
}

async fn segment_of((file, plan): (File, Plan), track_id: &str, index: u32) -> Result<Response, ApiError> {
    let segment = *plan.segments.get(index as usize).ok_or_else(|| ApiError::not_found(format!("Segment {index} is outside this song")))?;
    let (bytes, _) = file.read(segment.start..segment.end).await?;
    let media = flac_hls::media_segment(&plan.header, index as usize, &segment, &bytes)
        .ok_or_else(|| ApiError::internal(format!("Track {track_id}'s segment {index} isn't whole FLAC frames")))?;
    respond("audio/mp4", media)
}
