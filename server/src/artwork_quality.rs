use serde::Serialize;

#[path = "../../shared/artwork_palette.rs"]
mod artwork_palette;

pub use artwork_palette::ArtworkPalette;

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtworkCandidate {
    pub provider: String,
    pub url: String,
    pub width: u32,
    pub height: u32,
    pub colors: Vec<String>,
}

impl ArtworkCandidate {
    fn pixel_count(&self) -> u64 {
        u64::from(self.width) * u64::from(self.height)
    }
}

pub fn highest_resolution(
    source: ArtworkCandidate,
    alternatives: impl IntoIterator<Item = ArtworkCandidate>,
) -> ArtworkCandidate {
    alternatives.into_iter().fold(source, |best, candidate| {
        if candidate.pixel_count() > best.pixel_count() {
            candidate
        } else {
            best
        }
    })
}

/// UPC-A, EAN-13, and GTIN-14 encode the same release with different numbers
/// of leading zeroes on different services. Nothing except that padding is
/// normalized: a title/artist similarity is never enough to cross providers.
pub fn normalized_upc(value: &str) -> Option<String> {
    let digits = value.trim();
    if !(8..=14).contains(&digits.len()) || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }

    let normalized = digits.trim_start_matches('0');
    (!normalized.is_empty()).then(|| normalized.to_owned())
}

pub fn same_release_upc(left: &str, right: &str) -> bool {
    normalized_upc(left)
        .zip(normalized_upc(right))
        .is_some_and(|(left, right)| left == right)
}

pub fn qobuz_max_artwork_url(url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(url).ok()?;
    if parsed.scheme() != "https" || parsed.host_str() != Some("static.qobuz.com") {
        return None;
    }

    let filename_start = url.rfind('/')? + 1;
    let filename = &url[filename_start..];
    let variant_start = filename.rfind('_')?;
    let extension_start = filename[variant_start..].find('.')? + variant_start;
    let extension = &filename[extension_start..];

    Some(format!(
        "{}{}_max{}",
        &url[..filename_start],
        &filename[..variant_start],
        extension
    ))
}

pub fn trusted_artwork_url(provider: &str, url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    if parsed.scheme() != "https" {
        return false;
    }

    matches!(
        (provider, parsed.host_str()),
        ("tidal", Some("resources.tidal.com"))
            | ("qobuz", Some("static.qobuz.com"))
            | ("spotify", Some("i.scdn.co" | "mosaic.scdn.co"))
    ) || (provider == "spotify" && parsed.host_str().is_some_and(|host| host.ends_with(".spotifycdn.com")))
}

pub fn image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    png_dimensions(bytes).or_else(|| jpeg_dimensions(bytes))
}

#[cfg(test)]
fn dominant_colors(bytes: &[u8]) -> Option<Vec<String>> {
    dominant_palette(bytes).map(|palette| palette.colors)
}

pub fn dominant_palette(bytes: &[u8]) -> Option<ArtworkPalette> {
    artwork_palette::dominant_palette(image::load_from_memory(bytes).ok()?)
}

fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 24 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" || &bytes[12..16] != b"IHDR" {
        return None;
    }

    Some((
        u32::from_be_bytes(bytes[16..20].try_into().ok()?),
        u32::from_be_bytes(bytes[20..24].try_into().ok()?),
    ))
}

fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 4 || bytes[..2] != [0xff, 0xd8] {
        return None;
    }

    let mut index = 2;
    while index + 3 < bytes.len() {
        if bytes[index] != 0xff {
            index += 1;
            continue;
        }
        while index < bytes.len() && bytes[index] == 0xff {
            index += 1;
        }
        let marker = *bytes.get(index)?;
        index += 1;

        if marker == 0xd8 || marker == 0x01 {
            continue;
        }
        if marker == 0xd9 || marker == 0xda {
            break;
        }

        let length = u16::from_be_bytes([*bytes.get(index)?, *bytes.get(index + 1)?]) as usize;
        if length < 2 || index + length > bytes.len() {
            return None;
        }

        if matches!(
            marker,
            0xc0 | 0xc1
                | 0xc2
                | 0xc3
                | 0xc5
                | 0xc6
                | 0xc7
                | 0xc9
                | 0xca
                | 0xcb
                | 0xcd
                | 0xce
                | 0xcf
        ) && length >= 7
        {
            let height = u16::from_be_bytes([bytes[index + 3], bytes[index + 4]]);
            let width = u16::from_be_bytes([bytes[index + 5], bytes[index + 6]]);
            return Some((u32::from(width), u32::from(height)));
        }

        index += length;
    }

    None
}

#[cfg(test)]
mod tests {
    use super::{
        ArtworkCandidate, dominant_colors, dominant_palette, highest_resolution, image_dimensions,
        normalized_upc, qobuz_max_artwork_url, same_release_upc, trusted_artwork_url,
    };

    #[test]
    fn preserves_coverage_and_does_not_duplicate_yellow_influence() {
        let mut image = image::RgbImage::new(64, 64);
        for (x, y, pixel) in image.enumerate_pixels_mut() {
            *pixel = if y < 40 {
                image::Rgb([4, 6, 8])
            } else if x < 56 {
                image::Rgb([30, 90, 150])
            } else {
                image::Rgb([230, 200, 35])
            };
        }
        let mut encoded = std::io::Cursor::new(Vec::new());
        image
            .write_to(&mut encoded, image::ImageFormat::Png)
            .unwrap();
        let palette = dominant_palette(encoded.get_ref()).unwrap();
        assert_eq!(palette.colors.len(), 4);
        for (color, expected) in [
            ("#040608", 0.625),
            ("#1e5a96", 0.328125),
            ("#e6c823", 0.046875),
        ] {
            let share: f32 = palette
                .colors
                .iter()
                .zip(&palette.weights)
                .filter(|(candidate, _)| candidate.as_str() == color)
                .map(|(_, weight)| weight)
                .sum();
            assert!((share - expected).abs() < 0.001, "{color}: {share}");
        }
        assert_eq!(palette.weights[3], 0.0);
        assert!((palette.weights.iter().sum::<f32>() - 1.0).abs() < 0.0001);
    }

    #[test]
    fn every_shade_contributes_to_coverage() {
        let mut image = image::RgbImage::new(64, 64);
        for (x, y, pixel) in image.enumerate_pixels_mut() {
            let shade = (x / 8) as u8 * 25;
            *pixel = image::Rgb([shade, y as u8 * 3, 200 - shade]);
        }
        let mut encoded = std::io::Cursor::new(Vec::new());
        image
            .write_to(&mut encoded, image::ImageFormat::Png)
            .unwrap();
        let palette = dominant_palette(encoded.get_ref()).unwrap();
        assert_eq!(palette.weights.len(), 4);
        assert!((palette.weights.iter().sum::<f32>() - 1.0).abs() < 0.0001);
    }

    #[test]
    fn extracts_four_balanced_artwork_colors() {
        use std::io::Cursor;

        let mut image = image::RgbImage::new(30, 10);
        for (x, _, pixel) in image.enumerate_pixels_mut() {
            *pixel = if x < 15 {
                image::Rgb([210, 40, 30])
            } else if x < 24 {
                image::Rgb([20, 80, 190])
            } else {
                image::Rgb([235, 190, 40])
            };
        }
        let mut encoded = Cursor::new(Vec::new());
        image
            .write_to(&mut encoded, image::ImageFormat::Png)
            .unwrap();

        let colors = dominant_colors(encoded.get_ref()).unwrap();
        assert_eq!(colors.len(), 4);
        let dominant_red = u8::from_str_radix(&colors[0][1..3], 16).unwrap();
        let dominant_green = u8::from_str_radix(&colors[0][3..5], 16).unwrap();
        let dominant_blue = u8::from_str_radix(&colors[0][5..7], 16).unwrap();
        assert!(dominant_red > dominant_green * 3);
        assert!(dominant_red > dominant_blue * 3);
    }

    #[test]
    fn preserves_a_small_but_distinct_accent_color() {
        use std::io::Cursor;

        let mut image = image::RgbImage::new(100, 100);
        for (x, y, pixel) in image.enumerate_pixels_mut() {
            let index = y * 100 + x;
            *pixel = if index < 6_000 {
                image::Rgb([25, 145, 55])
            } else if index < 9_500 {
                image::Rgb([8, 10, 8])
            } else {
                image::Rgb([225, 30, 35])
            };
        }
        let mut encoded = Cursor::new(Vec::new());
        image
            .write_to(&mut encoded, image::ImageFormat::Png)
            .unwrap();

        let colors = dominant_colors(encoded.get_ref()).unwrap();
        assert_eq!(colors.len(), 4);
        assert!(colors.iter().any(|accent| {
            let red = u8::from_str_radix(&accent[1..3], 16).unwrap();
            let green = u8::from_str_radix(&accent[3..5], 16).unwrap();
            let blue = u8::from_str_radix(&accent[5..7], 16).unwrap();
            red > 180 && red > green * 3 && red > blue * 3
        }));
    }

    #[test]
    fn preserves_multiple_color_families_in_neutral_heavy_artwork() {
        use std::io::Cursor;

        let mut image = image::RgbImage::new(100, 100);
        for (x, y, pixel) in image.enumerate_pixels_mut() {
            let index = y * 100 + x;
            *pixel = if index < 5_000 {
                image::Rgb([240, 237, 232])
            } else if index < 7_000 {
                image::Rgb([160, 159, 154])
            } else if index < 8_700 {
                image::Rgb([125, 88, 65])
            } else {
                image::Rgb([120, 175, 190])
            };
        }
        let mut encoded = Cursor::new(Vec::new());
        image
            .write_to(&mut encoded, image::ImageFormat::Png)
            .unwrap();

        let colors = dominant_colors(encoded.get_ref()).unwrap();
        assert_eq!(colors.len(), 4);
        assert!(colors.iter().any(|color| {
            let red = u8::from_str_radix(&color[1..3], 16).unwrap();
            let blue = u8::from_str_radix(&color[5..7], 16).unwrap();
            u16::from(blue) > u16::from(red) + 30
        }));
        assert!(colors.iter().any(|color| {
            let red = u8::from_str_radix(&color[1..3], 16).unwrap();
            let blue = u8::from_str_radix(&color[5..7], 16).unwrap();
            u16::from(red) > u16::from(blue) + 30
        }));
    }

    #[test]
    fn keeps_a_fourth_major_accent_family() {
        use std::io::Cursor;

        let mut image = image::RgbImage::new(100, 100);
        for (x, y, pixel) in image.enumerate_pixels_mut() {
            let index = y * 100 + x;
            *pixel = if index < 5_000 {
                image::Rgb([125, 178, 184])
            } else if index < 7_000 {
                image::Rgb([116, 136, 137])
            } else if index < 8_500 {
                image::Rgb([232, 214, 36])
            } else {
                image::Rgb([233, 138, 173])
            };
        }
        let mut encoded = Cursor::new(Vec::new());
        image
            .write_to(&mut encoded, image::ImageFormat::Png)
            .unwrap();

        let colors = dominant_colors(encoded.get_ref()).unwrap();
        assert_eq!(colors.len(), 4);
        assert!(colors.iter().any(|color| {
            let red = u8::from_str_radix(&color[1..3], 16).unwrap();
            let green = u8::from_str_radix(&color[3..5], 16).unwrap();
            let blue = u8::from_str_radix(&color[5..7], 16).unwrap();
            red > 200 && blue > 140 && green < 170
        }));
    }

    #[test]
    fn matches_only_equivalent_gtin_padding() {
        assert!(same_release_upc("00724384559953", "724384559953"));
        assert!(!same_release_upc("00724384559953", "724384559954"));
        assert!(!same_release_upc("not-a-upc", "not-a-upc"));
        assert_eq!(
            normalized_upc(" 00724384559953 ").as_deref(),
            Some("724384559953")
        );
        assert_eq!(normalized_upc("00000000"), None);
    }

    #[test]
    fn requests_qobuz_max_without_changing_the_release_path() {
        assert_eq!(
            qobuz_max_artwork_url(
                "https://static.qobuz.com/images/covers/32/24/0634904032432_600.jpg"
            )
            .as_deref(),
            Some("https://static.qobuz.com/images/covers/32/24/0634904032432_max.jpg")
        );
        assert!(qobuz_max_artwork_url("https://example.com/cover_600.jpg").is_none());
    }

    #[test]
    fn accepts_only_known_provider_cdns() {
        assert!(trusted_artwork_url(
            "tidal",
            "https://resources.tidal.com/images/id/1280x1280.jpg"
        ));
        assert!(!trusted_artwork_url(
            "tidal",
            "https://static.qobuz.com/images/covers/id_600.jpg"
        ));
        assert!(!trusted_artwork_url("tidal", "http://127.0.0.1/private"));
    }

    #[test]
    fn selects_by_verified_pixel_count() {
        let source = ArtworkCandidate {
            provider: "tidal".into(),
            url: "tidal.jpg".into(),
            width: 1280,
            height: 1280,
            colors: Vec::new(),
        };
        let qobuz = ArtworkCandidate {
            provider: "qobuz".into(),
            url: "qobuz.jpg".into(),
            width: 4000,
            height: 4000,
            colors: Vec::new(),
        };

        assert_eq!(highest_resolution(source, [qobuz.clone()]), qobuz);
    }

    #[test]
    fn keeps_the_source_when_an_alternative_is_not_larger() {
        let source = ArtworkCandidate {
            provider: "tidal".into(),
            url: "tidal.jpg".into(),
            width: 1280,
            height: 1280,
            colors: Vec::new(),
        };
        let smaller = ArtworkCandidate {
            provider: "qobuz".into(),
            url: "qobuz.jpg".into(),
            width: 600,
            height: 600,
            colors: Vec::new(),
        };

        assert_eq!(highest_resolution(source.clone(), [smaller]), source);
    }

    #[test]
    fn reads_png_and_jpeg_dimensions() {
        let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        png.extend_from_slice(&4000_u32.to_be_bytes());
        png.extend_from_slice(&3000_u32.to_be_bytes());
        assert_eq!(image_dimensions(&png), Some((4000, 3000)));

        let jpeg = [
            0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x0f,
            0xa0, 0x0f, 0xa0, 0x03, 0x01, 0x11, 0x00,
        ];
        assert_eq!(image_dimensions(&jpeg), Some((4000, 4000)));
    }
}
