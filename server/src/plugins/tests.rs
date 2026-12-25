use super::*;

#[test]
fn a_provider_that_keeps_crashing_waits_longer_and_then_stays_down() {
    let delays: Vec<_> = (1..=5).map(|crashes| process::restart_delay(crashes).map(|delay| delay.as_secs())).collect();
    assert_eq!(delays, [Some(1), Some(4), Some(16), Some(60), None]);
}

#[test]
fn registered_providers_are_known_before_they_are_installed() {
    let directory = tempfile::tempdir().unwrap();
    let plugins = Plugins::at(directory.path().join("p"), directory.path().join("c"), directory.path().join("k"), Vec::new()).unwrap();
    assert_eq!(plugins.all().iter().map(|plugin| plugin.manifest.id.to_string()).collect::<Vec<_>>(), ["qobuz", "tidal", "spotify"]);
    assert_eq!(registry::all().iter().filter_map(registry::Registered::manifest).count(), registry::all().len());

    // Covers of songs saved from them still load, small and large.
    assert!(plugins.trusts_artwork(crate::SPOTIFY, "https://image-cdn-ak.spotifycdn.com/image/id"));
    assert!(!plugins.trusts_artwork(crate::TIDAL, "https://i.scdn.co/image/id"));
    assert!(!plugins.trusts_artwork(crate::TIDAL, "http://resources.tidal.com/images/id/1280x1280.jpg"));
    let thumbnail = |id, url: &str| plugins.thumbnail(id, url);
    assert_eq!(thumbnail(crate::TIDAL, "https://resources.tidal.com/images/id/1280x1280.jpg").unwrap(), "https://resources.tidal.com/images/id/320x320.jpg");
    assert_eq!(thumbnail(crate::QOBUZ, "https://static.qobuz.com/images/id_max.jpg").unwrap(), "https://static.qobuz.com/images/id_300.jpg");
    assert!(thumbnail(crate::QOBUZ, "https://static.qobuz.com/images/artists/artist_portrait.jpg").is_none());
    assert!(thumbnail(crate::SPOTIFY, "https://i.scdn.co/image/id").is_none());
    assert_eq!(plugins.largest_artwork(crate::QOBUZ, "https://static.qobuz.com/images/covers/32/24/0634904032432_600.jpg").unwrap(),
        "https://static.qobuz.com/images/covers/32/24/0634904032432_max.jpg");
    assert!(plugins.largest_artwork(crate::QOBUZ, "https://example.com/cover_600.jpg").is_none());
    assert_eq!(plugins.for_link("https://play.qobuz.com/album/abc"), [crate::QOBUZ]);
    assert_eq!(plugins.for_link("spotify:album:4aawyAB9vmqN3uQ7FjRGTy"), [crate::SPOTIFY]);
}
