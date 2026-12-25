//! Pending browser sign-ins belong to one paired device and expire without storing credentials.
use reqwest::Url;
use std::time::{Duration, Instant};

pub struct PendingLogin<T> {
    pub id: String,
    pub owner: Option<String>,
    started: Instant,
    redirect: Url,
    pub login: T,
}

impl<T> PendingLogin<T> {
    pub fn new(login: T, login_url: &str, owner: Option<String>) -> Result<Self, String> {
        let url = Url::parse(login_url).map_err(|_| "Invalid service sign-in URL")?;
        let redirect = url
            .query_pairs()
            .find(|(key, _)| key == "redirect_uri" || key == "redirect_url")
            .and_then(|(_, value)| Url::parse(&value).ok())
            .ok_or("Missing service sign-in redirect")?;
        let mut bytes = [0_u8; 16];
        getrandom::fill(&mut bytes).map_err(|_| "Could not create a sign-in attempt")?;
        Ok(Self {
            id: bytes.iter().map(|byte| format!("{byte:02x}")).collect(),
            owner,
            started: Instant::now(),
            redirect,
            login,
        })
    }

    pub fn check(&self, owner: &Option<String>, attempt_id: Option<&str>) -> Result<(), String> {
        if self.started.elapsed() >= Duration::from_secs(600) {
            return Err("Sign-in expired. Start again".into());
        }
        if &self.owner != owner
            || attempt_id.is_some_and(|id| id != self.id)
            || (owner.is_some() && attempt_id.is_none())
        {
            return Err("This sign-in belongs to another attempt or device".into());
        }
        Ok(())
    }

    pub fn validate_callback(&self, callback: &str) -> Result<(), String> {
        let url = Url::parse(callback).map_err(|_| "Invalid service callback URL")?;
        if self.redirect.scheme() != url.scheme()
            || self.redirect.host_str() != url.host_str()
            || self.redirect.port_or_known_default() != url.port_or_known_default()
            || self.redirect.path() != url.path()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err("This callback is not for the selected service".into());
        }
        if url.query_pairs().any(|(key, _)| key == "error") {
            return Err("Service sign-in was declined".into());
        }
        Ok(())
    }
}

pub fn ensure_available<T>(
    pending: &Option<PendingLogin<T>>,
    owner: &Option<String>,
) -> Result<(), String> {
    if pending.as_ref().is_some_and(|login| {
        login.started.elapsed() < Duration::from_secs(600) && &login.owner != owner
    }) {
        return Err("Another device is signing in to this service. Try again shortly".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn browser_attempts_are_bound_to_device_id_attempt_id_and_callback() {
        let owner = Some("phone".to_owned());
        let pending = PendingLogin::new(
            (),
            "https://www.qobuz.com/signin/oauth?redirect_url=http%3A%2F%2F127.0.0.1%3A8788%2Fqobuz",
            owner.clone(),
        )
        .unwrap();
        assert!(pending.check(&owner, Some(&pending.id)).is_ok());
        assert!(
            pending
                .check(&Some("other".into()), Some(&pending.id))
                .is_err()
        );
        assert!(pending.check(&owner, Some("old-attempt")).is_err());
        assert!(pending.check(&owner, None).is_err());
        assert!(
            pending
                .validate_callback("http://127.0.0.1:8788/qobuz?code_autorisation=x")
                .is_ok()
        );
        assert!(
            pending
                .validate_callback("http://attacker.test/qobuz?code=x")
                .is_err()
        );
    }
    #[test]
    fn expired_attempts_release_the_provider_without_accepting_late_completions() {
        let mut pending = Some(PendingLogin::new((), "https://accounts.spotify.com/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A8898%2Flogin", Some("first".into())).unwrap());
        assert!(ensure_available(&pending, &Some("second".into())).is_err());
        let login = pending.as_mut().unwrap();
        login.started = Instant::now() - Duration::from_secs(601);
        assert!(login.check(&Some("first".into()), Some(&login.id)).is_err());
        assert!(ensure_available(&pending, &Some("second".into())).is_ok());
    }
}
