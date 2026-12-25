//! The real server with a real plugin process (`examples/demo-plugin.rs`), over HTTP.
mod common;
use common::*;
use reqwest::{StatusCode, header};
use serde_json::{Value, json};
use std::time::Duration;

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
    // It has no catalog search of its own, so what its songs name stands in for one.
    let (_, catalog) = server.get("/api/search/catalog?provider=demo&query=a").await;
    assert_eq!((catalog["tracks"].as_array().unwrap().len(), &catalog["artists"][0]["name"]), (2, &json!("Demo")));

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
async fn a_providers_own_routes_are_passed_on_after_the_access_check() {
    let directory = tempfile::tempdir().unwrap();
    let plugin = unpacked(directory.path(), 1);
    let server = start(directory.path(), Some(&plugin), &[]).await;
    let shared = server.http.get(format!("{}/api/demo/hello?a=1", server.url)).header(header::COOKIE, "secret=1").send().await.unwrap();
    assert_eq!(shared.json::<Value>().await.unwrap(), json!({ "query": "a=1", "authorization": false }));
    let local = |host: &str| server.http.post(format!("{}/api/local/demo/settings", server.url)).header(header::HOST, host).body("x=1").send();
    let answer = local("localhost").await.unwrap();
    assert_eq!((answer.status(), answer.text().await.unwrap().as_str()), (StatusCode::ACCEPTED, "x=1"));
    // A page elsewhere, or another device, can't reach the local ones.
    assert_eq!(local("music.example").await.unwrap().status(), StatusCode::FORBIDDEN);
    assert_eq!(server.get("/api/unheard-of/hello").await.0, StatusCode::NOT_FOUND);
    assert_eq!(server.get("/api/demo/nothing").await.0, StatusCode::NOT_FOUND);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_providers_own_device_takes_over_the_session_and_gives_it_back() {
    let directory = tempfile::tempdir().unwrap();
    let plugin = unpacked(directory.path(), 1);
    let server = start(directory.path(), Some(&plugin), &[]).await;
    server.sign_in().await;
    let transfer = || server.post("/api/connect/demo", json!({ "type": "transfer", "deviceId": "speaker" }));
    let (status, answer) = transfer().await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let (_, session) = server.get("/api/session").await;
    assert_eq!((&session["connectProvider"], &session["spotifyConnect"]["deviceId"]), (&json!("demo"), &json!("speaker")), "{session}");
    // The server moves the remote position along between the provider's messages.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(server.get("/api/session").await.1["positionSeconds"].as_f64().unwrap() >= 1.25);

    // Choosing one of the server's own outputs again asks the provider to let go.
    let own = json!({ "action": "output", "output": { "endpointId": "desk", "deviceId": "spk", "endpointName": "Desk", "deviceName": "Speakers" } });
    assert_eq!(server.post("/api/session/command", own).await.0, StatusCode::OK);
    assert_eq!(server.get("/api/session").await.1["spotifyConnect"], Value::Null);

    // A provider that dies while its device plays gives the session back too.
    assert_eq!(transfer().await.0, StatusCode::OK);
    server.get("/api/search/tracks?provider=demo&query=crash").await;
    for _ in 0..50 {
        if server.get("/api/session").await.1["spotifyConnect"].is_null() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("the session stayed with a device nobody can reach");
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

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn plugins_end_with_the_server_even_when_it_is_killed() {
    let directory = tempfile::tempdir().unwrap();
    let plugin = unpacked(directory.path(), 1);
    let mut server = start(directory.path(), Some(&plugin), &[]).await;
    server.sign_in().await;
    let executable = plugin.join("demo-plugin");
    assert_eq!(running(&executable), 1);
    server.process.kill().await.unwrap();
    for _ in 0..100 {
        if running(&executable) == 0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the plugin outlived the server");
}
