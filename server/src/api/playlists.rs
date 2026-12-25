use super::*;
use crate::playlists::{
    cover_jpeg, cover_path, kept_cover, MatchTrack, PlaylistChange, PlaylistContents, PlaylistEntry, ServicePlaylist, reorder_moves,
};

/// Calls `$method` on a built-in provider, or `$plugin` on one that runs as a plugin.
macro_rules! provider_call {
    ($state:expr, $provider:expr, $method:ident($($argument:expr),*), $plugin:ident($($owned:expr),*)) => {
        match $provider {
            TIDAL => tidal_provider($state)?.$method($($argument),*).await.map_err(ApiError::upstream),
            SPOTIFY => spotify_provider($state).await?.$method($($argument),*).await.map_err(ApiError::upstream),
            _ => $state.plugins.client($provider).await?.$plugin($($owned),*).await.map_err(ApiError::from),
        }
    };
}

pub(super) async fn list(
    State(state): State<AppState>,
    Path(provider): Path<ProviderId>,
) -> Result<Json<Vec<ServicePlaylist>>, ApiError> {
    let mut playlists = provider_call!(&state, provider, playlists(), playlists())?;
    for playlist in &mut playlists {
        with_kept_cover(provider, playlist);
    }
    Ok(Json(playlists))
}

/// A cover chosen in AMBRA stands in for the service's own.
fn with_kept_cover(provider: ProviderId, playlist: &mut ServicePlaylist) {
    if let Some(cover) = kept_cover(provider.as_str(), &playlist.id) {
        playlist.artwork = vec![cover];
    }
}

#[derive(Deserialize)]
pub(super) struct CoverUpload {
    /// The image, Base64-encoded: JPEG or PNG, any size.
    image: String,
}

/// Sets a playlist's cover: on the service itself when it offers a way to. Otherwise AMBRA
/// keeps it and shows it in place of theirs.
pub(super) async fn set_cover(
    State(state): State<AppState>,
    Path((provider, id)): Path<(ProviderId, String)>,
    Json(upload): Json<CoverUpload>,
) -> Result<Json<serde_json::Value>, ApiError> {
    validate_id(&id)?;
    let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, upload.image.trim())
        .map_err(|_| ApiError::bad_request("The cover isn't a readable image."))?;
    let jpeg = tokio::task::spawn_blocking(move || cover_jpeg(&bytes))
        .await
        .map_err(ApiError::internal)?
        .map_err(ApiError::bad_request)?;
    let lock = mutation_lock(&state, provider, &id).await;
    let _guard = lock.lock().await;
    if provider == SPOTIFY || state.plugins.can(provider, "playlistCover") {
        editable_playlist(&state, provider, &id).await?;
        let encoded = || base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &jpeg);
        if provider == SPOTIFY {
            spotify_provider(&state).await?.set_playlist_cover(&id, &jpeg).await.map_err(ApiError::upstream)?;
        } else {
            state.plugins.client(provider).await?.playlist_set_cover(id, encoded()).await?;
        }
    } else {
        let path = cover_path(provider.as_str(), &id);
        if let Some(folder) = path.parent() {
            tokio::fs::create_dir_all(folder).await.map_err(ApiError::internal)?;
        }
        tokio::fs::write(&path, &jpeg).await.map_err(ApiError::internal)?;
    }
    Ok(Json(serde_json::json!({ "ok": true })))
}

/// Puts back the service's own cover where AMBRA kept one.
pub(super) async fn remove_cover(
    Path((provider, id)): Path<(ProviderId, String)>,
) -> Result<Json<serde_json::Value>, ApiError> {
    validate_id(&id)?;
    match tokio::fs::remove_file(cover_path(provider.as_str(), &id)).await {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(ApiError::internal(error)),
    }
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub(super) async fn cover(
    Path((provider, id)): Path<(ProviderId, String)>,
) -> Result<Response, ApiError> {
    validate_id(&id)?;
    let bytes = tokio::fs::read(cover_path(provider.as_str(), &id))
        .await
        .map_err(|_| ApiError::not_found("This playlist has no cover of its own.".into()))?;
    Response::builder()
        .header(CONTENT_TYPE, "image/jpeg")
        // The address changes with the cover.
        .header(CACHE_CONTROL, "private, max-age=31536000, immutable")
        .body(Body::from(bytes))
        .map_err(ApiError::internal)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ContentsResponse {
    #[serde(flatten)]
    contents: PlaylistContents,
    tracks: Vec<TrackMetadata>,
    unavailable_count: usize,
}

pub(super) async fn contents(
    State(state): State<AppState>,
    Path((provider, id)): Path<(ProviderId, String)>,
) -> Result<Json<ContentsResponse>, ApiError> {
    validate_id(&id)?;
    let mut contents = provider_call!(&state, provider, playlist(&id), playlist(id.clone()))?;
    with_kept_cover(provider, &mut contents.playlist);
    let mut seen = HashSet::new();
    let entries: Vec<LibraryEntry> = contents
        .entries
        .iter()
        .filter(|entry| seen.insert(entry.track_id.clone()))
        .map(|entry| LibraryEntry {
            provider,
            provider_track_id: entry.track_id.clone(),
        })
        .collect();
    let tracks = load_search_tracks(&state, &entries).await;
    let unavailable_count = entries.len().saturating_sub(tracks.len());
    Ok(Json(ContentsResponse {
        contents,
        tracks,
        unavailable_count,
    }))
}

pub(super) async fn change(
    State(state): State<AppState>,
    Path((provider, id)): Path<(ProviderId, String)>,
    Json(change): Json<PlaylistChange>,
) -> Result<Json<serde_json::Value>, ApiError> {
    validate_id(&id)?;
    let lock = mutation_lock(&state, provider, &id).await;
    let _guard = lock.lock().await;
    let current = editable_playlist(&state, provider, &id);
    match change {
        PlaylistChange::Add { track } => {
            let (current, target) = tokio::try_join!(
                current,
                matching_track(&state, provider, &track)
            )?;
            if !current.entries.iter().any(|entry| entry.track_id == target) {
                provider_call!(
                    &state,
                    provider,
                    add_playlist_track(&id, &target, &current.revision),
                    playlist_add(id, target, current.revision)
                )?;
            }
        }
        PlaylistChange::Remove {
            track_ids,
            revision,
        } => {
            let current = current.await?;
            if revision != current.revision {
                return Err(changed_elsewhere());
            }
            if track_ids.is_empty() || track_ids.len() > 100 {
                return Err(ApiError::bad_request("Select between 1 and 100 tracks."));
            }
            let entries: Vec<PlaylistEntry> = current
                .entries
                .iter()
                .filter(|entry| track_ids.contains(&entry.track_id))
                .cloned()
                .collect();
            if !entries.is_empty() {
                provider_call!(
                    &state,
                    provider,
                    remove_playlist_tracks(&id, &entries, &current.revision),
                    playlist_remove(id, entries, current.revision)
                )?;
            }
        }
        PlaylistChange::Reorder {
            track_ids,
            revision,
        } => {
            let current = current.await?;
            if revision != current.revision {
                return Err(changed_elsewhere());
            }
            if track_ids.len() > 10_000 {
                return Err(ApiError::bad_request("Playlists hold up to 10,000 tracks."));
            }
            let moves = reorder_moves(&current.entries, &track_ids).ok_or_else(|| {
                ApiError::bad_request("The new order doesn't match the playlist.")
            })?;
            if !moves.is_empty() {
                provider_call!(
                    &state,
                    provider,
                    move_playlist_tracks(&id, &moves, &current.revision),
                    playlist_move(id, moves, current.entries, current.revision)
                )?;
            }
        }
        PlaylistChange::Rename { name } => {
            let current = current.await?;
            let name = name.trim();
            if name.is_empty() || name.chars().count() > 200 {
                return Err(ApiError::bad_request("Enter a name up to 200 characters."));
            }
            if name != current.playlist.name {
                provider_call!(
                    &state,
                    provider,
                    rename_playlist(&id, name, &current.revision),
                    playlist_rename(id, name.to_owned(), current.revision)
                )?;
            }
        }
    }
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub(super) async fn delete(
    State(state): State<AppState>,
    Path((provider, id)): Path<(ProviderId, String)>,
) -> Result<Json<serde_json::Value>, ApiError> {
    validate_id(&id)?;
    let lock = mutation_lock(&state, provider, &id).await;
    let _guard = lock.lock().await;
    editable_playlist(&state, provider, &id).await?;
    provider_call!(&state, provider, delete_playlist(&id), playlist_delete(id))?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

fn changed_elsewhere() -> ApiError {
    ApiError {
        status: StatusCode::CONFLICT,
        message: "Playlist changed on another device. Refresh and try again.".into(),
        content_range: None,
    }
}

/// Serializes changes to one service playlist.
async fn mutation_lock(state: &AppState, provider: ProviderId, id: &str) -> Arc<Mutex<()>> {
    let key = format!("{}:{id}", provider.as_str());
    let mut locks = state.playlist_mutations.lock().await;
    locks.retain(|_, lock| lock.strong_count() > 0);
    if let Some(lock) = locks.get(&key).and_then(Weak::upgrade) {
        lock
    } else {
        let lock = Arc::new(Mutex::new(()));
        locks.insert(key, Arc::downgrade(&lock));
        lock
    }
}

async fn editable_playlist(
    state: &AppState,
    provider: ProviderId,
    id: &str,
) -> Result<PlaylistContents, ApiError> {
    let current = provider_call!(state, provider, playlist(id), playlist(id.to_owned()))?;
    if !current.playlist.editable {
        return Err(ApiError::bad_request("This service playlist is read-only."));
    }
    Ok(current)
}

fn validate_id(id: &str) -> Result<(), ApiError> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
    {
        return Err(ApiError::bad_request("Invalid playlist or track ID"));
    }
    Ok(())
}

async fn matching_track(
    state: &AppState,
    provider: ProviderId,
    source: &MatchTrack,
) -> Result<String, ApiError> {
    if source.name.trim().is_empty()
        || source.artist.trim().is_empty()
        || source.name.len() > 1000
        || source.artist.len() > 1000
        || !source.duration_seconds.is_finite()
        || !(0.0..=86_400.0).contains(&source.duration_seconds)
        || source.isrc.as_ref().is_some_and(|isrc| isrc.len() > 32)
    {
        return Err(ApiError::bad_request("Invalid track metadata"));
    }
    if source.provider == provider.as_str() {
        validate_id(&source.provider_track_id)?;
        return Ok(source.provider_track_id.clone());
    }
    let mut queries = Vec::new();
    if let Some(isrc) = &source.isrc {
        queries.push(format!("isrc:{isrc}"));
    }
    queries.push(
        format!("{} {}", source.name, source.artist)
            .chars()
            .take(200)
            .collect(),
    );
    for query in queries {
        let Json(page) = search_tracks(
            State(state.clone()),
            Query(SearchTracksRequest {
                provider,
                query,
                offset: 0,
                limit: Some(10),
            }),
        )
        .await?;
        for track in page.tracks {
            if source.same_recording(&track) {
                return Ok(track.provider_track_id);
            }
        }
    }
    Err(ApiError::bad_request(format!(
        "No matching recording found on {}. Nothing was added.",
        provider_name(state, provider)
    )))
}
