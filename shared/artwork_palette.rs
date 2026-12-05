use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
pub struct ArtworkPalette {
    pub colors: Vec<String>,
    pub weights: Vec<f32>,
    /// Shared display-sRGB boundary samples, so every client uses identical cover contrast.
    #[serde(default, rename = "edgeColors", skip_serializing_if = "Vec::is_empty")]
    pub edge_colors: Vec<f32>,
}

/// How far (in `color_distance`, square-rooted) a shade may be from a palette color and still count toward its coverage.
const REPRESENTED_DISTANCE: f32 = 150.0;

pub fn dominant_palette(image: image::DynamicImage) -> Option<ArtworkPalette> {
    const CANDIDATE_COLORS: usize = 8;

    let image = image.thumbnail(64, 64).to_rgb8();
    let pixels = image
        .pixels()
        .map(|pixel| [pixel[0] as f32, pixel[1] as f32, pixel[2] as f32])
        .collect::<Vec<_>>();
    if pixels.is_empty() {
        return None;
    }

    let mut edge_colors = Vec::with_capacity(96);
    for zone in 0..8 {
        let along_x = (2 * zone + 1) * image.width() / 16;
        let along_y = (2 * zone + 1) * image.height() / 16;
        for (x, y) in [
            (along_x, 0),
            (image.width() - 1, along_y),
            (along_x, image.height() - 1),
            (0, along_y),
        ] {
            edge_colors.extend(
                image
                    .get_pixel(x, y)
                    .0
                    .map(|channel| f32::from(channel) / 255.0),
            );
        }
    }

    let average = pixels.iter().fold([0.0_f32; 3], |mut sum, pixel| {
        for channel in 0..3 {
            sum[channel] += pixel[channel];
        }
        sum
    });
    let mut centroids = vec![average.map(|channel| channel / pixels.len() as f32)];
    while centroids.len() < CANDIDATE_COLORS {
        let next = pixels.iter().copied().max_by(|left, right| {
            nearest_color_distance(*left, &centroids)
                .total_cmp(&nearest_color_distance(*right, &centroids))
        })?;
        centroids.push(next);
    }

    let mut assignments = vec![0_usize; pixels.len()];
    for _ in 0..8 {
        for (index, pixel) in pixels.iter().enumerate() {
            assignments[index] = centroids
                .iter()
                .enumerate()
                .min_by(|(_, left), (_, right)| {
                    color_distance(*pixel, **left).total_cmp(&color_distance(*pixel, **right))
                })
                .map(|(index, _)| index)
                .unwrap_or(0);
        }

        let mut sums = [[0.0_f32; 3]; CANDIDATE_COLORS];
        let mut counts = [0_u32; CANDIDATE_COLORS];
        for (pixel, cluster) in pixels.iter().zip(&assignments) {
            for channel in 0..3 {
                sums[*cluster][channel] += pixel[channel];
            }
            counts[*cluster] += 1;
        }
        for cluster in 0..CANDIDATE_COLORS {
            if counts[cluster] > 0 {
                for channel in 0..3 {
                    centroids[cluster][channel] = sums[cluster][channel] / counts[cluster] as f32;
                }
            }
        }
    }

    let mut candidates = centroids
        .into_iter()
        .enumerate()
        .filter_map(|(cluster, color)| {
            let count = assignments
                .iter()
                .filter(|assignment| **assignment == cluster)
                .count();
            (count > 0).then_some(ColorCluster { count, color })
        })
        .collect::<Vec<_>>();
    candidates.sort_by(|left, right| right.count.cmp(&left.count));

    let mut selected = vec![candidates.remove(0)];
    if !candidates.is_empty() {
        let second = balanced_cluster_index(&candidates, &selected);
        selected.push(candidates.remove(second));
    }

    while selected.len() < 4 && !candidates.is_empty() {
        let minimum_accent_pixels = ((pixels.len() as f32 * 0.005).ceil() as usize).max(2);
        let significant = candidates
            .iter()
            .enumerate()
            .filter(|(_, cluster)| cluster.count >= minimum_accent_pixels)
            .collect::<Vec<_>>();
        let accent = significant
            .into_iter()
            .max_by(|(_, left), (_, right)| {
                accent_score(left, &selected, pixels.len()).total_cmp(&accent_score(
                    right,
                    &selected,
                    pixels.len(),
                ))
            })
            .map(|(index, _)| index)
            .unwrap_or(0);
        selected.push(candidates.remove(accent));
    }

    // Each sampled shade counts toward the nearest selected color it resembles. Shades
    // none of them resemble (often greys and whites beside a few strong accents) are
    // left out rather than inflating whichever accent happens to be least far away.
    let mut counts = vec![0_usize; selected.len()];
    for pixel in &pixels {
        let (nearest, distance) = selected
            .iter()
            .map(|cluster| color_distance(*pixel, cluster.color))
            .enumerate()
            .min_by(|(_, left), (_, right)| left.total_cmp(right))?;
        if distance.sqrt() <= REPRESENTED_DISTANCE {
            counts[nearest] += 1;
        }
    }
    let represented = counts.iter().sum::<usize>().max(1);
    while selected.len() < 4 {
        selected.push(*selected.last()?);
        counts.push(0);
    }

    Some(ArtworkPalette {
        edge_colors,
        colors: selected
            .into_iter()
            .map(|cluster| {
                let color = cluster.color;
                format!(
                    "#{:02x}{:02x}{:02x}",
                    color[0].round().clamp(0.0, 255.0) as u8,
                    color[1].round().clamp(0.0, 255.0) as u8,
                    color[2].round().clamp(0.0, 255.0) as u8,
                )
            })
            .collect(),
        weights: counts
            .into_iter()
            .map(|count| count as f32 / represented as f32)
            .collect(),
    })
}

#[derive(Clone, Copy)]
struct ColorCluster {
    count: usize,
    color: [f32; 3],
}

fn balanced_cluster_index(candidates: &[ColorCluster], selected: &[ColorCluster]) -> usize {
    let total = candidates
        .iter()
        .map(|cluster| cluster.count)
        .sum::<usize>()
        + selected.iter().map(|cluster| cluster.count).sum::<usize>();
    candidates
        .iter()
        .enumerate()
        .max_by(|(_, left), (_, right)| {
            let cluster_score = |cluster: &ColorCluster| {
                let frequency = (cluster.count as f32 / total as f32).powf(0.75);
                let distance = normalized_nearest_distance(cluster.color, selected);
                let chroma = color_chroma(cluster.color);
                frequency * (0.35 + 0.35 * distance + 0.3 * chroma)
            };
            cluster_score(left).total_cmp(&cluster_score(right))
        })
        .map(|(index, _)| index)
        .unwrap_or(0)
}

fn accent_score(cluster: &ColorCluster, selected: &[ColorCluster], total: usize) -> f32 {
    let frequency = (cluster.count as f32 / total as f32).powf(0.25);
    let diversity = normalized_nearest_distance(cluster.color, selected);
    let hue_diversity = normalized_nearest_chromatic_distance(cluster.color, selected);
    let chroma = color_chroma(cluster.color);
    frequency * (diversity * 0.25 + hue_diversity * 0.6 + chroma * 0.15).powi(2)
}

fn color_chroma(color: [f32; 3]) -> f32 {
    let maximum = color.into_iter().fold(0.0_f32, f32::max);
    let minimum = color.into_iter().fold(255.0_f32, f32::min);
    (maximum - minimum) / 255.0
}

fn normalized_nearest_distance(color: [f32; 3], selected: &[ColorCluster]) -> f32 {
    (selected
        .iter()
        .map(|cluster| color_distance(color, cluster.color))
        .fold(f32::INFINITY, f32::min)
        .sqrt()
        / 765.0)
        .clamp(0.0, 1.0)
}

fn normalized_nearest_chromatic_distance(color: [f32; 3], selected: &[ColorCluster]) -> f32 {
    let chromaticity = color_chromaticity(color);
    selected
        .iter()
        .map(|cluster| {
            let selected_chromaticity = color_chromaticity(cluster.color);
            chromaticity
                .iter()
                .zip(selected_chromaticity)
                .map(|(left, right)| (left - right).powi(2))
                .sum::<f32>()
                .sqrt()
                / (255.0 * 2.0_f32.sqrt())
        })
        .fold(f32::INFINITY, f32::min)
        .clamp(0.0, 1.0)
}

fn color_chromaticity(color: [f32; 3]) -> [f32; 3] {
    let average = (color[0] + color[1] + color[2]) / 3.0;
    color.map(|channel| channel - average)
}

fn nearest_color_distance(color: [f32; 3], centroids: &[[f32; 3]]) -> f32 {
    centroids
        .iter()
        .map(|centroid| color_distance(color, *centroid))
        .fold(f32::INFINITY, f32::min)
}

fn color_distance(left: [f32; 3], right: [f32; 3]) -> f32 {
    let red_mean = (left[0] + right[0]) * 0.5;
    let red = left[0] - right[0];
    let green = left[1] - right[1];
    let blue = left[2] - right[2];
    (2.0 + red_mean / 256.0) * red * red
        + 4.0 * green * green
        + (2.0 + (255.0 - red_mean) / 256.0) * blue * blue
}
