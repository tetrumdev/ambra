//! The real server with a real plugin process (`examples/demo-plugin.rs`), over HTTP.
use reqwest::{Client, StatusCode, header};
use serde_json::{Value, json};
use std::{path::{Path, PathBuf}, process::Stdio, time::Duration};
use tokio::process::{Child, Command};

struct Server {
    process: Child,
    url: String,
    http: Client,
}

fn exe(name: &str) -> String {
    format!("{name}{}", std::env::consts::EXE_SUFFIX)
}

/// A folder as an unpacked plugin release has it.
fn unpacked(directory: &Path, api_major: u32) -> PathBuf {
    let plugin = directory.join("unpacked");
    std::fs::create_dir_all(&plugin).unwrap();
    let built = Path::new(env!("CARGO_BIN_EXE_ambra")).parent().unwrap().join("examples").join(exe("demo-plugin"));
    std::fs::copy(built, plugin.join(exe("demo-plugin"))).unwrap();
    std::fs::write(plugin.join("plugin.json"), json!({
        "id": "demo", "name": "Demo", "version": "1.0.0", "api": { "major": api_major, "minor": 0 }, "executable": "demo-plugin",
        "capabilities": ["search", "playback"], "linkHosts": ["demo.example"],
    }).to_string()).unwrap();
    plugin
}

async fn start(directory: &Path, plugin: Option<&Path>, environment: &[(&str, &str)]) -> Server {
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let mut command = Command::new(env!("CARGO_BIN_EXE_ambra"));
    command.args(["serve", "--bind", &format!("127.0.0.1:{port}")])
        .env("AMBRA_CONFIG_DIR", directory.join("config")).env("AMBRA_DATA_DIR", directory.join("data")).env("AMBRA_CACHE_DIR", directory.join("cache"))
        .env_remove("AMBRA_SERVER_ADDRESS").envs(environment.iter().copied())
        .stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true);
    if let Some(plugin) = plugin {
        command.env("AMBRA_PLUGIN_PATH", plugin);
    }
    let server = Server { process: command.spawn().unwrap(), url: format!("http://127.0.0.1:{port}"), http: Client::new() };
    for _ in 0..400 {
        if server.http.get(format!("{}/api/health", server.url)).send().await.is_ok() {
            return server;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the server never answered");
}

impl Server {
    async fn get(&self, path: &str) -> (StatusCode, Value) {
        let response = self.http.get(format!("{}{path}", self.url)).send().await.unwrap();
        (response.status(), response.json().await.unwrap_or_default())
    }
    async fn post(&self, path: &str, body: Value) -> (StatusCode, Value) {
        let response = self.http.post(format!("{}{path}", self.url)).json(&body).send().await.unwrap();
        (response.status(), response.json().await.unwrap_or_default())
    }
    async fn provider(&self, id: &str) -> Value {
        self.get("/api/providers").await.1["providers"].as_array().unwrap().iter().find(|provider| provider["id"] == id).cloned().unwrap_or_default()
    }
    async fn sign_in(&self) {
        let (status, start) = self.post("/api/auth/demo/start", json!({})).await;
        assert_eq!(status, StatusCode::OK, "{start}");
        assert_eq!(start["status"], "callbackRequired");
        let callback = |host: &str| json!({ "callbackUrl": format!("http://{host}/demo?code=1"), "attemptId": start["attemptId"] });
        let (status, _) = self.post("/api/auth/demo/complete", callback("attacker.example")).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "a callback for someone else is refused");
        let (status, answer) = self.post("/api/auth/demo/complete", callback("127.0.0.1:8790")).await;
        assert_eq!((status, &answer["status"]), (StatusCode::OK, &json!("connected")));
    }
}

fn expected(range: std::ops::Range<u64>) -> Vec<u8> {
    range.map(|offset| (offset.wrapping_mul(31) ^ (offset >> 8)) as u8).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn the_server_works_with_no_providers_installed() {
    let directory = tempfile::tempdir().unwrap();
    let server = start(directory.path(), None, &[]).await;
    for id in ["qobuz", "tidal", "spotify"] {
        assert_eq!(server.provider(id).await["state"], "notInstalled", "{id}");
        assert!(server.http.get(format!("{}/api/providers/{id}/icon", server.url)).send().await.unwrap().text().await.unwrap().contains("<svg"));
    }
    let (_, status) = server.get("/api/auth/status").await;
    assert_eq!(status, json!({ "qobuz": false, "spotify": false, "tidal": false }));
    let (status, library) = server.get("/api/library").await;
    assert_eq!((status, &library["tracks"]), (StatusCode::OK, &json!([])));
    assert_eq!(server.get("/api/search/providers").await.1, json!({ "providers": [] }));
    assert_eq!(server.get("/api/music/local/tracks").await.0, StatusCode::OK);
    // A saved Qobuz song stays saved; it only can't play.
    assert_eq!(server.get("/api/providers/qobuz/tracks/1/stream").await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(server.get("/api/providers/unheard-of/tracks/1/stream").await.0, StatusCode::SERVICE_UNAVAILABLE);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_plugin_signs_in_searches_and_streams_unchanged_audio() {
    let directory = tempfile::tempdir().unwrap();
    let plugin = unpacked(directory.path(), 1);
    let cdn = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let cdn_url = format!("http://{}", cdn.local_addr().unwrap());
    cdn.set_nonblocking(true).unwrap();
    let app = axum::Router::new().fallback(|headers: header::HeaderMap| async move {
        assert!(!headers.contains_key(header::AUTHORIZATION));
        ([(header::CONTENT_TYPE, "audio/flac")], expected(0..5000))
    });
    tokio::spawn(async move { axum::serve(tokio::net::TcpListener::from_std(cdn).unwrap(), app).await.unwrap() });
    let server = start(directory.path(), Some(&plugin), &[("AMBRA_DEMO_CDN", &cdn_url)]).await;

    assert_eq!(server.get("/api/search/tracks?provider=demo&query=a").await.0, StatusCode::BAD_REQUEST, "not signed in yet");
    server.sign_in().await;
    assert_eq!(server.get("/api/auth/status").await.1["demo"], true);
    assert_eq!(server.get("/api/search/providers").await.1, json!({ "providers": ["demo"] }));
    let (_, page) = server.get("/api/search/tracks?provider=demo&query=a").await;
    let ids: Vec<_> = page["tracks"].as_array().unwrap().iter().map(|track| track["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["demo:stream-1000", "demo:stream-2000"]);

    let stream = |track: &str| server.http.get(format!("{}/api/providers/demo/tracks/{track}/stream", server.url));
    let whole = stream("stream-3000000").send().await.unwrap();
    assert_eq!(whole.status(), StatusCode::OK);
    assert_eq!(whole.headers()["x-ambra-loudness"], "track=-7.5");
    assert_eq!(whole.headers()[header::CONTENT_LENGTH], "3000000");
    assert_eq!(whole.bytes().await.unwrap(), expected(0..3_000_000));
    let part = stream("stream-3000000").header(header::RANGE, "bytes=1234567-1299999").send().await.unwrap();
    assert_eq!(part.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(part.headers()[header::CONTENT_RANGE], "bytes 1234567-1299999/3000000");
    assert_eq!(part.bytes().await.unwrap(), expected(1_234_567..1_300_000));
    let past = stream("stream-1000").header(header::RANGE, "bytes=1000-").send().await.unwrap();
    assert_eq!((past.status(), past.headers()[header::CONTENT_RANGE].to_str().unwrap()), (StatusCode::RANGE_NOT_SATISFIABLE, "bytes */1000"));
    // An address the provider gives is fetched by the server itself.
    let direct = stream("url-5000").send().await.unwrap();
    assert_eq!(direct.headers()["x-ambra-loudness"], "track=-7.5");
    assert_eq!(direct.bytes().await.unwrap(), expected(0..5000));

    let download = server.http.get(format!("{}/api/downloads/source/demo/stream-70000", server.url)).send().await.unwrap();
    assert_eq!(download.headers()["x-ambra-container"], "flac");
    assert_eq!(download.bytes().await.unwrap(), expected(0..70_000));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_crash_stays_in_the_plugin_and_logins_and_libraries_survive() {
    let directory = tempfile::tempdir().unwrap();
    let plugin = unpacked(directory.path(), 1);
    let mut server = start(directory.path(), Some(&plugin), &[]).await;
    server.sign_in().await;
    let (status, _) = server.post("/api/library/tracks", json!({ "provider": "demo", "providerTrackId": "stream-1000" })).await;
    assert_eq!(status, StatusCode::OK);

    assert_eq!(server.get("/api/search/tracks?provider=demo&query=crash").await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(server.get("/api/health").await.0, StatusCode::OK);
    let mut recovered = false;
    for _ in 0..100 {
        recovered = server.get("/api/search/tracks?provider=demo&query=a").await.0 == StatusCode::OK;
        if recovered {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(recovered, "the plugin starts again by itself: {}", server.provider("demo").await);

    // The saved login comes back with the server, and the plugin's files are its own.
    server.process.kill().await.unwrap();
    let mut server = start(directory.path(), Some(&plugin), &[]).await;
    assert_eq!(server.get("/api/auth/status").await.1["demo"], true);
    assert!(directory.path().join("config/plugins/demo/session").is_file());
    assert_eq!(server.get("/api/library").await.1["tracks"][0]["id"], "demo:stream-1000");

    // Without the plugin its songs are unavailable, not gone.
    server.process.kill().await.unwrap();
    let mut server = start(directory.path(), None, &[]).await;
    let (_, library) = server.get("/api/library").await;
    assert_eq!((&library["tracks"], &library["unavailableTrackIds"]), (&json!([]), &json!(["demo:stream-1000"])));
    server.process.kill().await.unwrap();

    let server = start(directory.path(), Some(&plugin), &[]).await;
    assert_eq!(server.post("/api/auth/demo/disconnect", json!({})).await.0, StatusCode::OK);
    assert_eq!(server.get("/api/auth/status").await.1["demo"], false);
    assert!(!directory.path().join("config/plugins/demo/session").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_plugin_for_another_protocol_is_refused_and_says_why() {
    let directory = tempfile::tempdir().unwrap();
    let plugin = unpacked(directory.path(), 2);
    let server = start(directory.path(), Some(&plugin), &[]).await;
    assert_eq!(server.post("/api/auth/demo/start", json!({})).await.0, StatusCode::SERVICE_UNAVAILABLE);
    let provider = server.provider("demo").await;
    assert_eq!(provider["state"], "incompatible");
    assert!(provider["error"].as_str().unwrap().contains("Update the server"), "{provider}");
}

/// Whether a process still runs from `executable`.
#[cfg(unix)]
fn running(executable: &Path) -> bool {
    std::process::Command::new("pgrep").arg("-f").arg(executable).status().unwrap().success()
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn plugins_end_with_the_server_even_when_it_is_killed() {
    let directory = tempfile::tempdir().unwrap();
    let plugin = unpacked(directory.path(), 1);
    let mut server = start(directory.path(), Some(&plugin), &[]).await;
    server.sign_in().await;
    let executable = plugin.join("demo-plugin");
    assert!(running(&executable));
    server.process.kill().await.unwrap();
    for _ in 0..100 {
        if !running(&executable) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the plugin outlived the server");
}
