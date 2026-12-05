use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use image::{DynamicImage, ImageReader, Limits};
use std::{
    io::{BufRead, Cursor, Seek},
    path::Path,
};
use tauri::Manager;

#[path = "../../../shared/artwork_palette.rs"]
mod artwork_palette;

use artwork_palette::{ArtworkPalette, dominant_palette};

#[tauri::command]
pub async fn local_artwork_palette(
    app: tauri::AppHandle,
    source: String,
) -> Option<ArtworkPalette> {
    tauri::async_runtime::spawn_blocking(move || {
        let image = if source.starts_with("data:image/") {
            decode_embedded(&source)?
        } else {
            let path = Path::new(&source).canonicalize().ok()?;
            if !app.asset_protocol_scope().is_allowed(&path) || !path.is_file() {
                return None;
            }
            decode_cover(ImageReader::open(path).ok()?)?
        };
        dominant_palette(image)
    })
    .await
    .ok()
    .flatten()
}

// Older desktop library indexes stored embedded covers as base64 data URLs.
fn decode_embedded(source: &str) -> Option<DynamicImage> {
    let (metadata, encoded) = source.split_once(',')?;
    if !metadata.ends_with(";base64") || encoded.len() > 64 * 1024 * 1024 {
        return None;
    }
    decode_cover(ImageReader::new(Cursor::new(BASE64.decode(encoded).ok()?)))
}

fn decode_cover<R: BufRead + Seek>(reader: ImageReader<R>) -> Option<DynamicImage> {
    let mut reader = reader.with_guessed_format().ok()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(20_000);
    limits.max_image_height = Some(20_000);
    reader.limits(limits);
    reader.decode().ok()
}
