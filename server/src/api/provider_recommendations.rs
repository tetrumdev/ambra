use super::*;
use ambra_provider_api::recommendations::{MixArtwork, Recommendations};

pub(super) async fn list(
    State(state): State<AppState>,
    Path(provider): Path<ProviderId>,
) -> Result<Json<Recommendations>, ApiError> {
    let result = match provider {
        SPOTIFY => spotify_provider(&state).await?.recommendations().await,
        TIDAL => tidal_provider(&state)?.recommendations().await,
        _ => plugin(&state, provider).await?.recommendations().await.map_err(Into::into),
    };
    result.map(Json).map_err(|error| upstream(&state, provider, error))
}

pub(super) async fn tracks(
    State(state): State<AppState>,
    Path((provider, id)): Path<(ProviderId, String)>,
) -> Result<Json<Vec<TrackMetadata>>, ApiError> {
    let result = match provider {
        SPOTIFY => {
            let spotify = spotify_provider(&state).await?;
            require_mix(spotify.recommendations().await, provider, &id, &state)?;
            spotify.recommendation_tracks(&id).await
        }
        TIDAL => {
            let tidal = tidal_provider(&state)?;
            require_mix(tidal.recommendations().await, provider, &id, &state)?;
            tidal.recommendation_tracks(&id).await
        }
        _ => {
            let client = plugin(&state, provider).await?;
            require_mix(client.recommendations().await.map_err(Into::into), provider, &id, &state)?;
            client.recommendation_tracks(id, state.user_state.recent_track_ids(provider).await).await.map_err(Into::into)
        }
    };
    result.map(Json).map_err(|error| upstream(&state, provider, error))
}

pub(super) async fn artwork(
    State(state): State<AppState>,
    Path((provider, id)): Path<(ProviderId, String)>,
) -> Result<Json<MixArtwork>, ApiError> {
    let result = match provider {
        SPOTIFY if id == SpotifyProvider::DAYLIST => {
            spotify_provider(&state).await?.daylist_artwork().await
        }
        TIDAL | SPOTIFY => {
            return Err(ApiError::not_found("This mix has no fallback artwork.".into()));
        }
        _ => {
            let artwork = plugin(&state, provider).await?.recommendation_artwork(id, state.user_state.recent_track_ids(provider).await).await;
            supported(artwork)?.ok_or_else(|| ApiError::not_found("This mix has no fallback artwork.".into())).map(Ok)?
        }
    };
    result.map(Json).map_err(|error| upstream(&state, provider, error))
}

fn require_mix(
    result: ServerResult<Recommendations>,
    provider: ProviderId,
    id: &str,
    state: &AppState,
) -> Result<(), ApiError> {
    let recommendations = result.map_err(|error| upstream(&state, provider, error))?;
    if recommendations.mixes.iter().any(|mix| mix.id == id) {
        return Ok(());
    }
    Err(ApiError::not_found(
        "This recommendation is no longer available.".into(),
    ))
}

async fn plugin(state: &AppState, provider: ProviderId) -> Result<Client, ApiError> {
    Ok(state.plugins.client(provider).await?)
}

fn upstream(state: &AppState, provider: ProviderId, error: impl std::fmt::Display) -> ApiError {
    let name = provider_name(state, provider);
    eprintln!("Could not load {name} recommendations: {error}");
    ApiError::upstream(format!("Could not load {name} recommendations. Try again."))
}
