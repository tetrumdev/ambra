//! What a call can fail with. Codes are part of the protocol; messages are shown to people.
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorCode {
    /// The provider has no such feature, or predates it.
    Unsupported,
    NotSignedIn,
    NotFound,
    InvalidRequest,
    RangeNotSatisfiable,
    Conflict,
    /// The provider isn't running or can't answer now; asking later may work.
    Unavailable,
    /// The music service itself failed.
    Upstream,
    Cancelled,
    /// Also any code a newer peer sends that this build doesn't know.
    #[serde(other)]
    Internal,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Error {
    pub code: ErrorCode,
    pub message: String,
}

impl Error {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
    pub fn unsupported(what: &str) -> Self {
        Self::new(ErrorCode::Unsupported, format!("This provider doesn't support {what}"))
    }
    pub fn not_signed_in() -> Self {
        Self::new(ErrorCode::NotSignedIn, "This service isn't signed in on the server")
    }
    pub fn status(&self) -> StatusCode {
        match self.code {
            ErrorCode::Unsupported | ErrorCode::NotFound => StatusCode::NOT_FOUND,
            ErrorCode::NotSignedIn | ErrorCode::InvalidRequest => StatusCode::BAD_REQUEST,
            ErrorCode::RangeNotSatisfiable => StatusCode::RANGE_NOT_SATISFIABLE,
            ErrorCode::Conflict => StatusCode::CONFLICT,
            ErrorCode::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
            ErrorCode::Upstream | ErrorCode::Cancelled => StatusCode::BAD_GATEWAY,
            ErrorCode::Internal => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}
impl std::error::Error for Error {}

/// A provider's own errors come from its service unless it says otherwise.
impl From<Box<dyn std::error::Error + Send + Sync>> for Error {
    fn from(error: Box<dyn std::error::Error + Send + Sync>) -> Self {
        match error.downcast::<Self>() {
            Ok(error) => *error,
            Err(error) => Self::new(ErrorCode::Upstream, error.to_string()),
        }
    }
}
impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Self::from(Box::<dyn std::error::Error + Send + Sync>::from(error))
    }
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.status(), Json(self)).into_response()
    }
}
