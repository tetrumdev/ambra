//! A signed-out Spotify plugin must start without a music account.
use serde_json::{Value, json};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
};

#[cfg(unix)]
#[tokio::test]
async fn process_greets_authenticates_and_stops_with_its_parent() {
    let root = tempfile::tempdir().unwrap();
    let socket = root.path().join("spotify.sock");
    let mut child = Command::new(env!("CARGO_BIN_EXE_ambra-spotify"))
        .env("AMBRA_CONFIG_DIR", root.path().join("config"))
        .env("AMBRA_DATA_DIR", root.path().join("data"))
        .env("AMBRA_CACHE_DIR", root.path().join("cache"))
        .env("AMBRA_PLUGIN_SOCKET", &socket)
        .env("AMBRA_PLUGIN_TOKEN", "fixture-token")
        .env("AMBRA_PLUGIN_CONFIG_DIR", root.path().join("config"))
        .env("AMBRA_PLUGIN_DATA_DIR", root.path().join("data"))
        .env("AMBRA_PLUGIN_CACHE_DIR", root.path().join("cache"))
        .env_remove("AMBRA_SPOTIFY_ACCESS_TOKEN")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut line = String::new();
    tokio::time::timeout(
        Duration::from_secs(10),
        BufReader::new(child.stdout.take().unwrap()).read_line(&mut line),
    )
    .await
    .unwrap()
    .unwrap();
    let greeting: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(greeting["ambraPlugin"], 1);
    assert_eq!(greeting["id"], "spotify");
    let client = reqwest::Client::builder()
        .unix_socket(socket.clone())
        .no_proxy()
        .build()
        .unwrap();
    let url = "http://plugin/v1/call/account";
    assert_eq!(
        client
            .post(url)
            .json(&json!({"live":false}))
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::UNAUTHORIZED
    );
    let account: Value = client
        .post(url)
        .bearer_auth("fixture-token")
        .json(&json!({"live":false}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(account["signedIn"], false);
    let connect: Value = client
        .get("http://plugin/v1/ext/shared/connect/spotify")
        .bearer_auth("fixture-token")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(connect["state"], "signedOut");
    let soloist: Value = client
        .get("http://plugin/v1/ext/shared/spotify/playback/status")
        .bearer_auth("fixture-token")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(soloist["state"].is_string());
    let track = client
        .post("http://plugin/v1/call/track")
        .bearer_auth("fixture-token")
        .json(&json!({"track_id":"4aawyAB9vmqN3uQ7FjRGTy"}))
        .send()
        .await
        .unwrap();
    assert_eq!(track.status(), reqwest::StatusCode::BAD_REQUEST);
    assert_eq!(track.json::<Value>().await.unwrap()["code"], "notSignedIn");
    drop(child.stdin.take());
    assert!(
        tokio::time::timeout(Duration::from_secs(7), child.wait())
            .await
            .unwrap()
            .unwrap()
            .success()
    );
}
