use super::*;
use crate::recommendations::{Mix, MixArtwork, Recommendations, TTL};
use qbz_models::{
    lenient::parse_items_array,
    types::{DynamicMixContents, TrackToAnalyse},
};
use std::collections::HashSet;

const GENERATED_DAILY: &str = "daily-suggestions";

pub(super) struct DailyMix {
    tracks: Vec<TrackMetadata>,
    artwork: MixArtwork,
}

impl QobuzProvider {
    pub fn is_daily_mix(id: &str) -> bool {
        matches!(id, "daily" | GENERATED_DAILY)
    }

    pub async fn recommendations(&self) -> ProviderResult<Recommendations> {
        self.recommendation_cache
            .recommendations(async {
                let (published, releases) = tokio::join!(
                    self.client.get_dynamic_mixes(),
                    self.client.get_release_watch("artists", 12, 0),
                );
                let mut mixes: Vec<_> = published?
                    .into_iter()
                    .filter(|mix| matches!(mix.kind.as_str(), "daily" | "weekly"))
                    .map(|mix| {
                        let image_url = official_cover(&mix.images);
                        Mix {
                            artwork_fallback: mix.kind == "daily" && image_url.is_none(),
                            id: mix.kind,
                            title: mix.title,
                            section: "Your mixes".into(),
                            image_url,
                        }
                    })
                    .collect();
                if !mixes.iter().any(|mix| mix.id == "daily") {
                    // Qobuz's desktop feed can expose only WeeklyQ. QBZ uses the
                    // provider's dynamic suggestions to generate a daily mix.
                    mixes.insert(
                        0,
                        Mix {
                            id: GENERATED_DAILY.into(),
                            title: "Daily suggestions".into(),
                            image_url: None,
                            artwork_fallback: true,
                            section: "Your mixes".into(),
                        },
                    );
                }
                mixes.sort_by_key(|mix| mix.id == "weekly");
                // Release Watch is personalized to the artists followed on this account.
                let albums = match releases {
                    Ok(releases) => releases
                        .items
                        .into_iter()
                        .filter(|album| album.streamable != Some(false))
                        .map(catalog_album)
                        .collect(),
                    Err(error) => {
                        eprintln!("Could not load Qobuz Release Watch: {error}");
                        Vec::new()
                    }
                };
                Ok(Recommendations { mixes, albums })
            })
            .await
    }

    pub async fn recommendation_tracks(
        &self,
        id: &str,
        recent_track_ids: &[u64],
    ) -> ProviderResult<Vec<TrackMetadata>> {
        if Self::is_daily_mix(id) {
            return Ok(self.daily_mix(id, recent_track_ids).await?.tracks.clone());
        }
        self.recommendation_cache
            .tracks(id, async {
                let mix = self.client.get_dynamic_mix(id, 100).await?;
                Ok(playable_mix_tracks(mix.tracks))
            })
            .await
    }

    pub async fn daily_mix_artwork(
        &self,
        id: &str,
        recent_track_ids: &[u64],
    ) -> ProviderResult<MixArtwork> {
        Ok(self.daily_mix(id, recent_track_ids).await?.artwork.clone())
    }

    async fn daily_mix(
        &self,
        id: &str,
        recent_track_ids: &[u64],
    ) -> ProviderResult<Arc<DailyMix>> {
        let generated = id == GENERATED_DAILY;
        self.daily_mix
            .get_or_load(
                generated,
                async {
                    let mix = if generated {
                        self.daily_suggestions(recent_track_ids).await?
                    } else {
                        self.client.get_dynamic_mix("daily", 100).await?
                    };
                    let tracks = playable_mix_tracks(mix.tracks);
                    let image_url = official_cover(&mix.images);
                    let album_image_urls = if image_url.is_none() {
                        album_covers(&tracks)
                    } else {
                        Vec::new()
                    };
                    Ok(Arc::new(DailyMix {
                        tracks,
                        artwork: MixArtwork {
                            image_url,
                            album_image_urls,
                        },
                    }))
                },
                |mix| {
                    if mix.tracks.is_empty() {
                        Duration::ZERO
                    } else {
                        TTL
                    }
                },
            )
            .await
    }

    async fn daily_suggestions(
        &self,
        recent_track_ids: &[u64],
    ) -> ProviderResult<DynamicMixContents> {
        // Only Qobuz plays enter this request. Favorites are already scoped
        // to the connected Qobuz account and support users new to Ambra.
        let mut seeds = recent_track_ids.to_vec();
        let favorites = self.client.get_favorites("tracks", 30, 0).await;
        let favorites: Vec<Track> = match favorites {
            Ok(value) => parse_items_array(&value, "tracks", "Qobuz favorite track"),
            Err(error) if seeds.is_empty() => return Err(error.into()),
            Err(_) => Vec::new(),
        };
        let mut seen: HashSet<_> = seeds.iter().copied().collect();
        seeds.extend(
            favorites
                .iter()
                .map(|track| track.id)
                .filter(|id| seen.insert(*id)),
        );
        if seeds.is_empty() {
            return Ok(DynamicMixContents::default());
        }
        let sample: Vec<_> = (0..seeds.len().min(9))
            .map(|index| seeds[index * seeds.len() / seeds.len().min(9)])
            .collect();
        let missing: Vec<_> = sample
            .iter()
            .copied()
            .filter(|id| !favorites.iter().any(|track| track.id == *id))
            .collect();
        let mut details = favorites;
        if let Ok(tracks) = self.client.get_tracks_batch(&missing).await {
            details.extend(tracks);
        }
        let analyzed: Vec<_> = sample
            .into_iter()
            .filter_map(|id| {
                let track = details.iter().find(|track| track.id == id)?;
                let artist = track
                    .performer
                    .as_ref()
                    .or(track.composer.as_ref())
                    .filter(|artist| artist.id != 0)?;
                Some(TrackToAnalyse {
                    track_id: id,
                    artist_id: artist.id,
                    genre_id: track
                        .album
                        .as_ref()
                        .and_then(|album| album.genre.as_ref())
                        .map_or(0, |genre| genre.id),
                    label_id: track
                        .album
                        .as_ref()
                        .and_then(|album| album.label.as_ref())
                        .map_or(0, |label| label.id),
                })
            })
            .collect();
        let mut mix = self
            .client
            .get_dynamic_suggest_full(&seeds, &analyzed, 50 - analyzed.len() as u32)
            .await?;
        if mix.tracks.is_empty() && !analyzed.is_empty() {
            let fallback = self.client.get_dynamic_suggest(&seeds, 50).await?;
            mix.tracks = fallback.tracks;
            mix.images.extend(fallback.images);
        }
        Ok(mix)
    }
}

fn album_covers(tracks: &[TrackMetadata]) -> Vec<String> {
    let mut seen = HashSet::new();
    tracks
        .iter()
        .filter(|track| track.provider == ID)
        .filter_map(|track| track.album.as_ref()?.cover_url.as_deref())
        .filter(|url| {
            url.starts_with("https://static.qobuz.com/") && seen.insert(*url)
        })
        .take(4)
        .map(str::to_owned)
        .collect()
}

fn official_cover(images: &HashMap<String, String>) -> Option<String> {
    let is_https = |value: &str| {
        reqwest::Url::parse(value).is_ok_and(|url| url.scheme() == "https" && url.has_host())
    };
    [
        "small",
        "thumbnail",
        "medium",
        "large",
        "extralarge",
        "mega",
    ]
    .into_iter()
    .filter_map(|size| images.get(size))
    .find(|url| is_https(url))
    .or_else(|| {
        images
            .iter()
            .filter(|(_, url)| is_https(url))
            .min_by_key(|(size, _)| *size)
            .map(|(_, url)| url)
    })
    .cloned()
}

fn playable_mix_tracks(tracks: Vec<Track>) -> Vec<TrackMetadata> {
    let mut seen = HashSet::new();
    tracks
        .into_iter()
        .filter(|track| track.is_streamable() && seen.insert(track.id))
        .map(map_search_track)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn daily_mix_uses_other_official_sizes_when_small_artwork_is_missing() {
        let images = HashMap::from([
            ("small".into(), "https://".into()),
            ("medium".into(), "https://static.qobuz.com/mix.jpg".into()),
            (
                "large".into(),
                "https://static.qobuz.com/mix-large.jpg".into(),
            ),
        ]);
        assert_eq!(
            official_cover(&images).as_deref(),
            Some("https://static.qobuz.com/mix.jpg")
        );
    }
}
