//! Installing and updating a provider from signed releases, on a real server.
mod common;
use base64::Engine;
use common::*;
use reqwest::StatusCode;
use ring::signature::KeyPair;
use serde_json::{Value, json};
use sha2::Digest;
use std::{path::{Path, PathBuf}, time::Duration};

struct Publisher(ring::signature::Ed25519KeyPair);

fn base64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

impl Publisher {
    fn new() -> Self {
        let key = ring::signature::Ed25519KeyPair::generate_pkcs8(&ring::rand::SystemRandom::new()).unwrap();
        Self(ring::signature::Ed25519KeyPair::from_pkcs8(key.as_ref()).unwrap())
    }
    fn key(&self) -> String {
        base64(self.0.public_key().as_ref())
    }

    /// Writes a release folder. `extra` files go into the archive; `change` edits release.json before it's signed.
    fn release(&self, folder: &Path, version: &str, extra: &[&str], change: impl FnOnce(&mut Value)) {
        std::fs::create_dir_all(folder).unwrap();
        let mut archive = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
        let mut add = |name: &str, bytes: &[u8]| {
            let mut header = tar::Header::new_gnu();
            header.set_size(bytes.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            archive.append_data(&mut header, name, bytes).unwrap();
        };
        add("plugin.json", json!({
            "id": "demo", "name": "Demo", "version": version, "api": { "major": 1, "minor": 0 }, "executable": "demo-plugin",
            "display": { "icon": "icon.svg" }, "artwork": { "hosts": ["covers.example"] },
        }).to_string().as_bytes());
        add("icon.svg", b"<svg/>");
        add(&exe("demo-plugin"), &if extra.contains(&"not-a-plugin") { b"#!/bin/sh\nexit 1\n".to_vec() } else { std::fs::read(demo()).unwrap() });
        for name in extra {
            add(name, b"");
        }
        let archive = archive.into_inner().unwrap().finish().unwrap();
        let mut release = json!({ "id": "demo", "version": version, "api": { "major": 1, "minor": 0 }, "targets": { target(): {
            "file": "demo.tar.gz", "size": archive.len(), "sha256": format!("{:x}", sha2::Sha256::digest(&archive)),
        } } });
        change(&mut release);
        std::fs::write(folder.join("demo.tar.gz"), archive).unwrap();
        std::fs::write(folder.join("release.json"), release.to_string()).unwrap();
        std::fs::write(folder.join("release.json.sig"), base64(self.0.sign(release.to_string().as_bytes()).as_ref())).unwrap();
    }
}

fn target() -> String {
    // The server's own build script names its target the same way.
    let version = std::process::Command::new("rustc").arg("-vV").output().unwrap().stdout;
    String::from_utf8(version).unwrap().lines().find_map(|line| line.strip_prefix("host: ")).unwrap().to_owned()
}

/// Serves `folder` like a release page, and returns the address of its release.json.
async fn serve(folder: PathBuf) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/release.json", listener.local_addr().unwrap());
    let app = axum::Router::new().fallback(move |uri: axum::http::Uri| {
        let file = folder.join(uri.path().trim_start_matches('/'));
        async move { std::fs::read(file).map_err(|_| axum::http::StatusCode::NOT_FOUND) }
    });
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

async fn server(directory: &Path) -> Server {
    start(directory, None, &[("AMBRA_PLUGIN_AUTO_INSTALL", "0")]).await
}

fn installed(directory: &Path) -> PathBuf {
    directory.join("data/plugins/demo")
}

#[tokio::test(flavor = "multi_thread")]
async fn a_signed_release_installs_updates_rolls_back_and_leaves_the_library() {
    let directory = tempfile::tempdir().unwrap();
    let (publisher, folder) = (Publisher::new(), directory.path().join("release"));
    publisher.release(&folder, "1.0.0", &[], |_| {});
    let source = serve(folder.clone()).await;
    let server = server(directory.path()).await;
    let request = json!({ "source": source, "publicKey": publisher.key() });
    let (status, answer) = server.post("/api/local/providers/install", request).await;
    assert_eq!((status, &answer), (StatusCode::OK, &json!({ "id": "demo", "version": "1.0.0" })));
    server.sign_in().await;
    server.post("/api/library/tracks", json!({ "provider": "demo", "providerTrackId": "stream-1000" })).await;

    // The login survives an update, and the version before stays to go back to.
    publisher.release(&folder, "1.1.0", &[], |_| {});
    let act = |action: &'static str| server.post(Box::leak(format!("/api/local/providers/demo/{action}").into_boxed_str()), json!({}));
    assert_eq!(act("update").await.1["version"], "1.1.0");
    let provider = server.provider("demo").await;
    assert_eq!((&provider["version"], &provider["previousVersion"], &provider["account"]["signedIn"]), (&json!("1.1.0"), &json!("1.0.0"), &json!(true)));
    assert_eq!(act("rollback").await.1["version"], "1.0.0");
    assert_eq!(server.provider("demo").await["version"], "1.0.0");

    assert_eq!(act("disable").await.0, StatusCode::OK);
    assert_eq!(server.provider("demo").await["state"], "disabled");
    assert_eq!(server.get("/api/providers/demo/tracks/stream-1000/stream").await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(act("enable").await.0, StatusCode::OK);
    assert_eq!(server.get("/api/library").await.1["tracks"][0]["id"], "demo:stream-1000");

    // Several restarts at once end with one process, whoever wins.
    futures_util::future::join_all((0..6).map(|_| act("restart"))).await;
    #[cfg(unix)]
    assert_eq!(running(&installed(directory.path()).join("versions/1.0.0/demo-plugin")), 1);

    assert_eq!(act("uninstall").await.0, StatusCode::OK);
    let provider = server.provider("demo").await;
    assert_eq!((&provider["state"], &provider["name"]), (&json!("notInstalled"), &json!("Demo")), "its name stays for saved songs");
    assert_eq!(server.get("/api/library").await.1["unavailableTrackIds"], json!(["demo:stream-1000"]));
    assert!(!directory.path().join("config/plugins/demo").exists() && !installed(directory.path()).join("versions").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_release_that_is_not_what_its_publisher_signed_changes_nothing() {
    let directory = tempfile::tempdir().unwrap();
    let publisher = Publisher::new();
    let server = server(directory.path()).await;
    let other_key = Publisher::new().key();
    let cases: Vec<(&str, Box<dyn FnOnce(&Path) -> String>)> = vec![
        ("isn't signed", Box::new(|folder| { publisher.release(folder, "1.0.0", &[], |_| {}); other_key })),
        ("isn't signed", Box::new(|folder| {
            publisher.release(folder, "1.0.0", &[], |_| {});
            let edited = std::fs::read_to_string(folder.join("release.json")).unwrap().replace("1.0.0", "9.0.0");
            std::fs::write(folder.join("release.json"), edited).unwrap();
            publisher.key()
        })),
        ("damaged or changed", Box::new(|folder| {
            publisher.release(folder, "1.0.0", &[], |_| {});
            let mut archive = std::fs::read(folder.join("demo.tar.gz")).unwrap();
            let middle = archive.len() / 2;
            archive[middle] ^= 1;
            std::fs::write(folder.join("demo.tar.gz"), archive).unwrap();
            publisher.key()
        })),
        ("larger than", Box::new(|folder| { publisher.release(folder, "1.0.0", &[], |release| release["targets"][target()]["size"] = json!(10)); publisher.key() })),
        ("Update the server", Box::new(|folder| { publisher.release(folder, "1.0.0", &[], |release| release["api"]["major"] = json!(2)); publisher.key() })),
        ("no release for this computer", Box::new(|folder| { publisher.release(folder, "1.0.0", &[], |release| release["targets"] = json!({})); publisher.key() })),
        ("The archive holds demo 1.0.0", Box::new(|folder| { publisher.release(folder, "1.0.0", &[], |release| release["version"] = json!("1.0.1")); publisher.key() })),
        ("shouldn't", Box::new(|folder| { publisher.release(folder, "1.0.0", &["folder/file"], |_| {}); publisher.key() })),
        ("doesn't start here", Box::new(|folder| { publisher.release(folder, "1.0.0", &["not-a-plugin"], |_| {}); publisher.key() })),
    ];
    for (index, (expected, prepare)) in cases.into_iter().enumerate() {
        let folder = directory.path().join(format!("release-{index}"));
        let key = prepare(&folder);
        let (status, answer) = server.post("/api/local/providers/install", json!({ "source": folder, "publicKey": key })).await;
        assert_eq!(status, StatusCode::CONFLICT, "{expected}: {answer}");
        assert!(answer["error"].as_str().unwrap().contains(expected), "{expected}: {answer}");
    }
    assert_eq!(server.provider("demo").await, Value::Null);
    let left = std::fs::read_dir(installed(directory.path())).map(|entries| entries.count()).unwrap_or(0);
    assert_eq!(left, 0, "nothing is left behind");
    // A stranger's key can't take over a provider the server knows.
    publisher.release(&directory.path().join("qobuz"), "1.0.0", &[], |release| release["id"] = json!("qobuz"));
    let (status, answer) = server.post("/api/local/providers/install", json!({ "source": directory.path().join("qobuz"), "publicKey": publisher.key() })).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(answer["error"].as_str().unwrap().contains("own publisher"), "{answer}");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_update_that_breaks_in_use_is_taken_back() {
    let directory = tempfile::tempdir().unwrap();
    let (publisher, folder) = (Publisher::new(), directory.path().join("release"));
    publisher.release(&folder, "1.0.0", &[], |_| {});
    let server = server(directory.path()).await;
    server.post("/api/local/providers/install", json!({ "source": folder, "publicKey": publisher.key() })).await;
    server.sign_in().await;
    publisher.release(&folder, "2.0.0", &["broken-in-use"], |_| {});
    let (status, answer) = server.post("/api/local/providers/demo/update", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    for _ in 0..200 {
        let provider = server.provider("demo").await;
        if provider["version"] == "1.0.0" && provider["state"] == "running" && provider["account"]["signedIn"] == true {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("still at {}", server.provider("demo").await);
}

#[tokio::test(flavor = "multi_thread")]
async fn what_the_listener_does_during_an_update_counts() {
    let directory = tempfile::tempdir().unwrap();
    let (publisher, folder) = (Publisher::new(), directory.path().join("release"));
    publisher.release(&folder, "1.0.0", &["slow-to-stop"], |_| {});
    let server = server(directory.path()).await;
    // Left by an install that was cut off.
    std::fs::create_dir_all(installed(directory.path()).join("staging-old")).unwrap();
    server.post("/api/local/providers/install", json!({ "source": folder, "publicKey": publisher.key() })).await;
    assert!(!installed(directory.path()).join("staging-old").exists());
    server.sign_in().await;

    // The pointer has moved and the old version is still putting things away: turn it off now.
    publisher.release(&folder, "1.1.0", &[], |_| {});
    let current = || std::fs::read(installed(directory.path()).join("state.json")).ok()
        .and_then(|state| serde_json::from_slice::<Value>(&state).ok()).unwrap_or_default()["current"].clone();
    let (update, disabled) = tokio::join!(server.post("/api/local/providers/demo/update", json!({})), async {
        while current() != "1.1.0" {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        server.post("/api/local/providers/demo/disable", json!({})).await
    });
    assert_eq!((update.0, disabled.0), (StatusCode::OK, StatusCode::OK), "{update:?} {disabled:?}");
    let provider = server.provider("demo").await;
    assert_eq!((&provider["version"], &provider["state"]), (&json!("1.1.0"), &json!("disabled")));
    server.post("/api/local/providers/demo/enable", json!({})).await;
    assert_eq!(server.provider("demo").await["account"]["signedIn"], true, "and its login is kept");

    // Somebody else's plugin of the same name doesn't get this one's login.
    let stranger = Publisher::new();
    stranger.release(&directory.path().join("stranger"), "9.0.0", &[], |_| {});
    let (status, answer) = server.post("/api/local/providers/install", json!({ "source": directory.path().join("stranger"), "publicKey": stranger.key() })).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(answer["error"].as_str().unwrap().contains("another publisher"), "{answer}");
}
