use std::time::Duration;

use ambra_connect_discovery::{Receiver, Speaker};

#[tauri::command]
pub async fn scan_spotify_receivers() -> Vec<Speaker> {
    // Return only display names and Connect identities over IPC.
    let mut receivers = Vec::new();
    let _ = tokio::time::timeout(
        Duration::from_secs(4),
        ambra_connect_discovery::discover(|update| receivers = update),
    )
    .await;
    receivers.iter().flat_map(Receiver::speakers).collect()
}
