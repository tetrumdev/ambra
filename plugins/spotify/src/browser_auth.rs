//! Sign-in with Spotify in the listener's browser (PKCE), without storing anything until it completes.
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::Url;
use sha2::{Digest, Sha256};
use std::io;

pub fn random_secret() -> Result<String, io::Error> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).map_err(io::Error::other)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

pub struct SpotifyLogin {
    verifier: String,
    state: String,
    pub client_id: String,
    pub redirect: String,
}

impl SpotifyLogin {
    pub fn new(client_id: String, port: u16) -> Result<(Self, String), io::Error> {
        let verifier = random_secret()?;
        let state = random_secret()?;
        let redirect = format!("http://127.0.0.1:{port}/login");
        let mut url = Url::parse("https://accounts.spotify.com/authorize").unwrap();
        url.query_pairs_mut().extend_pairs([
            ("client_id", client_id.as_str()),
            ("redirect_uri", redirect.as_str()),
            ("response_type", "code"),
            // Covers: changing a playlist's picture goes through Spotify's Web API, which asks for these.
            ("scope", "streaming user-read-private ugc-image-upload playlist-modify-public playlist-modify-private"),
            ("state", state.as_str()),
            ("code_challenge_method", "S256"),
            (
                "code_challenge",
                URL_SAFE_NO_PAD
                    .encode(Sha256::digest(verifier.as_bytes()))
                    .as_str(),
            ),
        ]);
        Ok((
            Self {
                verifier,
                state,
                client_id,
                redirect,
            },
            url.to_string(),
        ))
    }

    pub fn exchange_fields(&self, callback: &str) -> Result<Vec<(&str, String)>, io::Error> {
        let url = Url::parse(callback).map_err(|_| io::Error::other("Invalid Spotify callback"))?;
        let pairs = url.query_pairs().collect::<Vec<_>>();
        let unique = |name: &str| {
            let values = pairs
                .iter()
                .filter(|(key, _)| key == name)
                .collect::<Vec<_>>();
            (values.len() == 1).then(|| values[0].1.to_string())
        };
        if unique("state").as_deref() != Some(&self.state) {
            return Err(io::Error::other("Spotify sign-in state did not match"));
        }
        let code = unique("code")
            .filter(|code| !code.is_empty())
            .ok_or_else(|| io::Error::other("Spotify returned no authorization code"))?;
        Ok(vec![
            ("grant_type", "authorization_code".into()),
            ("client_id", self.client_id.clone()),
            ("redirect_uri", self.redirect.clone()),
            ("code_verifier", self.verifier.clone()),
            ("code", code),
        ])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn spotify_pkce_and_state_are_fresh_and_validated_without_logging_codes() {
        let (login, url) = SpotifyLogin::new("client".into(), 8898).unwrap();
        let parsed = Url::parse(&url).unwrap();
        let state = parsed
            .query_pairs()
            .find(|(key, _)| key == "state")
            .unwrap()
            .1
            .into_owned();
        let fields = login
            .exchange_fields(&format!(
                "http://127.0.0.1:8898/login?code=test&state={state}"
            ))
            .unwrap();
        assert_eq!(
            fields
                .iter()
                .find(|(key, _)| *key == "code_verifier")
                .unwrap()
                .1,
            login.verifier
        );
        assert!(
            login
                .exchange_fields("http://127.0.0.1:8898/login?code=test&state=wrong")
                .is_err()
        );
        assert!(
            login
                .exchange_fields(&format!(
                    "http://127.0.0.1:8898/login?code=test&state={state}&state={state}"
                ))
                .is_err()
        );
        assert_ne!(url, SpotifyLogin::new("client".into(), 8898).unwrap().1);
    }
}
