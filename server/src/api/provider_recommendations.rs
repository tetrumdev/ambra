use super::*;
use ambra_provider_api::recommendations::{MixArtwork, Recommendations};

pub(super) async fn list(
    State(state): State<AppState>,
    Path(provider): Path<ProviderId>,
) -> Result<Json<Recommendations>, ApiError> {
    plugin(&state, provider).await?.recommendations().await.map(Json).map_err(|error| upstream(&state, provider, error))
}

pub(super) async fn tracks(
    State(state): State<AppState>,
    Path((provider, id)): Path<(ProviderId, String)>,
) -> Result<Json<Vec<TrackMetadata>>, ApiError> {
    let client = plugin(&state, provider).await?;
    let current = client.recommendations().await.map_err(|error| upstream(&state, provider, error))?;
    if !current.mixes.iter().any(|mix| mix.id == id) {
        return Err(ApiError::not_found("This recommendation is no longer available.".into()));
    }
    client.recommendation_tracks(id, state.user_state.recent_track_ids(provider).await).await.map(Json)
        .map_err(|error| upstream(&state, provider, error))
}

pub(super) async fn artwork(
    State(state): State<AppState>,
    Path((provider, id)): Path<(ProviderId, String)>,
) -> Result<Json<MixArtwork>, ApiError> {
    let artwork = plugin(&state, provider).await?.recommendation_artwork(id, state.user_state.recent_track_ids(provider).await).await;
    supported(artwork).map_err(|error| upstream(&state, provider, error))?.map(Json)
        .ok_or_else(|| ApiError::not_found("This mix has no fallback artwork.".into()))
}

async fn plugin(state: &AppState, provider: ProviderId) -> Result<Client, ApiError> {
    Ok(state.plugins.client(provider).await?)
}

fn upstream(state: &AppState, provider: ProviderId, error: impl std::fmt::Display) -> ApiError {
    let name = provider_name(state, provider);
    eprintln!("Could not load {name} recommendations: {error}");
    ApiError::upstream(format!("Could not load {name} recommendations. Try again."))
}
