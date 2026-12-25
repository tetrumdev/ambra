//! Audio preferences for Ambra's private Soloist profile.
use super::{Error, config::Quality};
use std::path::Path;

const KEYS: &[&str] = &[
    "audio.crossfade_v2",
    "audio.crossfade.time_v2",
    "audio.normalize_v2",
    "audio.play_bitrate_enumeration",
    "audio.play_bitrate_non_metered_enumeration",
    "audio.play_bitrate_non_metered_migrated",
];

fn render(existing: &str, quality: Quality) -> String {
    let mut lines: Vec<String> = existing
        .lines()
        .filter(|line| !KEYS.contains(&line.split('=').next().unwrap_or("").trim()))
        .map(str::to_owned)
        .collect();
    lines.extend([
        "audio.crossfade_v2=false".to_owned(),
        "audio.normalize_v2=false".to_owned(),
        format!("audio.play_bitrate_enumeration={}", quality.preference()),
        format!(
            "audio.play_bitrate_non_metered_enumeration={}",
            quality.preference()
        ),
        "audio.play_bitrate_non_metered_migrated=true".to_owned(),
    ]);
    lines.join("\n") + "\n"
}

pub fn write(data: &Path, quality: Quality) -> Result<(), Error> {
    let settings = data.join("settings");
    let mut stores = vec![settings.join("prefs")];
    let users = settings.join("Users");
    if users.exists() {
        for entry in std::fs::read_dir(users).map_err(Error::io)? {
            let entry = entry.map_err(Error::io)?;
            if entry.file_type().map_err(Error::io)?.is_dir() {
                stores.push(entry.path().join("prefs"));
            }
        }
    }
    for store in stores {
        let existing = match std::fs::read_to_string(&store) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(e) => return Err(Error::io(e)),
        };
        let text = render(&existing, quality);
        crate::server_config::write_private(&store, text.as_bytes()).map_err(Error::storage)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn writes_audio_preferences_idempotently_for_each_quality() {
        for quality in [
            Quality::Normal,
            Quality::High,
            Quality::VeryHigh,
            Quality::Lossless,
        ] {
            let text = render("session.opaque=keep\n", quality);
            assert!(text.contains("session.opaque=keep\n"));
            assert!(text.contains("audio.normalize_v2=false\n"));
            assert!(text.contains("audio.crossfade_v2=false\n"));
            for key in [
                "audio.play_bitrate_enumeration",
                "audio.play_bitrate_non_metered_enumeration",
            ] {
                assert!(text.contains(&format!("{key}={}\n", quality.preference())));
            }
            assert_eq!(render(&text, quality), text);
        }
    }

    #[test]
    fn preserves_session_keys_and_disables_double_normalization() {
        let text = render(
            "session.opaque=keep\naudio.normalize_v2=true\naudio.crossfade.time_v2=3000\n",
            Quality::Lossless,
        );
        assert!(text.contains("session.opaque=keep\n"));
        assert!(text.contains("audio.normalize_v2=false\n"));
        assert!(!text.contains("time_v2="));
        assert!(text.contains("audio.play_bitrate_non_metered_enumeration=5\n"));
    }
}
