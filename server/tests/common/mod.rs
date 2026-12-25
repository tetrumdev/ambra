//! A real server, and a real plugin process to go with it (`examples/demo-plugin.rs`).
#![allow(dead_code)] // Each test file uses its own part.
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use std::{path::{Path, PathBuf}, process::Stdio, time::Duration};
use tokio::process::{Child, Command};

pub struct Server {
    pub process: Child,
    pub url: String,
    pub http: Client,
}

pub fn exe(name: &str) -> String {
    format!("{name}{}", std::env::consts::EXE_SUFFIX)
}

pub fn demo() -> PathBuf {
    Path::new(env!("CARGO_BIN_EXE_ambra")).parent().unwrap().join("examples").join(exe("demo-plugin"))
}

/// A folder as an unpacked plugin release has it.
pub fn unpacked(directory: &Path, api_major: u32) -> PathBuf {
    let plugin = directory.join("unpacked");
    std::fs::create_dir_all(&plugin).unwrap();
    std::fs::copy(demo(), plugin.join(exe("demo-plugin"))).unwrap();
    std::fs::write(plugin.join("plugin.json"), json!({
        "id": "demo", "name": "Demo", "version": "1.0.0", "api": { "major": api_major, "minor": 0 }, "executable": "demo-plugin",
        "capabilities": ["search", "playback", "connect"], "linkHosts": ["demo.example"],
    }).to_string()).unwrap();
    plugin
}

pub async fn start(directory: &Path, plugin: Option<&Path>, environment: &[(&str, &str)]) -> Server {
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
    pub async fn get(&self, path: &str) -> (StatusCode, Value) {
        let response = self.http.get(format!("{}{path}", self.url)).send().await.unwrap();
        (response.status(), response.json().await.unwrap_or_default())
    }
    pub async fn post(&self, path: &str, body: Value) -> (StatusCode, Value) {
        let response = self.http.post(format!("{}{path}", self.url)).json(&body).send().await.unwrap();
        (response.status(), response.json().await.unwrap_or_default())
    }
    pub async fn provider(&self, id: &str) -> Value {
        self.get("/api/providers").await.1["providers"].as_array().unwrap().iter().find(|provider| provider["id"] == id).cloned().unwrap_or_default()
    }
    pub async fn sign_in(&self) {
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

/// How many processes run from `executable`.
#[cfg(unix)]
pub fn running(executable: &Path) -> usize {
    let found = std::process::Command::new("pgrep").arg("-f").arg(executable).output().unwrap();
    String::from_utf8_lossy(&found.stdout).lines().count()
}
