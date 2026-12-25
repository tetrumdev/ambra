//! HTTP byte ranges, read the same way by the server and by plugins.
use crate::{Error, ErrorCode, Result};

/// The first and last byte a `Range` header asks for in `total` bytes, and whether it is partial.
pub fn requested(header: Option<&str>, total: u64) -> Result<(u64, u64, bool)> {
    let refused = || Error::new(ErrorCode::RangeNotSatisfiable, format!("bytes */{total}"));
    if total == 0 {
        return Err(refused());
    }
    let Some(header) = header else { return Ok((0, total - 1, false)) };
    let range = header.strip_prefix("bytes=").filter(|range| !range.contains(',')).ok_or_else(refused)?;
    let (start, end) = range.split_once('-').ok_or_else(refused)?;
    let (start, last) = if start.is_empty() {
        let suffix = end.parse::<u64>().ok().filter(|length| *length > 0).ok_or_else(refused)?;
        (total.saturating_sub(suffix), total - 1)
    } else {
        let start = start.parse::<u64>().map_err(|_| refused())?;
        let last = if end.is_empty() { total - 1 } else { end.parse::<u64>().map_err(|_| refused())?.min(total - 1) };
        (start, last)
    };
    if start >= total || last < start {
        return Err(refused());
    }
    Ok((start, last, true))
}

#[cfg(test)]
mod tests {
    use super::requested;

    #[test]
    fn ranges_are_clamped_or_refused() {
        assert_eq!(requested(None, 10).unwrap(), (0, 9, false));
        assert_eq!(requested(Some("bytes=2-4"), 10).unwrap(), (2, 4, true));
        assert_eq!(requested(Some("bytes=2-"), 10).unwrap(), (2, 9, true));
        assert_eq!(requested(Some("bytes=-3"), 10).unwrap(), (7, 9, true));
        assert_eq!(requested(Some("bytes=-30"), 10).unwrap(), (0, 9, true));
        assert_eq!(requested(Some("bytes=2-99"), 10).unwrap(), (2, 9, true));
        for bad in ["bytes=10-", "bytes=5-2", "bytes=-0", "bytes=1-2,4-5", "items=0-1", "bytes=x-"] {
            assert!(requested(Some(bad), 10).is_err(), "{bad}");
        }
        assert!(requested(None, 0).is_err());
    }
}
