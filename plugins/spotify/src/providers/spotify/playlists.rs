use super::*;
use crate::playlists::{PlaylistContents, PlaylistEntry, PlaylistMove, ServicePlaylist};
use base64::{Engine, engine::general_purpose};
use librespot_protocol::playlist4_external::{self as protocol, SelectedListContent};
use protobuf::{Message, MessageField};

impl SpotifyProvider {
    pub async fn playlists(&self) -> ProviderResult<Vec<ServicePlaylist>> {
        self.access_token(None).await?;
        let mut result = Vec::new();
        let mut offset = 0;
        loop {
            let bytes = self
                .session
                .spclient()
                .get_rootlist(offset, Some(100))
                .await?;
            let page = SelectedListContent::parse_from_bytes(&bytes)?;
            let contents = page.contents.get_or_default();
            for (index, item) in contents.items.iter().enumerate() {
                let Ok(SpotifyUri::Playlist { id, .. }) = SpotifyUri::from_uri(item.uri()) else {
                    continue;
                };
                let id = id.to_base62()?;
                if result
                    .iter()
                    .any(|playlist: &ServicePlaylist| playlist.id == id)
                {
                    continue;
                }
                if let Some(metadata) = contents
                    .meta_items
                    .get(index)
                    .filter(|item| !item.attributes.get_or_default().name().is_empty())
                {
                    result.push(ServicePlaylist {
                        id,
                        name: metadata.attributes.get_or_default().name().to_owned(),
                        editable: metadata.capabilities.get_or_default().can_edit_items(),
                        track_count: metadata.length().max(0) as u64,
                        artwork: spotify_artwork(metadata.attributes.get_or_default()),
                    });
                } else {
                    result.push(self.playlist(&id).await?.playlist);
                }
            }
            offset += contents.items.len();
            if contents.items.is_empty()
                || !contents.truncated()
                || offset >= page.length().max(0) as usize
            {
                break;
            }
        }
        Ok(result)
    }

    pub async fn playlist(&self, id: &str) -> ProviderResult<PlaylistContents> {
        self.access_token(None).await?;
        let mut playlist = None;
        let mut revision = None;
        let mut entries = Vec::new();
        let mut offset = 0;
        loop {
            let page = self.playlist_page(id, offset, 100).await?;
            if revision
                .as_ref()
                .is_some_and(|revision: &Vec<u8>| revision.as_slice() != page.revision())
            {
                return Err(io::Error::other(
                    "Spotify playlist changed while loading. Refresh and try again.",
                )
                .into());
            }
            revision = Some(page.revision().to_vec());
            if playlist.is_none() {
                playlist = Some(ServicePlaylist {
                    id: id.to_owned(),
                    name: page.attributes.get_or_default().name().to_owned(),
                    editable: page.capabilities.get_or_default().can_edit_items(),
                    track_count: page.length().max(0) as u64,
                    artwork: spotify_artwork(page.attributes.get_or_default()),
                });
            }
            let contents = page.contents.get_or_default();
            for (index, item) in contents.items.iter().enumerate() {
                if let Ok(SpotifyUri::Track { id }) = SpotifyUri::from_uri(item.uri()) {
                    entries.push(PlaylistEntry {
                        id: (offset + index).to_string(),
                        track_id: id.to_base62()?,
                        position: offset + index,
                    });
                }
            }
            offset += contents.items.len();
            if contents.items.is_empty()
                || !contents.truncated()
                || offset >= page.length().max(0) as usize
            {
                break;
            }
        }
        Ok(PlaylistContents {
            playlist: playlist.ok_or_else(|| io::Error::other("Spotify playlist is missing"))?,
            entries,
            revision: general_purpose::STANDARD.encode(revision.unwrap_or_default()),
        })
    }

    pub(super) async fn playlist_page(
        &self,
        id: &str,
        offset: usize,
        limit: usize,
    ) -> ProviderResult<SelectedListContent> {
        let bytes = self
            .session
            .spclient()
            .request(
                &reqwest::Method::GET,
                &format!("/playlist/v2/playlist/{id}?from={offset}&length={limit}"),
                None,
                None,
            )
            .await?;
        Ok(SelectedListContent::parse_from_bytes(&bytes)?)
    }

    async fn change_playlist(
        &self,
        id: &str,
        revision: &str,
        ops: Vec<protocol::Op>,
    ) -> ProviderResult<()> {
        self.send_changes(
            &format!("/playlist/v2/playlist/{id}/changes"),
            revision,
            ops,
        )
        .await
    }

    async fn send_changes(
        &self,
        endpoint: &str,
        revision: &str,
        ops: Vec<protocol::Op>,
    ) -> ProviderResult<()> {
        self.access_token(None).await?;
        let mut change = protocol::ListChanges::new();
        change.set_base_revision(general_purpose::STANDARD.decode(revision)?);
        change.set_want_resulting_revisions(true);
        let mut delta = protocol::Delta::new();
        delta.ops = ops;
        let mut info = protocol::ChangeInfo::new();
        info.set_user(self.session.username());
        info.set_timestamp(
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)?
                .as_millis() as i64,
        );
        delta.info = MessageField::some(info);
        change.deltas.push(delta);
        change.nonces.push(
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)?
                .as_nanos() as i64,
        );
        self.session
            .spclient()
            .request_with_protobuf(&reqwest::Method::POST, endpoint, None, &change)
            .await?;
        Ok(())
    }

    pub async fn add_playlist_track(
        &self,
        id: &str,
        track_id: &str,
        revision: &str,
    ) -> ProviderResult<()> {
        let mut item = protocol::Item::new();
        item.set_uri(format!("spotify:track:{track_id}"));
        let mut addition = protocol::Add::new();
        addition.set_add_last(true);
        addition.items.push(item);
        let mut op = protocol::Op::new();
        op.set_kind(protocol::op::Kind::ADD);
        op.add = MessageField::some(addition);
        self.change_playlist(id, revision, vec![op]).await
    }

    pub async fn rename_playlist(
        &self,
        id: &str,
        name: &str,
        revision: &str,
    ) -> ProviderResult<()> {
        let mut attributes = protocol::ListAttributes::new();
        attributes.set_name(name.to_owned());
        let mut state = protocol::ListAttributesPartialState::new();
        state.values = MessageField::some(attributes);
        let mut update = protocol::UpdateListAttributes::new();
        update.new_attributes = MessageField::some(state);
        let mut op = protocol::Op::new();
        op.set_kind(protocol::op::Kind::UPDATE_LIST_ATTRIBUTES);
        op.update_list_attributes = MessageField::some(update);
        self.change_playlist(id, revision, vec![op]).await
    }

    /// Replaces the playlist's cover on Spotify with `jpeg` (at most 256 KB once encoded).
    pub async fn set_playlist_cover(&self, id: &str, jpeg: &[u8]) -> ProviderResult<()> {
        let body = general_purpose::STANDARD.encode(jpeg);
        let mut token = self.access_token(None).await?;
        for attempt in 0..2 {
            let response = self
                .http_client
                .put(format!("https://api.spotify.com/v1/playlists/{id}/images"))
                .bearer_auth(&token)
                .header(reqwest::header::CONTENT_TYPE, "image/jpeg")
                .body(body.clone())
                .send()
                .await?;
            let status = response.status();
            if status.is_success() {
                return Ok(());
            }
            if status == reqwest::StatusCode::UNAUTHORIZED && attempt == 0 {
                token = self.access_token(Some(&token)).await?;
                continue;
            }
            if status == reqwest::StatusCode::FORBIDDEN
                || status == reqwest::StatusCode::UNAUTHORIZED
            {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "Spotify didn't allow the cover change. Reconnect Spotify in Settings → Services so AMBRA can change playlist covers.",
                )
                .into());
            }
            return Err(io::Error::other(format!(
                "Spotify couldn't change the cover (HTTP {status})."
            ))
            .into());
        }
        unreachable!("the loop returns on its second attempt")
    }

    /// Spotify deletes a playlist by removing it from the user's rootlist.
    pub async fn delete_playlist(&self, id: &str) -> ProviderResult<()> {
        self.access_token(None).await?;
        let mut revision = None;
        let mut offset = 0;
        let index = loop {
            let bytes = self
                .session
                .spclient()
                .get_rootlist(offset, Some(100))
                .await?;
            let page = SelectedListContent::parse_from_bytes(&bytes)?;
            if revision
                .as_ref()
                .is_some_and(|revision: &Vec<u8>| revision.as_slice() != page.revision())
            {
                return Err(io::Error::other(
                    "Spotify library changed while loading. Refresh and try again.",
                )
                .into());
            }
            revision = Some(page.revision().to_vec());
            let contents = page.contents.get_or_default();
            let found = contents.items.iter().position(|item| {
                matches!(
                    SpotifyUri::from_uri(item.uri()),
                    Ok(SpotifyUri::Playlist { id: item_id, .. })
                        if item_id.to_base62().is_ok_and(|item_id| item_id == id)
                )
            });
            if let Some(found) = found {
                break offset + found;
            }
            offset += contents.items.len();
            if contents.items.is_empty()
                || !contents.truncated()
                || offset >= page.length().max(0) as usize
            {
                return Err(io::Error::other("Spotify playlist is not in your library").into());
            }
        };
        let mut item = protocol::Item::new();
        item.set_uri(format!("spotify:playlist:{id}"));
        let mut removal = protocol::Rem::new();
        removal.set_from_index(index as i32);
        removal.set_length(1);
        removal.set_items_as_key(true);
        removal.items.push(item);
        let mut op = protocol::Op::new();
        op.set_kind(protocol::op::Kind::REM);
        op.rem = MessageField::some(removal);
        let user = self.session.username();
        self.send_changes(
            &format!("/playlist/v2/user/{user}/rootlist/changes"),
            &general_purpose::STANDARD.encode(revision.unwrap_or_default()),
            vec![op],
        )
        .await
    }

    pub async fn remove_playlist_tracks(
        &self,
        id: &str,
        entries: &[PlaylistEntry],
        revision: &str,
    ) -> ProviderResult<()> {
        let mut positions = entries
            .iter()
            .map(|entry| entry.id.parse::<i32>())
            .collect::<Result<Vec<_>, _>>()?;
        positions.sort_unstable_by(|left, right| right.cmp(left));
        let ops = positions
            .into_iter()
            .map(|index| {
                let mut removal = protocol::Rem::new();
                removal.set_from_index(index);
                removal.set_length(1);
                let mut op = protocol::Op::new();
                op.set_kind(protocol::op::Kind::REM);
                op.rem = MessageField::some(removal);
                op
            })
            .collect();
        self.change_playlist(id, revision, ops).await
    }

    pub async fn move_playlist_tracks(
        &self,
        id: &str,
        moves: &[PlaylistMove],
        revision: &str,
    ) -> ProviderResult<()> {
        let ops = moves
            .iter()
            .map(|step| {
                let mut movement = protocol::Mov::new();
                movement.set_from_index(step.from as i32);
                movement.set_length(step.length as i32);
                movement.set_to_index(step.to as i32);
                let mut op = protocol::Op::new();
                op.set_kind(protocol::op::Kind::MOV);
                op.mov = MessageField::some(movement);
                op
            })
            .collect();
        self.change_playlist(id, revision, ops).await
    }
}

/**
 * A playlist's cover as Spotify shows it: a picture someone chose, or the tile of its first albums
 * Spotify makes otherwise. Spotify lists it at several sizes; the largest wins.
 */
fn spotify_artwork(attributes: &protocol::ListAttributes) -> Vec<String> {
    const SIZES: [&str; 4] = ["xlarge", "large", "default", "small"];
    let sized = attributes
        .picture_size
        .iter()
        .filter(|size| size.url().starts_with("https://"))
        .min_by_key(|size| {
            SIZES
                .iter()
                .position(|name| *name == size.target_name())
                .unwrap_or(SIZES.len())
        });
    if let Some(size) = sized {
        return vec![size.url().to_owned()];
    }
    let picture = attributes.picture();
    if picture.is_empty() {
        return Vec::new();
    }
    let hex: String = picture.iter().map(|byte| format!("{byte:02x}")).collect();
    vec![format!("https://i.scdn.co/image/{hex}")]
}
