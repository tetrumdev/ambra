//! Release barcodes, compared across services.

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
