//! A provider's name in routes, saved files and track IDs, like the `qobuz` in `qobuz:123`.
use serde::{Deserialize, Deserializer, Serialize, Serializer, de::Error as _};
use std::{fmt, str::FromStr};

const MAX: usize = 31;

/// Copied everywhere a track goes, so the text is stored inline.
#[derive(Clone, Copy, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct ProviderId {
    bytes: [u8; MAX],
    length: u8,
}

impl ProviderId {
    /// For a plugin's own constant; an invalid name fails to compile there.
    pub const fn from_static(name: &str) -> Self {
        match Self::parse(name.as_bytes()) {
            Some(id) => id,
            None => panic!("provider IDs are 1 to 31 characters of a-z, 0-9 and '-', starting with a letter"),
        }
    }

    const fn parse(name: &[u8]) -> Option<Self> {
        if name.is_empty() || name.len() > MAX || !name[0].is_ascii_lowercase() {
            return None;
        }
        let mut bytes = [0; MAX];
        let mut index = 0;
        while index < name.len() {
            if !(name[index].is_ascii_lowercase() || name[index].is_ascii_digit() || name[index] == b'-') {
                return None;
            }
            bytes[index] = name[index];
            index += 1;
        }
        // Local files are the server's own.
        if matches!(name, b"local") {
            return None;
        }
        Some(Self { bytes, length: name.len() as u8 })
    }

    pub fn as_str(&self) -> &str {
        std::str::from_utf8(&self.bytes[..usize::from(self.length)]).expect("checked ASCII")
    }
}

impl FromStr for ProviderId {
    type Err = &'static str;
    fn from_str(name: &str) -> Result<Self, Self::Err> {
        Self::parse(name.as_bytes()).ok_or("Invalid music provider ID")
    }
}

impl fmt::Display for ProviderId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl fmt::Debug for ProviderId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl Serialize for ProviderId {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for ProviderId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        std::borrow::Cow::<str>::deserialize(deserializer)?.parse().map_err(D::Error::custom)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_keep_their_saved_text_and_refuse_anything_that_could_be_a_path() {
        let id: ProviderId = serde_json::from_str("\"qobuz\"").unwrap();
        assert_eq!(id, ProviderId::from_static("qobuz"));
        assert_eq!(serde_json::to_string(&id).unwrap(), "\"qobuz\"");
        for bad in ["", "local", "../x", "a/b", "Qobuz", "1a", "a b", &"a".repeat(32)] {
            assert!(bad.parse::<ProviderId>().is_err(), "{bad}");
        }
    }
}
