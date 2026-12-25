//! The server's side: call a running plugin. The methods come from `methods.rs`.
use crate::{
    Error, ErrorCode, Result,
    methods::Quality,
    plugin::CLIENT_HEADER,
    transport,
};
use axum::http::{HeaderMap, HeaderName, header};
use serde::{Serialize, de::DeserializeOwned};
use std::time::Duration;

pub use crate::transport::address;

/// The longest a control call may take. Signing in on the server's computer waits for a person.
const CALL_LIMIT: Duration = Duration::from_secs(6 * 60);

#[derive(Clone)]
pub struct Client {
    http: reqwest::Client,
    token: std::sync::Arc<str>,
}

impl Client {
    pub fn new(socket: &str, token: &str) -> Result<Self> {
        let http = transport::client(socket).map_err(|error| Error::new(ErrorCode::Internal, error.to_string()))?;
        Ok(Self { http, token: token.into() })
    }

    pub(crate) async fn call<T: DeserializeOwned>(&self, method: &str, arguments: &impl Serialize) -> Result<T> {
        let request = self.http.post(format!("http://plugin/v1/call/{method}")).timeout(CALL_LIMIT);
        answer(request.bearer_auth(&self.token).json(arguments).send().await).await
    }

    /// Audio whose source is `Location::Stream`. Dropping the response stops the plugin's work.
    pub async fn audio(&self, track_id: &str, quality: Option<Quality>, range: Option<&str>) -> Result<reqwest::Response> {
        let mut request = self.http.get(format!("http://plugin/v1/audio/{}", urlencoding::encode(track_id)));
        if let Some(quality) = quality {
            request = request.query(&[("quality", quality)]);
        }
        if let Some(range) = range {
            request = request.header(header::RANGE, range);
        }
        checked(request.bearer_auth(&self.token).send().await).await
    }

    pub async fn live(&self, stream_id: &str, client: Option<&str>, compressed: bool) -> Result<reqwest::Response> {
        let mut request = self.http.get(format!("http://plugin/v1/live/{}", urlencoding::encode(stream_id))).query(&[("compressed", compressed)]);
        if let Some(client) = client {
            request = request.header(CLIENT_HEADER, client);
        }
        checked(request.bearer_auth(&self.token).send().await).await
    }

    /// Passes a request on to the provider's own routes. `path` starts with `shared/` or `local/`
    /// and may carry a query. The answer comes back as it is, errors included.
    pub async fn forward(
        &self, method: axum::http::Method, path: &str, headers: &HeaderMap, client: Option<&str>, body: axum::body::Bytes,
    ) -> Result<reqwest::Response> {
        const PASSED: [HeaderName; 3] = [header::ACCEPT, header::CONTENT_TYPE, header::RANGE];
        let mut request = self.http.request(method, format!("http://plugin/v1/ext/{path}")).body(body);
        for name in PASSED {
            if let Some(value) = headers.get(&name) {
                request = request.header(name, value);
            }
        }
        if let Some(client) = client {
            request = request.header(CLIENT_HEADER, client);
        }
        request.bearer_auth(&self.token).send().await.map_err(unavailable)
    }
}

fn unavailable(error: reqwest::Error) -> Error {
    if error.is_timeout() {
        return Error::new(ErrorCode::Unavailable, "The music service took too long to answer");
    }
    Error::new(ErrorCode::Unavailable, "The music service's plugin stopped or isn't answering")
}

async fn checked(sent: reqwest::Result<reqwest::Response>) -> Result<reqwest::Response> {
    let response = sent.map_err(unavailable)?;
    if response.status().is_success() {
        return Ok(response);
    }
    let status = response.status();
    Err(match response.json::<Error>().await {
        Ok(error) => error,
        Err(_) => Error::new(ErrorCode::Internal, format!("The music service's plugin answered {status}")),
    })
}

pub(crate) async fn answer<T: DeserializeOwned>(sent: reqwest::Result<reqwest::Response>) -> Result<T> {
    let body = checked(sent).await?.bytes().await.map_err(unavailable)?;
    serde_json::from_slice(&body).map_err(|error| Error::new(ErrorCode::Internal, format!("The music service's plugin sent an unreadable answer: {error}")))
}
