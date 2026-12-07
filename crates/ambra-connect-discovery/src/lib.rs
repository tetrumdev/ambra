//! LAN receiver discovery shared by the server and native desktop app.
use std::{
    collections::BTreeMap,
    io,
    net::{IpAddr, SocketAddr, SocketAddrV6},
    time::Duration,
};

use futures_util::{StreamExt, stream};
use serde::{Deserialize, Serialize};

mod browser;

use browser::{BrowseEvent, Browser};
const SPOTIFY: &str = "_spotify-connect._tcp";
const CAST: &str = "_googlecast._tcp";
const HOST: &str = "spotify-connect.local";
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const REFRESH_INTERVAL: Duration = Duration::from_secs(60);
const MAX_SERVICES: usize = 128;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Speaker {
    pub id: String,
    pub name: String,
    pub alias_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cast_key: Option<String>,
}

#[derive(Clone, Debug)]
pub enum Receiver {
    Spotify {
        endpoint: Endpoint,
        info: DeviceInfo,
    },
    Cast {
        address: SocketAddr,
        name: String,
        id: String,
        key: String,
    },
}

impl Receiver {
    pub fn speakers(&self) -> Vec<Speaker> {
        match self {
            Self::Spotify { info, .. } => info.speakers(),
            Self::Cast { name, id, key, .. } => vec![Speaker {
                id: id.clone(),
                name: name.clone(),
                alias_id: None,
                cast_key: Some(key.clone()),
            }],
        }
    }

    pub fn is_sonos(&self) -> bool {
        matches!(self, Self::Spotify { endpoint, info } if endpoint.is_sonos()
            || info.token_type.eq_ignore_ascii_case("authorization_code"))
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    status: u32,
    #[serde(rename = "deviceID")]
    pub device_id: String,
    remote_name: Option<String>,
    aliases: Option<Vec<Alias>>,
    #[serde(default)]
    pub public_key: String,
    #[serde(default)]
    pub token_type: String,
    #[serde(default)]
    pub version: String,
}

#[derive(Clone, Debug, Deserialize)]
struct Alias {
    id: String,
    name: String,
}

impl DeviceInfo {
    fn speakers(&self) -> Vec<Speaker> {
        if !valid_device_id(&self.device_id) {
            return Vec::new();
        }
        let mut speakers: Vec<_> = self
            .aliases
            .iter()
            .flatten()
            .filter(|alias| valid_device_id(&alias.id) && !alias.name.trim().is_empty())
            .map(|alias| Speaker {
                id: self.device_id.clone(),
                name: alias.name.trim().to_owned(),
                alias_id: Some(alias.id.clone()),
                cast_key: None,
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
                name: name.into(),
                alias_id: None,
                cast_key: None,
            });
        }
        speakers
    }
}

pub fn valid_device_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

#[derive(Clone, Debug)]
pub struct Endpoint {
    address: SocketAddr,
    path: String,
}

impl Endpoint {
    pub fn is_sonos(&self) -> bool {
        self.address.port() == 1400
            && self
                .path
                .trim_matches('/')
                .eq_ignore_ascii_case("spotifyzc")
    }

    fn client(&self) -> reqwest::Result<(reqwest::Client, reqwest::Url)> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .resolve(HOST, self.address)
            .timeout(PROBE_TIMEOUT)
            .build()?;
        let mut url = reqwest::Url::parse(&format!("http://{HOST}:{}", self.address.port()))
            .expect("fixed host and numeric port");
        url.set_path(&self.path);
        Ok((client, url))
    }

    pub async fn info(&self) -> Option<DeviceInfo> {
        let (client, mut url) = self.client().ok()?;
        url.query_pairs_mut()
            .extend_pairs([("action", "getInfo"), ("version", "2.10.0")]);
        let info: DeviceInfo = read_json(client.get(url).send().await.ok()?).await?;
        (info.status == 101 && valid_device_id(&info.device_id)).then_some(info)
    }

    pub async fn add_user(&self, form: &[(&str, &str)]) -> io::Result<()> {
        #[derive(Deserialize)]
        struct Reply {
            status: u32,
        }

        if !on_local_network(self.address.ip(), &if_addrs::get_if_addrs()?) {
            return Err(io::Error::other(
                "Spotify receiver is no longer reachable on the local network",
            ));
        }
        let (client, url) = self
            .client()
            .map_err(|_| io::Error::other("Could not connect to the Spotify receiver"))?;
        let response = client
            .post(url)
            .timeout(Duration::from_secs(6))
            .form(form)
            .send()
            .await
            .map_err(|_| io::Error::other("The Spotify receiver did not answer"))?;
        let reply: Reply = read_json(response).await.ok_or_else(|| {
            io::Error::other("The Spotify receiver returned an unreadable response")
        })?;
        if reply.status != 101 {
            return Err(io::Error::other(format!(
                "The Spotify receiver refused activation ({})",
                reply.status
            )));
        }
        Ok(())
    }
}

async fn read_json<T: serde::de::DeserializeOwned>(mut response: reqwest::Response) -> Option<T> {
    const MAX_BYTES: usize = 64 * 1024;
    // error_for_status also accepts redirects, which are never valid receiver replies.
    if !response.status().is_success() {
        return None;
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if body.len() + chunk.len() > MAX_BYTES {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).ok()
}

fn on_local_network(ip: IpAddr, interfaces: &[if_addrs::Interface]) -> bool {
    if ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || interfaces.iter().any(|interface| interface.ip() == ip)
        || matches!(ip, IpAddr::V4(ip) if ip.is_broadcast())
    {
        return false;
    }
    interfaces
        .iter()
        .any(|interface| match (&interface.addr, ip) {
            (if_addrs::IfAddr::V4(network), IpAddr::V4(ip)) => {
                let mask = u32::from(network.netmask);
                mask != 0
                    && network.broadcast != Some(ip)
                    && u32::from(network.ip) & mask == u32::from(ip) & mask
            }
            (if_addrs::IfAddr::V6(network), IpAddr::V6(ip)) => {
                let mask = u128::from(network.netmask);
                mask != 0 && u128::from(network.ip) & mask == u128::from(ip) & mask
            }
            _ => false,
        })
}

#[derive(Clone)]
struct Advertisement {
    addresses: Vec<SocketAddr>,
    path: Option<String>,
    cast: Option<Receiver>,
}

pub async fn discover(mut update: impl FnMut(Vec<Receiver>)) -> io::Result<()> {
    let mut browser = Browser::new().await?;
    let mut services = BTreeMap::<String, (Advertisement, Option<Receiver>)>::new();
    let mut refresh = tokio::time::interval_at(
        tokio::time::Instant::now() + REFRESH_INTERVAL,
        REFRESH_INTERVAL,
    );
    refresh.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let probe_slots = tokio::sync::Semaphore::new(8);
    let mut probes = stream::FuturesUnordered::new();
    let mut revision = 0u64;
    let mut pending = BTreeMap::new();

    loop {
        let event = tokio::select! {
            event = browser.recv() => event?,
            Some((key, request_revision, result)) = probes.next(), if !probes.is_empty() => {
                if pending.get(&key) == Some(&request_revision) {
                    pending.remove(&key);
                    if let Some((_, receiver)) = services.get_mut(&key) {
                        *receiver = result;
                        update(services.values().filter_map(|(_, receiver)| receiver.clone()).collect());
                    }
                }
                continue;
            }
            _ = refresh.tick() => {
                for (key, (ad, _)) in &services {
                    if ad.path.is_some() && !pending.contains_key(key) && probes.len() < MAX_SERVICES {
                        pending.insert(key.clone(), revision);
                        probes.push(probe(key.clone(), revision, ad.clone(), &probe_slots));
                    }
                }
                continue;
            }
        };
        match event {
            BrowseEvent::Found(key, ad) => {
                if services.len() >= MAX_SERVICES && !services.contains_key(&key) {
                    continue;
                }
                if ad.path.is_some() {
                    if probes.len() >= MAX_SERVICES {
                        continue;
                    }
                    revision = revision.wrapping_add(1);
                    pending.insert(key.clone(), revision);
                    probes.push(probe(key.clone(), revision, ad.clone(), &probe_slots));
                    services
                        .entry(key)
                        .and_modify(|entry| entry.0 = ad.clone())
                        .or_insert((ad, None));
                    continue;
                }
                let receiver = ad.cast.clone();
                services.insert(key, (ad, receiver));
            }
            BrowseEvent::Removed(key) => {
                pending.remove(&key);
                services.remove(&key);
            }
        }
        update(
            services
                .values()
                .filter_map(|(_, receiver)| receiver.clone())
                .collect(),
        );
    }
}

impl Advertisement {
    fn from_service(
        addresses: impl IntoIterator<Item = (IpAddr, u32)>,
        port: u16,
        metadata: impl Fn(&str) -> Option<String>,
        cast_instance: Option<&str>,
    ) -> Option<Self> {
        if port == 0 {
            return None;
        }
        let interfaces = if_addrs::get_if_addrs().ok()?;
        let mut addresses: Vec<_> = addresses
            .into_iter()
            .filter_map(|(ip, scope)| {
                let ip = ip.to_canonical();
                if !on_local_network(ip, &interfaces) {
                    return None;
                }
                Some(match ip {
                    IpAddr::V6(ip) if ip.is_unicast_link_local() && scope > 0 => {
                        SocketAddr::V6(SocketAddrV6::new(ip, port, 0, scope))
                    }
                    IpAddr::V6(ip) if ip.is_unicast_link_local() => return None,
                    _ => SocketAddr::new(ip, port),
                })
            })
            .collect();
        addresses.sort_by_key(|address| (address.is_ipv6(), *address));
        addresses.dedup();
        let address = *addresses.first()?;
        if let Some(instance) = cast_instance {
            use md5::{Digest, Md5};
            let name = metadata("fn").filter(|name| !name.trim().is_empty())?;
            let id = cast_device_id(&name);
            let cast_id = metadata("id").filter(|id| valid_device_id(id));
            let key = format!(
                "cast:{:x}",
                Md5::digest(cast_id.as_deref().unwrap_or(instance))
            );
            return Some(Self {
                addresses,
                path: None,
                cast: Some(Receiver::Cast {
                    address,
                    name,
                    id,
                    key,
                }),
            });
        }
        let path = metadata("CPath").unwrap_or_else(|| "/".into());
        path.starts_with('/').then_some(Self {
            addresses,
            path: Some(path),
            cast: None,
        })
    }
}

async fn probe(
    key: String,
    revision: u64,
    ad: Advertisement,
    slots: &tokio::sync::Semaphore,
) -> (String, u64, Option<Receiver>) {
    let receiver = async {
        let path = ad.path.as_deref()?;
        let mut requests = stream::iter(ad.addresses.into_iter().take(4))
            .map(|address| async move {
                let _slot = slots.acquire().await.ok()?;
                let endpoint = Endpoint {
                    address,
                    path: path.to_owned(),
                };
                endpoint
                    .info()
                    .await
                    .map(|info| Receiver::Spotify { endpoint, info })
            })
            .buffer_unordered(4);
        while let Some(result) = requests.next().await {
            if result.is_some() {
                return result;
            }
        }
        None
    }
    .await;
    (key, revision, receiver)
}

/// The Spotify Connect identity advertised by the Cast receiver app.
pub fn cast_device_id(name: &str) -> String {
    use md5::{Digest, Md5};
    format!("{:x}", Md5::digest(name))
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
