//! Optional Spotify Developer app grant for the account Web API. The audio
//! and catalog sessions keep their existing credentials.
use super::*;

const WEB_SCOPES: &[&str] = &[
    "user-read-private",
    "user-read-playback-state",
    "user-modify-playback-state",
];
pub(crate) const FILE: &str = "spotify/connect-web.json";

#[derive(Deserialize, Serialize)]
struct Saved {
    account: String,
    client_id: String,
    refresh_token: String,
}

pub(super) struct Grant {
    saved: Saved,
    token: Option<OAuthToken>,
}

impl Grant {
    pub(super) fn load(account: &str) -> Option<Self> {
        let saved: Saved =
            serde_json::from_slice(&fs::read(crate::storage::config_path(FILE)).ok()?).ok()?;
        (saved.account == account && !saved.refresh_token.is_empty())
            .then_some(Self { saved, token: None })
    }

    fn save(&self) -> ProviderResult<()> {
        let path = crate::storage::config_path(FILE);
        crate::server_config::write_private(&path, &serde_json::to_vec(&self.saved)?)
            .map_err(|error| io::Error::other(error).into())
    }
}

impl SpotifyProvider {
    pub async fn authorize_connect_web(&self, client_id: String) -> ProviderResult<()> {
        if client_id.len() != 32 || !client_id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(io::Error::other(
                "Enter the Spotify Developer app's 32-character client ID",
            )
            .into());
        }
        let port = env::var("AMBRA_SPOTIFY_OAUTH_PORT")
            .ok()
            .and_then(|value| value.parse::<u16>().ok())
            .filter(|port| *port > 0)
            .unwrap_or(DEFAULT_OAUTH_PORT);
        let redirect = format!("http://127.0.0.1:{port}/login");
        let client = OAuthClientBuilder::new(&client_id, &redirect, WEB_SCOPES.to_vec())
            .open_in_browser()
            .with_custom_message("Spotify Connect authorization received. Return to Ambra.")
            .build()?;
        let token = tokio::task::spawn_blocking(move || client.get_access_token()).await??;
        let response = self
            .spotify_web_request(reqwest::Method::GET, "/me")
            .bearer_auth(&token.access_token)
            .send()
            .await
            .map_err(reqwest::Error::without_url)?;
        if !response.status().is_success() {
            return Err(io::Error::other(
                "Spotify did not grant this developer app access to the account",
            )
            .into());
        }
        #[derive(Deserialize)]
        struct Account {
            id: String,
        }
        let account: Account = response.json().await.map_err(reqwest::Error::without_url)?;
        if account.id != self.account_id() {
            return Err(io::Error::other(
                "Authorize the Spotify account already connected to Ambra Server",
            )
            .into());
        }
        let mut web = self.connect_web_auth.lock().await;
        let _guard = crate::service_auth::credentials_guard();
        if crate::service_auth::disconnected("spotify") || !self.is_connected() {
            return Err(io::Error::other("Spotify sign-in changed during authorization").into());
        }
        if token.refresh_token.is_empty() {
            return Err(io::Error::other("Spotify did not issue a Web API refresh token").into());
        }
        let grant = Grant {
            saved: Saved {
                account: account.id,
                client_id,
                refresh_token: token.refresh_token.clone(),
            },
            token: Some(token),
        };
        grant.save()?;
        *web = Some(grant);
        Ok(())
    }

    pub(crate) async fn connect_web_token(&self, rejected: Option<&str>) -> ProviderResult<String> {
        let mut web = self.connect_web_auth.lock().await;
        let Some(grant) = web.as_mut() else {
            drop(web);
            return self.access_token(rejected).await;
        };
        if let Some(token) = &grant.token
            && token.expires_at.saturating_duration_since(Instant::now()) > OAUTH_REFRESH_MARGIN
            && rejected != Some(token.access_token.as_str())
        {
            return Ok(token.access_token.clone());
        }
        let token = refresh_oauth_token(
            &self.http_client,
            OAUTH_TOKEN_ENDPOINT,
            &grant.saved.client_id,
            &grant.saved.refresh_token,
        )
        .await?;
        let _guard = crate::service_auth::credentials_guard();
        if !self.is_connected() || crate::service_auth::disconnected("spotify") {
            return Err(io::Error::other("Spotify sign-in changed").into());
        }
        if token.refresh_token != grant.saved.refresh_token {
            grant.saved.refresh_token.clone_from(&token.refresh_token);
            grant.save()?;
        }
        let access = token.access_token.clone();
        grant.token = Some(token);
        Ok(access)
    }
}
