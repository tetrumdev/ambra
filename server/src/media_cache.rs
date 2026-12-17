use bytes::Bytes;
use std::{collections::HashMap, sync::Arc};

const MEDIA_CACHE_LIMIT_BYTES: usize = 128 * 1024 * 1024;

// Slot zero is the list head. Its next link is the oldest segment and
// its previous link the newest, even when both links point back to zero.
#[derive(Default)]
struct Slot {
    key: Option<Arc<str>>,
    previous: usize,
    next: usize,
}

pub(crate) struct MediaCache {
    entries: HashMap<Arc<str>, (Bytes, usize)>,
    order: Vec<Slot>,
    free: Vec<usize>,
    size_bytes: usize,
    limit_bytes: usize,
}

impl Default for MediaCache {
    fn default() -> Self {
        Self {
            entries: HashMap::new(),
            order: vec![Slot::default()],
            free: Vec::new(),
            size_bytes: 0,
            limit_bytes: MEDIA_CACHE_LIMIT_BYTES,
        }
    }
}

impl MediaCache {
    fn unlink(&mut self, index: usize) {
        let Slot { previous, next, .. } = self.order[index];
        self.order[previous].next = next;
        self.order[next].previous = previous;
    }

    fn append(&mut self, index: usize) {
        let last = self.order[0].previous;
        self.order[last].next = index;
        self.order[index].previous = last;
        self.order[index].next = 0;
        self.order[0].previous = index;
    }

    pub(crate) fn get(&mut self, key: &str) -> Option<Bytes> {
        let (bytes, index) = self.entries.get(key)?.clone();
        if index != self.order[0].previous {
            self.unlink(index);
            self.append(index);
        }
        Some(bytes)
    }

    pub(crate) fn insert(&mut self, key: String, bytes: Bytes) {
        if bytes.len() > self.limit_bytes || self.entries.contains_key(key.as_str()) {
            return;
        }
        while self.size_bytes > self.limit_bytes - bytes.len() {
            let oldest = self.order[0].next;
            self.unlink(oldest);
            let key = self.order[oldest].key.take().expect("linked segment");
            let (removed, _) = self.entries.remove(&key).expect("cached segment");
            self.size_bytes -= removed.len();
            self.free.push(oldest);
        }
        let index = self.free.pop().unwrap_or_else(|| {
            self.order.push(Slot::default());
            self.order.len() - 1
        });
        self.size_bytes += bytes.len();
        let key: Arc<str> = key.into();
        self.order[index].key = Some(key.clone());
        self.append(index);
        self.entries.insert(key, (bytes, index));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recently_replayed_audio_survives_eviction() {
        let mut cache = MediaCache {
            limit_bytes: 6,
            ..MediaCache::default()
        };
        cache.insert("first".into(), Bytes::from_static(b"123"));
        cache.insert("second".into(), Bytes::from_static(b"456"));
        assert!(cache.get("first").is_some());
        cache.insert("third".into(), Bytes::from_static(b"789"));
        assert!(cache.get("first").is_some());
        assert!(cache.get("second").is_none());
        assert_eq!(cache.size_bytes, 6);
        cache.insert("oversized".into(), Bytes::from_static(b"1234567"));
        assert_eq!(cache.size_bytes, 6);
    }
}
