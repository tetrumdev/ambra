use std::{
    collections::BTreeMap,
    net::{SocketAddr, SocketAddrV6},
    time::Duration,
};

use futures_util::{StreamExt, stream::FuturesUnordered};
use mdns_sd::{ResolvedService, ScopedIp, ServiceDaemon, ServiceEvent};
use serde::Deserialize;

const SERVICE_TYPE: &str = "_spotify-connect._tcp.local.";
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const REFRESH_INTERVAL: Duration = Duration::from_secs(60);
const MAX_INFO_BYTES: usize = 64 * 1024;

pub(super) struct Speaker {
    pub id: String,
    pub name: String,
    pub alias_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceInfo {
    status: u32,
    #[serde(rename = "deviceID")]
    device_id: String,
    remote_name: Option<String>,
    aliases: Option<Vec<Alias>>,
}

#[derive(Deserialize)]
struct Alias {
    id: String,
    name: String,
}

impl DeviceInfo {
    fn speakers(&self) -> Vec<Speaker> {
        if self.status != 101 || !super::valid_device_id(&self.device_id) {
            return Vec::new();
        }
        let mut speakers: Vec<_> = self
            .aliases
            .as_deref()
            .unwrap_or_default()
            .iter()
            .filter(|alias| super::valid_device_id(&alias.id) && !alias.name.trim().is_empty())
            .map(|alias| Speaker {
                id: self.device_id.clone(),
                name: alias.name.trim().to_owned(),
                alias_id: Some(alias.id.clone()),
            })
            .collect();
        if speakers.is_empty()
            && let Some(name) = self
                .remote_name
                .as_deref()
                .map(str::trim)
                .filter(|name| !name.is_empty())
        {
            speakers.push(Speaker {
                id: self.device_id.clone(),
                name: name.to_owned(),
                alias_id: None,
            });
        }
        speakers
    }
}

struct Browser(ServiceDaemon);

impl Drop for Browser {
    fn drop(&mut self) {
        let _ = self.0.shutdown();
    }
}

pub(super) async fn discover(mut update: impl FnMut(Vec<Speaker>)) -> super::ProviderResult<()> {
    let browser = Browser(ServiceDaemon::new()?);
    let events = browser.0.browse(SERVICE_TYPE)?;
    let mut services = BTreeMap::new();
    let mut refresh = tokio::time::interval_at(
        tokio::time::Instant::now() + REFRESH_INTERVAL,
        REFRESH_INTERVAL,
    );
    refresh.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            event = events.recv_async() => match event? {
                ServiceEvent::ServiceResolved(service) => {
                    let info = get_info(&service).await;
                    services.insert(service.fullname.clone(), (service, info));
                }
                ServiceEvent::ServiceRemoved(_, name) => { services.remove(&name); }
                ServiceEvent::SearchStopped(_) => break,
                _ => continue,
            },
            _ = refresh.tick() => {
                // Names and speaker groups can change without a DNS-SD announcement.
                let mut probes = FuturesUnordered::new();
                for (service, info) in services.values_mut() {
                    probes.push(async { *info = get_info(service).await });
                    if probes.len() == 8 {
                        probes.next().await;
                    }
                }
                while probes.next().await.is_some() {}
            }
        }
        update(
            services
                .values()
                .filter_map(|(_, info)| info.as_ref())
                .flat_map(DeviceInfo::speakers)
                .collect(),
        );
    }
    Ok(())
}

async fn get_info(service: &ResolvedService) -> Option<DeviceInfo> {
    const HOST: &str = "spotify-connect.local";

    let path = service.get_property_val_str("CPath")?;
    if !path.starts_with('/') || service.port == 0 {
        return None;
    }
    let addresses: Vec<_> = service
        .addresses
        .iter()
        .filter_map(|address| {
            let ip = address.to_ip_addr().to_canonical();
            if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
                return None;
            }
            match address {
                ScopedIp::V6(v6) if v6.addr().is_unicast_link_local() => Some(SocketAddr::V6(
                    SocketAddrV6::new(*v6.addr(), service.port, 0, v6.scope_id().index),
                )),
                _ => Some(SocketAddr::new(ip, service.port)),
            }
        })
        .collect();
    if addresses.is_empty() {
        return None;
    }

    // Use the addresses from DNS-SD directly, including the interface for IPv6 link-local.
    // This request only reads display information from the advertised speaker.
    let mut url = reqwest::Url::parse(&format!("http://{HOST}:{}", service.port)).ok()?;
    url.set_path(path);
    url.query_pairs_mut()
        .extend_pairs([("action", "getInfo"), ("version", "2.10.0")]);
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .resolve_to_addrs(HOST, &addresses)
        .timeout(PROBE_TIMEOUT)
        .build()
        .ok()?;
    let mut response = client.get(url).send().await.ok()?.error_for_status().ok()?;
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if body.len() + chunk.len() > MAX_INFO_BYTES {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn echo_uses_aliases_when_the_device_name_is_empty() {
        let info: DeviceInfo = serde_json::from_str(
            r#"{
            "status": 101,
            "deviceID": "00000000-0000-0000-0000-000000000001",
            "remoteName": "",
            "aliases": [
                {"id": "1", "name": "Echo Dot", "isGroup": "false"},
                {"id": "2", "name": "Everywhere", "isGroup": "true"}
            ]
        }"#,
        )
        .unwrap();
        let speakers: Vec<_> = info
            .speakers()
            .into_iter()
            .map(|speaker| (speaker.alias_id, speaker.name))
            .collect();
        assert_eq!(
            speakers,
            [
                (Some("1".into()), "Echo Dot".into()),
                (Some("2".into()), "Everywhere".into()),
            ]
        );
    }
}
