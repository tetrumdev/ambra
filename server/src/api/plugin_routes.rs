//! What a provider offers beyond the common routes. The server has already checked who is calling
//! (`access.rs`): `/api/local/…` reaches a plugin only from the server's computer or its admins.
use super::*;
use crate::live_pcm;
use axum::http::header::{ACCEPT, VARY};

/// The largest request body passed on; no provider route takes more than settings.
const BODY_LIMIT: usize = 1024 * 1024;

/// `/api/{id}/…` and `/api/connect/{id}…` go to the provider's `shared` routes, and
/// `/api/local/{id}/…` to its `local` ones, with the rest of the path as it came.
pub(super) fn destination(path: &str) -> Option<(ProviderId, String)> {
    let path = path.strip_prefix("/api/")?;
    // The access check read the path as it is. The HTTP client would resolve these, and turn a
    // shared path into a local one.
    let lower = path.to_ascii_lowercase();
    if path.split('/').any(|part| part == "." || part == "..") || lower.contains("%2e") || path.contains('\\') || lower.contains("%5c") {
        return None;
    }
    let (kind, named) = match path.split_once('/')? {
        ("local", rest) => ("local", rest),
        ("connect", rest) => return Some((rest.split('/').next()?.parse().ok()?, format!("shared/connect/{rest}"))),
        _ => ("shared", path),
    };
    Some((named.split('/').next()?.parse().ok()?, format!("{kind}/{named}")))
}

pub(super) async fn forward(
    State(state): State<AppState>, caller: Option<Extension<crate::access::Caller>>, request: Request,
) -> Result<Response, ApiError> {
    let unknown = || ApiError::not_found("There is nothing here".into());
    let (provider, mut path) = destination(request.uri().path()).ok_or_else(unknown)?;
    if !state.plugins.knows(provider) {
        return Err(unknown());
    }
    if let Some(query) = request.uri().query() {
        path = format!("{path}?{query}");
    }
    let (parts, body) = request.into_parts();
    let body = axum::body::to_bytes(body, BODY_LIMIT).await.map_err(|_| ApiError::bad_request("The request is too large"))?;
    let client = caller.and_then(|Extension(caller)| caller.client_id);
    let answer = state.plugins.client(provider).await?.forward(parts.method, &path, &parts.headers, client.as_deref(), body).await?;
    let mut response = Response::new(Body::empty());
    *response.status_mut() = answer.status();
    for name in [CONTENT_TYPE, CONTENT_LENGTH, CACHE_CONTROL] {
        copy_header(answer.headers(), response.headers_mut(), name);
    }
    // Streamed: event routes never end.
    *response.body_mut() = Body::from_stream(answer.bytes_stream());
    Ok(response)
}

/// A stream the session reserved with a provider that renders live.
pub(super) async fn live(
    State(state): State<AppState>, Extension(caller): Extension<crate::access::Caller>, Path(stream_id): Path<String>, headers: HeaderMap,
) -> Result<Response, ApiError> {
    if headers.contains_key(RANGE) {
        return Ok((StatusCode::RANGE_NOT_SATISFIABLE, "Live PCM is not byte-seekable; seek through the shared session").into_response());
    }
    let compressed = headers.get(ACCEPT).and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.split(',').any(|mime| mime.trim() == live_pcm::FLAC_MIME));
    let live = state.plugins.live_stream(&stream_id).ok_or_else(|| ApiError::not_found("This live stream has ended".into()))?;
    let stream = live.open(&stream_id, caller.client_id.as_deref(), compressed).await?;
    Response::builder()
        .header(CONTENT_TYPE, if compressed { live_pcm::FLAC_MIME } else { live_pcm::MIME })
        .header(VARY, "Accept")
        .header(CACHE_CONTROL, "no-store")
        .header("x-content-type-options", "nosniff")
        .body(Body::from_stream(stream.bytes_stream()))
        .map_err(ApiError::internal)
}

#[cfg(test)]
mod tests {
    use super::destination;

    #[test]
    fn provider_routes_keep_their_paths_and_their_side_of_the_access_check() {
        let to = |path: &str| destination(path).map(|(provider, path)| (provider.to_string(), path));
        let some = |provider: &str, path: &str| Some((provider.to_owned(), path.to_owned()));
        assert_eq!(to("/api/spotify/playback/status"), some("spotify", "shared/spotify/playback/status"));
        assert_eq!(to("/api/connect/spotify/events"), some("spotify", "shared/connect/spotify/events"));
        assert_eq!(to("/api/connect/spotify"), some("spotify", "shared/connect/spotify"));
        assert_eq!(to("/api/local/spotify/playback"), some("spotify", "local/spotify/playback"));
        assert_eq!(to("/api/local"), None);
        for escape in ["/api/spotify/../../local/spotify/playback", "/api/spotify/%2E%2e/x", "/api/spotify/.%2e/x", "/api/spotify/..\\local", "/api/./local/x"] {
            assert_eq!(to(escape), None, "{escape}");
        }
        assert_eq!(to("/elsewhere/spotify"), None);
    }
}
