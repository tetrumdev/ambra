use std::time::Duration;

use ambra_connect_discovery::{Receiver, Speaker};

#[tauri::command]
pub async fn scan_spotify_receivers() -> Result<Vec<Speaker>, String> {
    // Return only display names and Connect identities over IPC.
    let mut receivers = Vec::new();
    let scan = tokio::time::timeout(
        Duration::from_secs(4),
        ambra_connect_discovery::discover(|update| receivers = update),
    )
    .await;
    if let Ok(result) = scan {
        result.map_err(|error| error.to_string())?;
    }
    Ok(receivers.iter().flat_map(Receiver::speakers).collect())
}
