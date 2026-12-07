use std::io;

use super::{Advertisement, CAST, SPOTIFY};

pub(super) enum BrowseEvent {
    Found(String, Advertisement),
    Removed(String),
}

#[cfg(target_os = "macos")]
mod platform {
    use mdns_sd_discovery::{BrowseEvent as NativeEvent, ServiceBrowser, ServiceBrowserBuilder};

    use super::*;

    pub(in crate::browser) struct NativeBrowser {
        spotify: ServiceBrowser,
        cast: ServiceBrowser,
    }

    impl NativeBrowser {
        pub async fn new() -> io::Result<Self> {
            async fn browse(service: &str) -> io::Result<ServiceBrowser> {
                ServiceBrowserBuilder::new()
                    .service_type(service)
                    .browse()
                    .await
                    .map_err(io::Error::other)
            }
            let (spotify, cast) = tokio::try_join!(browse(SPOTIFY), browse(CAST))?;
            Ok(Self { spotify, cast })
        }

        pub async fn recv(&mut self) -> io::Result<BrowseEvent> {
            loop {
                let (event, is_cast) = tokio::select! {
                    event = self.spotify.recv() => (event, false),
                    event = self.cast.recv() => (event, true),
                };
                let event = event.ok_or_else(|| io::Error::other("Bonjour discovery stopped"))?;
                match event {
                    Ok(NativeEvent::Found(service)) => {
                        let index = service.interface_index.map_or(0, |index| index.get());
                        let identity = format!(
                            "{}.{}.{}",
                            service.name, service.service_type, service.domain
                        );
                        let key = format!("{identity}@{index}");
                        let metadata = |key: &str| {
                            let record = service
                                .txt_records
                                .iter()
                                .find(|record| record.key.eq_ignore_ascii_case(key))?;
                            String::from_utf8(record.value.clone()?).ok()
                        };
                        if let Some(ad) = Advertisement::from_service(
                            service.addresses.iter().map(|&ip| (ip, index)),
                            service.port,
                            metadata,
                            is_cast.then_some(identity.as_str()),
                        ) {
                            return Ok(BrowseEvent::Found(key, ad));
                        }
                    }
                    Ok(NativeEvent::Removed(service)) => {
                        let index = service.interface_index.map_or(0, |index| index.get());
                        let key = format!(
                            "{}.{}.{}@{index}",
                            service.name, service.service_type, service.domain
                        );
                        return Ok(BrowseEvent::Removed(key));
                    }
                    // A single advertisement may disappear while Bonjour resolves it.
                    Err(_) => continue,
                }
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use mdns_sd::{Receiver, ScopedIp, ServiceDaemon, ServiceEvent};

    use super::*;

    pub(in crate::browser) struct NativeBrowser {
        daemon: ServiceDaemon,
        spotify: Receiver<ServiceEvent>,
        cast: Receiver<ServiceEvent>,
    }

    impl Drop for NativeBrowser {
        fn drop(&mut self) {
            let _ = self.daemon.shutdown();
        }
    }

    impl NativeBrowser {
        pub async fn new() -> io::Result<Self> {
            let daemon = ServiceDaemon::new().map_err(io::Error::other)?;
            let spotify = daemon
                .browse(&format!("{SPOTIFY}.local."))
                .map_err(io::Error::other)?;
            let cast = daemon
                .browse(&format!("{CAST}.local."))
                .map_err(io::Error::other)?;
            Ok(Self {
                daemon,
                spotify,
                cast,
            })
        }

        pub async fn recv(&mut self) -> io::Result<BrowseEvent> {
            loop {
                let (event, is_cast) = tokio::select! {
                    event = self.spotify.recv_async() => (event, false),
                    event = self.cast.recv_async() => (event, true),
                };
                match event.map_err(io::Error::other)? {
                    ServiceEvent::ServiceResolved(service) => {
                        let addresses = service.addresses.iter().map(|address| {
                            let scope = match address {
                                ScopedIp::V6(address) => address.scope_id().index,
                                _ => 0,
                            };
                            (address.to_ip_addr(), scope)
                        });
                        if let Some(ad) = Advertisement::from_service(
                            addresses,
                            service.port,
                            |key| service.get_property_val_str(key).map(str::to_owned),
                            is_cast.then_some(service.fullname.as_str()),
                        ) {
                            return Ok(BrowseEvent::Found(service.fullname.clone(), ad));
                        }
                    }
                    ServiceEvent::ServiceRemoved(_, key) => return Ok(BrowseEvent::Removed(key)),
                    ServiceEvent::SearchStopped(_) => {
                        return Err(io::Error::other("mDNS discovery stopped"));
                    }
                    _ => continue,
                }
            }
        }
    }
}

pub(super) struct Browser(platform::NativeBrowser);

impl Browser {
    pub async fn new() -> io::Result<Self> {
        Ok(Self(platform::NativeBrowser::new().await?))
    }

    pub async fn recv(&mut self) -> io::Result<BrowseEvent> {
        self.0.recv().await
    }
}
