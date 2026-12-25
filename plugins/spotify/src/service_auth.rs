pub use ambra_provider_api::support::service_auth::{credentials_guard, remove};
pub fn disconnected(_: &str) -> bool {
    ambra_provider_api::support::service_auth::disconnected(crate::SPOTIFY)
}
pub fn set_disconnected(_: &str, disconnected: bool) -> std::io::Result<()> {
    ambra_provider_api::support::service_auth::set_disconnected(crate::SPOTIFY, disconnected)
}
