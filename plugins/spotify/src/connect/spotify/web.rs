use std::{fmt, time::Duration};

use reqwest::{Method, StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{Command, RepeatMode, SpotifyProvider};

#[derive(Clone, Debug, Deserialize)]
pub(super) struct Device {
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub is_active: bool,
    #[serde(default)]
    pub is_restricted: bool,
    pub supports_volume: Option<bool>,
    pub volume_percent: Option<u8>,
}

#[derive(Default, Deserialize)]
pub(super) struct Playback {
    pub device: Option<Device>,
    #[serde(default)]
    pub is_playing: bool,
    pub progress_ms: Option<u32>,
    pub timestamp: Option<i64>,
    pub item: Option<Item>,
    pub shuffle_state: Option<bool>,
    pub repeat_state: Option<RepeatMode>,
    pub actions: Option<Actions>,
}

#[derive(Clone, Deserialize)]
pub(super) struct Item {
    pub name: String,
    #[serde(default)]
    pub uri: String,
    pub duration_ms: u32,
    #[serde(default)]
    pub artists: Vec<Artist>,
    pub album: Option<Album>,
    pub show: Option<Album>,
    #[serde(default)]
    pub images: Vec<Image>,
}

#[derive(Clone, Deserialize)]
pub(super) struct Artist {
    pub name: String,
}

#[derive(Clone, Deserialize)]
pub(super) struct Album {
    pub name: String,
    #[serde(default)]
    pub images: Vec<Image>,
}

#[derive(Clone, Deserialize)]
pub(super) struct Image {
    pub url: String,
}

#[derive(Deserialize)]
pub(super) struct Queue {
    pub currently_playing: Option<Item>,
    pub queue: Vec<Item>,
}

#[derive(Deserialize)]
pub(super) struct Actions {
    #[serde(default)]
    pub disallows: std::collections::HashMap<String, bool>,
}

#[derive(Debug)]
pub(super) enum Error {
    Authorization,
    Request,
    Status(StatusCode, Option<Duration>),
    Response,
}

impl Error {
    pub fn backoff(&self) -> Duration {
        match self {
            Self::Status(StatusCode::TOO_MANY_REQUESTS, delay) => delay
                .unwrap_or(Duration::from_secs(30))
                .max(Duration::from_secs(1)),
            Self::Authorization
            | Self::Status(StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED, _) => {
                Duration::from_secs(120)
            }
            _ => Duration::from_secs(10),
        }
    }

    /// An explicit rejection lets Connect try the same command without risking
    /// two skips or queue additions after an ambiguous network failure.
    pub fn rejected(&self) -> bool {
        matches!(
            self,
            Self::Authorization
                | Self::Status(
                    StatusCode::FORBIDDEN
                        | StatusCode::UNAUTHORIZED
                        | StatusCode::NOT_FOUND
                        | StatusCode::TOO_MANY_REQUESTS,
                    _
                )
        )
    }

    pub fn needs_authorization(&self) -> bool {
        matches!(
            self,
            Self::Authorization | Self::Status(StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED, _)
        )
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Authorization => f.write_str("Spotify Web API authorization is unavailable"),
            Self::Request => f.write_str("Could not reach the Spotify Web API"),
            Self::Status(status, _) => {
                write!(f, "Spotify Web API returned HTTP {}", status.as_u16())
            }
            Self::Response => f.write_str("Spotify Web API returned an unreadable response"),
        }
    }
}

impl std::error::Error for Error {}

pub(super) struct Request {
    method: Method,
    path: &'static str,
    query: Vec<(&'static str, String)>,
    body: Option<Value>,
}

impl Request {
    fn new(method: Method, path: &'static str) -> Self {
        Self {
            method,
            path,
            query: Vec::new(),
            body: None,
        }
    }

    async fn send(self, provider: &SpotifyProvider) -> Result<reqwest::Response, Error> {
        let request = provider
            .spotify_web_request(self.method, self.path)
            .query(&self.query);
        let request = match self.body {
            Some(body) => request.json(&body),
            None => request,
        };
        let token = provider
            .connect_web_token(None)
            .await
            .map_err(|_| Error::Authorization)?;
        let retry = request.try_clone();
        let mut response = request
            .bearer_auth(&token)
            .send()
            .await
            .map_err(|_| Error::Request)?;
        if response.status() == StatusCode::UNAUTHORIZED
            && let Some(retry) = retry
            && let Ok(refreshed) = provider.connect_web_token(Some(&token)).await
        {
            response = retry
                .bearer_auth(refreshed)
                .send()
                .await
                .map_err(|_| Error::Request)?;
        }
        if response.status().is_success() {
            return Ok(response);
        }
        let retry = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok())
            .map(|seconds| Duration::from_secs(seconds.min(3600)));
        Err(Error::Status(response.status(), retry))
    }

    pub async fn devices(provider: &SpotifyProvider) -> Result<Vec<Device>, Error> {
        #[derive(Deserialize)]
        struct Response {
            devices: Vec<Device>,
        }
        let response = Self::new(Method::GET, "/me/player/devices")
            .send(provider)
            .await?;
        let response: Response = response.json().await.map_err(|_| Error::Response)?;
        Ok(response.devices)
    }

    pub async fn playback(provider: &SpotifyProvider) -> Result<Option<Playback>, Error> {
        let mut request = Self::new(Method::GET, "/me/player");
        request
            .query
            .push(("additional_types", "track,episode".into()));
        let response = request.send(provider).await?;
        if response.status() == StatusCode::NO_CONTENT {
            return Ok(None);
        }
        Ok(Some(response.json().await.map_err(|_| Error::Response)?))
    }

    pub async fn queue(provider: &SpotifyProvider) -> Result<Queue, Error> {
        Self::new(Method::GET, "/me/player/queue")
            .send(provider)
            .await?
            .json()
            .await
            .map_err(|_| Error::Response)
    }

    pub async fn start(
        provider: &SpotifyProvider,
        id: &str,
        uris: &[String],
        position_ms: u32,
    ) -> Result<(), Error> {
        let mut request = Self::new(Method::PUT, "/me/player/play");
        request.query.push(("device_id", id.into()));
        request.body = Some(json!({ "uris": uris, "position_ms": position_ms }));
        request.send(provider).await.map(drop)
    }

    pub async fn transfer(
        provider: &SpotifyProvider,
        id: &str,
        playing: bool,
    ) -> Result<(), Error> {
        let mut request = Self::new(Method::PUT, "/me/player");
        request.body = Some(json!({ "device_ids": [id], "play": playing }));
        request.send(provider).await.map(drop)
    }

    pub async fn command(
        provider: &SpotifyProvider,
        id: &str,
        command: &Command,
    ) -> Result<(), Error> {
        let (method, path, value) = match command {
            Command::Play | Command::Start { .. } => (Method::PUT, "/me/player/play", None),
            Command::Pause => (Method::PUT, "/me/player/pause", None),
            Command::Previous => (Method::POST, "/me/player/previous", None),
            Command::Next => (Method::POST, "/me/player/next", None),
            Command::Seek { position_ms } => (
                Method::PUT,
                "/me/player/seek",
                Some(("position_ms", position_ms.to_string())),
            ),
            Command::Volume { percent } => (
                Method::PUT,
                "/me/player/volume",
                Some(("volume_percent", percent.to_string())),
            ),
            Command::Shuffle { enabled } => (
                Method::PUT,
                "/me/player/shuffle",
                Some(("state", enabled.to_string())),
            ),
            Command::Repeat { mode } => (
                Method::PUT,
                "/me/player/repeat",
                Some(("state", mode.as_str().into())),
            ),
            Command::Queue { uri } => {
                (Method::POST, "/me/player/queue", Some(("uri", uri.clone())))
            }
            Command::Transfer { .. } | Command::Disconnect => unreachable!(),
        };
        let mut request = Self::new(method, path);
        request.query.push(("device_id", id.into()));
        request.query.extend(value);
        if let Command::Start { uri, position_ms } = command {
            request.body =
                Some(json!({ "uris": [uri], "position_ms": position_ms.unwrap_or_default() }));
        }
        request.send(provider).await.map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        Router, body::to_bytes, extract::Request as Incoming, http::header::AUTHORIZATION,
        response::IntoResponse,
    };
    use std::sync::Arc;
    use tokio::sync::Mutex;

    #[tokio::test]
    async fn account_devices_and_transport_work_without_a_lan_or_cluster_entry() {
        let received = Arc::new(Mutex::new(Vec::new()));
        let capture = received.clone();
        let app =
            Router::new().fallback(move |request: Incoming| {
                let capture = capture.clone();
                async move {
                    let (parts, body) = request.into_parts();
                    assert_eq!(parts.headers[AUTHORIZATION], "Bearer test-web-bearer");
                    let body = to_bytes(body, 4096).await.unwrap();
                    let path = parts.uri.path();
                    if parts.method == Method::GET {
                        return match path {
                        "/me/player/devices" => axum::Json(json!({"devices": [
                            {"id":"remote-phone","name":"Cellular phone","supports_volume":true},
                            {"id":"remote-speaker","name":"Remote speaker","is_restricted":true}
                        ]})).into_response(),
                        "/me/player" => axum::Json(json!({
                            "device":{"id":"remote-phone","name":"Cellular phone","is_active":true,
                                "supports_volume":true,"volume_percent":37},
                            "is_playing":true,"progress_ms":4567,
                            "item":{"name":"Cloud track","duration_ms":210000,"uri":"spotify:track:4uLU6hMCjMI75M1A2tKUQC"},
                            "shuffle_state":true,"repeat_state":"track",
                            "actions":{"disallows":{"skipping_prev":true}}
                        })).into_response(),
                        "/me/player/queue" => axum::Json(json!({
                            "currently_playing":{"name":"Cloud track","duration_ms":210000,"uri":"spotify:track:4uLU6hMCjMI75M1A2tKUQC"},
                            "queue":[{"name":"Next song","duration_ms":180000,"uri":"spotify:track:6rqhFgbbKwnb9MLmUQDhG6"}]
                        })).into_response(),
                        _ => StatusCode::NOT_FOUND.into_response(),
                    };
                    }
                    capture.lock().await.push((parts.method, parts.uri, body));
                    StatusCode::NO_CONTENT.into_response()
                }
            });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let serving = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let provider = SpotifyProvider::test_connect_provider(format!("http://{address}")).await;
        let devices = Request::devices(&provider).await.unwrap();
        let playback = Request::playback(&provider).await.unwrap().unwrap();
        let queue = Request::queue(&provider).await.unwrap();
        let connect = super::super::Connect::default();
        connect.cluster("ambra", &super::super::tests::cluster("", 20, true));
        {
            let mut state = connect.state.lock().unwrap();
            state.web_devices = devices;
            state.web_devices_at = Some(std::time::Instant::now());
            state.web_playback = Some(playback);
            state.tracks.web(queue);
            state.web_at = state.web_devices_at;
            state.web_revision = state.cluster_revision;
            state.update_devices("ambra");
        }
        let status = connect.status();
        assert_eq!(status.active_device_id.as_deref(), Some("remote-phone"));
        assert_eq!(status.playback.unwrap().title, "Cloud track");
        assert_eq!(status.controls.volume_percent, Some(37));
        assert_eq!(status.controls.repeat, Some(RepeatMode::Track));
        assert_eq!(status.controls.disallowed, ["skipping_prev"]);
        assert!(
            status
                .devices
                .iter()
                .any(|device| device.id == "remote-phone" && device.can_transfer)
        );
        assert!(
            status
                .devices
                .iter()
                .any(|device| device.id == "remote-speaker"
                    && device.restricted
                    && !device.can_transfer)
        );
        assert!(connect.route("remote-phone").unwrap().cluster.is_none());
        let session = connect.session();
        assert_eq!(
            session.queue["current"]["globalTrackId"],
            "spotify:4uLU6hMCjMI75M1A2tKUQC"
        );
        assert_eq!(
            session.queue["upcoming"][0]["globalTrackId"],
            "spotify:6rqhFgbbKwnb9MLmUQDhG6"
        );

        let id = "remote-phone";
        let uri = "spotify:episode:4uLU6hMCjMI75M1A2tKUQC";
        Request::transfer(&provider, id, false).await.unwrap();
        for command in [
            Command::Play,
            Command::Pause,
            Command::Next,
            Command::Previous,
            Command::Seek { position_ms: 9876 },
            Command::Volume { percent: 42 },
            Command::Shuffle { enabled: true },
            Command::Repeat {
                mode: RepeatMode::Context,
            },
            Command::Queue {
                uri: uri.to_owned(),
            },
            Command::Start {
                uri: uri.to_owned(),
                position_ms: Some(5),
            },
        ] {
            Request::command(&provider, id, &command).await.unwrap();
        }

        let requests = received.lock().await;
        let paths: Vec<_> = requests
            .iter()
            .map(|(method, uri, _)| format!("{method} {uri}"))
            .collect();
        assert_eq!(
            paths[..9],
            [
                "PUT /me/player",
                "PUT /me/player/play?device_id=remote-phone",
                "PUT /me/player/pause?device_id=remote-phone",
                "POST /me/player/next?device_id=remote-phone",
                "POST /me/player/previous?device_id=remote-phone",
                "PUT /me/player/seek?device_id=remote-phone&position_ms=9876",
                "PUT /me/player/volume?device_id=remote-phone&volume_percent=42",
                "PUT /me/player/shuffle?device_id=remote-phone&state=true",
                "PUT /me/player/repeat?device_id=remote-phone&state=context",
            ]
        );
        assert_eq!(
            paths[9],
            "POST /me/player/queue?device_id=remote-phone&uri=spotify%3Aepisode%3A4uLU6hMCjMI75M1A2tKUQC"
        );
        assert_eq!(paths[10], "PUT /me/player/play?device_id=remote-phone");
        assert_eq!(
            serde_json::from_slice::<Value>(&requests[0].2).unwrap(),
            json!({"device_ids":[id], "play":false})
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&requests[10].2).unwrap(),
            json!({"uris":[uri], "position_ms":5})
        );
        serving.abort();
    }

    #[test]
    fn only_explicit_rejections_are_eligible_for_connect_fallback() {
        assert!(Error::Status(StatusCode::FORBIDDEN, None).rejected());
        assert!(Error::Status(StatusCode::NOT_FOUND, None).rejected());
        assert!(!Error::Status(StatusCode::BAD_GATEWAY, None).rejected());
        assert!(!Error::Request.rejected());
        assert_eq!(
            Error::Status(StatusCode::TOO_MANY_REQUESTS, Some(Duration::from_secs(41))).backoff(),
            Duration::from_secs(41),
        );
    }
}
