//! A provider served over a real socket and called the way the server calls it.
use ambra_provider_api::{
    Error, ErrorCode, Provider, Result,
    host::{Client, address},
    loudness::{LOUDNESS_HEADER, Loudness},
    methods::{Account, Audio, Quality},
    models::SearchPage,
    plugin,
};
use bytes::Bytes;
use futures_util::{StreamExt, stream};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

const TOKEN: &str = "test-token";
const LENGTH: u64 = 4 * 1024 * 1024;

#[derive(Default)]
struct Fake {
    chunks_read: Arc<AtomicUsize>,
    call_dropped: Arc<AtomicBool>,
}

struct OnDrop(Arc<AtomicBool>);
impl Drop for OnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

fn byte_at(offset: u64) -> u8 {
    (offset % 251) as u8
}

impl Provider for Fake {
    async fn account(&self, live: bool) -> Result<Account> {
        if live {
            let _dropped = OnDrop(self.call_dropped.clone());
            tokio::time::sleep(Duration::from_secs(60)).await;
        }
        Ok(Account { signed_in: true, capabilities: vec!["search".into()], entitlements: None })
    }
    async fn search_tracks(&self, query: String, limit: u32, offset: u32) -> Result<SearchPage> {
        Ok(SearchPage { tracks: vec![], track_ids: vec![format!("{query}/{limit}/{offset}")], next_offset: Some(offset + limit) })
    }
    async fn track(&self, _: String) -> Result<ambra_provider_api::models::TrackMetadata> {
        Err(Error::new(ErrorCode::NotFound, "No such track"))
    }
    async fn open_audio(&self, _: String, quality: Option<Quality>) -> Result<Audio> {
        let chunks_read = self.chunks_read.clone();
        Ok(Audio {
            mime_type: "audio/flac".into(),
            length: LENGTH,
            quality: quality.map(|quality| format!("{quality:?}")),
            container: Some("flac".into()),
            loudness: Box::pin(async { Loudness { track_gain_db: Some(-7.5), ..Loudness::default() } }),
            read: Box::new(move |range| {
                stream::iter(range.step_by(64 * 1024).map(move |start| (start, (start + 64 * 1024).min(LENGTH))))
                    .map(move |(start, end)| {
                        chunks_read.fetch_add(1, Ordering::SeqCst);
                        Ok(Bytes::from_iter((start..end).map(byte_at)))
                    })
                    .boxed()
            }),
        })
    }
    fn routes(&self) -> axum::Router {
        axum::Router::new().route("/local/echo", axum::routing::post(|headers: axum::http::HeaderMap, body: String| async move {
            (axum::http::StatusCode::IM_A_TEAPOT, format!("{}:{body}", headers[plugin::CLIENT_HEADER].to_str().unwrap()))
        }))
    }
}

struct Served {
    client: Client,
    address: String,
    chunks_read: Arc<AtomicUsize>,
    call_dropped: Arc<AtomicBool>,
    _directory: tempfile::TempDir,
}

async fn served() -> Served {
    let directory = tempfile::Builder::new().prefix("ambra").tempdir_in(if cfg!(unix) { "/tmp".into() } else { std::env::temp_dir() }).unwrap();
    let address = address(directory.path(), "fake");
    let fake = Fake::default();
    let (chunks_read, call_dropped) = (fake.chunks_read.clone(), fake.call_dropped.clone());
    let app = plugin::router(Arc::new(fake), TOKEN.into());
    let listening = address.clone();
    tokio::spawn(async move { plugin::serve(&listening, app).await.unwrap() });
    let client = Client::new(&address, TOKEN).unwrap();
    for _ in 0..200 {
        if client.account(false).await.is_ok() { break; }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    Served { client, address, chunks_read, call_dropped, _directory: directory }
}

#[tokio::test]
async fn calls_carry_arguments_answers_and_typed_errors() {
    let served = served().await;
    let page = served.client.search_tracks("a \"b\" é".into(), 10, 20).await.unwrap();
    assert_eq!((page.track_ids[0].as_str(), page.next_offset), ("a \"b\" é/10/20", Some(30)));
    let missing = served.client.track("1".into()).await.unwrap_err();
    assert_eq!((missing.code, missing.message.as_str()), (ErrorCode::NotFound, "No such track"));
    assert_eq!(served.client.playlists().await.unwrap_err().code, ErrorCode::Unsupported);
}

#[tokio::test]
async fn only_the_server_that_started_a_plugin_may_call_it() {
    let served = served().await;
    let stranger = Client::new(&served.address, "wrong").unwrap();
    assert!(stranger.account(false).await.is_err());
    assert!(stranger.audio("1", None, None).await.is_err());
    let gone = Client::new(&format!("{}-gone", served.address), TOKEN).unwrap();
    assert_eq!(gone.account(false).await.unwrap_err().code, ErrorCode::Unavailable);
}

#[tokio::test]
async fn audio_arrives_unchanged_and_honours_ranges() {
    let served = served().await;
    let whole = served.client.audio("1", Some(Quality::Max), None).await.unwrap();
    assert_eq!(whole.status(), 200);
    assert_eq!(whole.content_length(), Some(LENGTH));
    assert_eq!(whole.headers()[LOUDNESS_HEADER], "track=-7.5");
    assert_eq!(whole.headers()[plugin::QUALITY_HEADER], "Max");
    let bytes = whole.bytes().await.unwrap();
    assert!(bytes.len() as u64 == LENGTH && bytes.iter().enumerate().all(|(index, byte)| *byte == byte_at(index as u64)));

    let part = served.client.audio("1", None, Some("bytes=1000-1999")).await.unwrap();
    assert_eq!(part.status(), 206);
    assert_eq!(part.headers()["content-range"], format!("bytes 1000-1999/{LENGTH}"));
    assert!(!part.headers().contains_key(LOUDNESS_HEADER));
    let part = part.bytes().await.unwrap();
    assert!(part.len() == 1000 && part[0] == byte_at(1000) && part[999] == byte_at(1999));
    assert_eq!(served.client.audio("1", None, Some("bytes=99999999-")).await.unwrap_err().code, ErrorCode::RangeNotSatisfiable);
}

#[tokio::test]
async fn a_slow_or_departed_listener_stops_the_plugin_producing() {
    let served = served().await;
    let mut audio = served.client.audio("1", None, None).await.unwrap();
    assert!(audio.chunk().await.unwrap().is_some());
    tokio::time::sleep(Duration::from_millis(100)).await;
    let read = served.chunks_read.load(Ordering::SeqCst);
    assert!(read < 64, "an unread stream must not be produced whole ({read} of 64 chunks)");
    drop(audio);
    tokio::time::sleep(Duration::from_millis(100)).await;
    let after = served.chunks_read.load(Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(after, served.chunks_read.load(Ordering::SeqCst));
}

#[tokio::test]
async fn dropping_a_call_cancels_it_in_the_plugin() {
    let served = served().await;
    let waiting = tokio::time::timeout(Duration::from_millis(100), served.client.account(true)).await;
    assert!(waiting.is_err());
    for _ in 0..100 {
        if served.call_dropped.load(Ordering::SeqCst) { return; }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the plugin kept working on a call nobody waits for");
}

#[tokio::test]
async fn extension_routes_pass_through_as_they_are() {
    let served = served().await;
    let answer = served.client
        .forward(axum::http::Method::POST, "local/echo", &Default::default(), Some("phone"), "hi".into())
        .await.unwrap();
    assert_eq!(answer.status(), 418);
    assert_eq!(answer.text().await.unwrap(), "phone:hi");
}
