//! Managing provider plugins, for the server's computer and its admins (`/api/local/…`).
use super::*;
use crate::plugins::install::Source;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallRequest {
    id: Option<ProviderId>,
    /// With `public_key`, for a provider this server doesn't know.
    source: Option<String>,
    public_key: Option<String>,
}

#[derive(Serialize)]
struct Installed {
    id: ProviderId,
    version: String,
}

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/local/providers/install", post(install))
        .route("/api/local/providers/{provider}/log", get(log))
        .route("/api/local/providers/{provider}/{action}", post(act))
}

async fn log(State(state): State<AppState>, Path(id): Path<ProviderId>) -> Json<Vec<String>> {
    Json(state.plugins.log(id))
}

/// Finishes even when the caller leaves: half an update is worse than one nobody waited for.
async fn finish<T: Send + 'static>(work: impl Future<Output = Result<T, ApiError>> + Send + 'static) -> Result<T, ApiError> {
    tokio::spawn(work).await.map_err(ApiError::internal)?
}

fn refused(error: String) -> ApiError {
    ApiError { status: StatusCode::CONFLICT, message: error, content_range: None }
}

async fn install(State(state): State<AppState>, Json(request): Json<InstallRequest>) -> Result<Json<Installed>, ApiError> {
    let source = match (request.source, request.public_key) {
        (Some(location), Some(public_key)) => Some(Source { location, public_key }),
        (None, None) => None,
        _ => return Err(ApiError::bad_request("A provider from elsewhere needs both its source and its publisher's key")),
    };
    finish(async move {
        let (id, version) = state.plugins.install(request.id, source).await.map_err(refused)?;
        Ok(Json(Installed { id, version }))
    }).await
}

async fn act(State(state): State<AppState>, Path((id, action)): Path<(ProviderId, String)>) -> Result<Json<Option<Installed>>, ApiError> {
    finish(async move {
        let plugins = &state.plugins;
        let version = match action.as_str() {
            "enable" | "disable" => { plugins.set_enabled(id, action == "enable").await?; None }
            "restart" => { plugins.restart(id).await?; None }
            "update" => Some(plugins.install(Some(id), None).await.map_err(refused)?.1),
            "rollback" => Some(plugins.roll_back(id).await.map_err(refused)?),
            "uninstall" => { plugins.uninstall(id).await.map_err(refused)?; None }
            _ => return Err(ApiError::not_found("There is nothing here".into())),
        };
        state.forget_searches(id).await;
        Ok(Json(version.map(|version| Installed { id, version })))
    }).await
}
