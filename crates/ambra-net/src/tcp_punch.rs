//! Direct TCP simultaneous-open primitives. No router mapping, UDP, proxy or relay fallback.
//! A held TCP STUN connection, listener and active sockets share one explicit local port.
mod session;
pub use session::{SharedStatus, Status, connect, connect_with, serve};

use crate::{Identity, PublicKey, Result, transport};
use serde::{Deserialize, Serialize};
use socket2::{Domain, Protocol, Socket, Type};
use std::{
    collections::HashSet,
    future::Future,
    net::{Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpSocket, TcpStream},
    task::JoinSet,
};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CandidateType {
    Host,
    ServerReflexive,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Candidate {
    pub address: SocketAddr,
    pub kind: CandidateType,
    /// RFC 6544 simultaneous-open, rather than pretending a passive listener traverses NAT.
    pub tcp_type: TcpType,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TcpType {
    SimultaneousOpen,
}
impl Candidate {
    pub fn validate(&self) -> Result<()> {
        let SocketAddr::V4(address) = self.address else {
            return Err("TCP punching currently requires IPv4".into());
        };
        let [a, b, ..] = address.ip().octets();
        if address.port() == 0
            || !crate::portmap::is_public(*address.ip())
            || a == 0
            || (a == 198 && (b == 18 || b == 19))
            || (a == 192 && b == 0)
        {
            return Err("TCP candidate must be a native public unicast address".into());
        }
        Ok(())
    }
}

#[cfg(unix)]
fn inherited_socket(fd: std::os::fd::RawFd) -> Result<Socket> {
    use std::os::fd::FromRawFd;
    // Duplicate atomically, validating even a closed descriptor before constructing an
    // owned Rust descriptor. This matches the existing pwnat launcher's handoff pattern.
    let duplicate = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 3) };
    if duplicate < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let socket = unsafe { Socket::from_raw_fd(duplicate) };
    let local = socket
        .local_addr()?
        .as_socket()
        .ok_or("Invalid inherited socket address")?;
    if socket.r#type()? != Type::STREAM
        || socket.peer_addr().is_ok()
        || !local.is_ipv4()
        || local.port() != 443
        || local.ip().is_unspecified()
    {
        return Err("Inherited socket must be an unconnected IPv4 TCP/443 binding".into());
    }
    Ok(socket)
}

#[derive(Clone, Default)]
pub struct Config {
    pub port: u16,
    pool: Arc<Mutex<Vec<Socket>>>,
}
impl Config {
    /// Optional launcher prebinds TCP/443 and drops root before exec. Descriptors are
    /// consumed exactly once, never recreated with process-wide elevated privileges.
    pub fn from_env() -> Result<Self> {
        let port = std::env::var("AMBRA_TCP_PUNCH_PORT")
            .ok()
            .map(|v| v.parse())
            .transpose()?
            .unwrap_or(0);
        let config = Self {
            port,
            ..Self::default()
        };
        #[cfg(unix)]
        if let Ok(value) = std::env::var("AMBRA_TCP_PUNCH_FDS") {
            use std::os::fd::FromRawFd;
            let fds: Vec<i32> = value
                .split(',')
                .map(str::parse)
                .collect::<std::result::Result<_, _>>()?;
            let unique: std::collections::HashSet<_> = fds.iter().copied().collect();
            if fds.is_empty()
                || fds.len() > 128
                || unique.len() != fds.len()
                || fds.iter().any(|fd| *fd < 3)
                || port != 443
            {
                return Err("Invalid inherited TCP/443 socket pool".into());
            }
            for fd in fds {
                let socket = inherited_socket(fd)?;
                // The duplicate has CLOEXEC. Close the original inherited descriptor now.
                drop(unsafe { std::os::fd::OwnedFd::from_raw_fd(fd) });
                config
                    .pool
                    .lock()
                    .map_err(|_| "TCP socket pool poisoned")?
                    .push(socket);
            }
        }
        Ok(config)
    }
    fn socket(
        &self,
        address: SocketAddr,
        interface: Option<&if_addrs::Interface>,
    ) -> Result<Socket> {
        let inherited = if address.port() == 443 {
            let mut pool = self.pool.lock().map_err(|_| "TCP pool unavailable")?;
            pool.iter()
                .position(|socket| {
                    socket.local_addr().ok().and_then(|a| a.as_socket()) == Some(address)
                })
                .map(|index| pool.swap_remove(index))
        } else {
            None
        };
        let socket = if let Some(socket) = inherited {
            socket
        } else {
            let socket = Socket::new(Domain::IPV4, Type::STREAM, Some(Protocol::TCP))?;
            // Unix needs SO_REUSEADDR plus SO_REUSEPORT for one listener, one held STUN
            // stream and several active opens on one port. Windows has no SO_REUSEPORT:
            // its SO_REUSEADDR alone allows those bindings, and connect() still refuses a
            // duplicate 4-tuple. Ambra never sets SO_EXCLUSIVEADDRUSE, which forbids sharing.
            socket.set_reuse_address(true)?;
            #[cfg(unix)]
            socket.set_reuse_port(true)?;
            socket.bind(&address.into()).map_err(|e| {
                format!("TCP bind {address}: {e}; TCP/443 may need the optional socket launcher")
            })?;
            socket
        };
        // A physical interface binding prevents an installed VPN from carrying this path.
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let Some(interface) = interface {
            socket.bind_device_by_index_v4(interface.index.and_then(std::num::NonZeroU32::new))?;
        }
        #[cfg(any(target_os = "linux", target_os = "android"))]
        if let Some(interface) = interface {
            socket.bind_device(Some(interface.name.as_bytes()))?;
        }
        #[cfg(windows)]
        if let Some(index) = interface.and_then(|i| i.index) {
            unicast_interface(&socket, index)?;
        }
        socket.set_nonblocking(true)?;
        Ok(socket)
    }
}

/// Windows counterpart of `IP_BOUND_IF`/`SO_BINDTODEVICE`: `IP_UNICAST_IF` sends this
/// socket's unicast traffic through one interface, even when a VPN owns the default route.
#[cfg(windows)]
fn unicast_interface(socket: &Socket, index: u32) -> std::io::Result<()> {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::{
        IP_UNICAST_IF, IPPROTO_IP, SOCKET_ERROR, WSAGetLastError, setsockopt,
    };
    // The IPv4 option takes the index in network byte order; IPV6_UNICAST_IF does not.
    let value = index.to_be();
    let result = unsafe {
        setsockopt(
            socket.as_raw_socket() as _,
            IPPROTO_IP,
            IP_UNICAST_IF,
            (&value as *const u32).cast(),
            std::mem::size_of::<u32>() as i32,
        )
    };
    if result == SOCKET_ERROR {
        return Err(std::io::Error::from_raw_os_error(unsafe {
            WSAGetLastError()
        }));
    }
    Ok(())
}

pub struct Endpoint {
    pub candidates: Vec<Candidate>,
    local: SocketAddr,
    interface: Option<if_addrs::Interface>,
    listener: TcpListener,
    // Keeps the observed NAT mapping alive until punching finishes. Never used for peer data.
    _stun: Option<TcpStream>,
    config: Config,
}
impl Endpoint {
    pub async fn gather(config: Config) -> Result<Self> {
        let interfaces = tokio::task::spawn_blocking(if_addrs::get_if_addrs).await??;
        let mut errors = Vec::new();
        for interface in interfaces
            .into_iter()
            .filter(|i| {
                !i.is_loopback()
                    && i.ip().is_ipv4()
                    && peeroxide_dht::address_policy::is_native_interface(&i.name, i.ip())
            })
            .take(4)
        {
            let result = tokio::time::timeout(
                Duration::from_secs(7),
                Self::gather_on(config.clone(), Some(interface)),
            )
            .await;
            match result {
                Ok(Ok(endpoint)) => return Ok(endpoint),
                Ok(Err(error)) => errors.push(error.to_string()),
                Err(_) => errors.push("TCP STUN timed out".into()),
            }
        }
        // A full-tunnel VPN can refuse interface-scoped sockets. As a last resort,
        // let the OS choose the route, then reuse the source address TCP selected.
        // Explicit port configurations stay scoped to the requested native binding.
        if config.port == 0 {
            match tokio::time::timeout(Duration::from_secs(7), Self::gather_on(config, None)).await
            {
                Ok(Ok(endpoint)) => return Ok(endpoint),
                Ok(Err(error)) => errors.push(format!("system route: {error}")),
                Err(_) => errors.push("TCP STUN timed out on the system route".into()),
            }
        }
        Err(format!("No reusable native TCP candidate: {}", errors.join("; ")).into())
    }
    async fn gather_on(config: Config, interface: Option<if_addrs::Interface>) -> Result<Self> {
        let bind_ip = interface
            .as_ref()
            .map_or(Ipv4Addr::UNSPECIFIED.into(), |i| i.ip());
        let socket = config.socket(SocketAddr::new(bind_ip, config.port), interface.as_ref())?;
        let addresses = tokio::net::lookup_host(("stun.nextcloud.com", 443)).await?;
        let remote = addresses
            .into_iter()
            .find(|a| a.is_ipv4())
            .ok_or("No IPv4 TCP STUN address")?;
        let mut control = TcpSocket::from_std_stream(socket.into())
            .connect(remote)
            .await?;
        let local = control.local_addr()?;
        let mut transaction = [0; 12];
        getrandom::fill(&mut transaction).map_err(|e| std::io::Error::other(e.to_string()))?;
        let mut request = [0u8; 20];
        request[..2].copy_from_slice(&1u16.to_be_bytes());
        request[4..8].copy_from_slice(&0x2112a442u32.to_be_bytes());
        request[8..].copy_from_slice(&transaction);
        control.write_all(&request).await?;
        let mut header = [0; 20];
        control.read_exact(&mut header).await?;
        let length = u16::from_be_bytes(header[2..4].try_into()?) as usize;
        if length > 1024 || length % 4 != 0 {
            return Err("Invalid TCP STUN frame size".into());
        }
        let mut packet = vec![0; 20 + length];
        packet[..20].copy_from_slice(&header);
        control.read_exact(&mut packet[20..]).await?;
        let address = parse_stun(&packet, &transaction)?;
        let candidate = Candidate {
            address,
            kind: CandidateType::ServerReflexive,
            tcp_type: TcpType::SimultaneousOpen,
        };
        candidate.validate()?;
        let socket = config.socket(local, interface.as_ref())?;
        socket.listen(8)?;
        let listener = TcpListener::from_std(socket.into())?;
        let path = interface
            .as_ref()
            .map_or("system route", |i| i.name.as_str());
        tracing::info!(%local, candidate = %address, interface = %path, stun_peer = %remote, "TCP candidate gathered; mapping reuse is not guaranteed across destinations");
        let mut candidates = vec![candidate];
        if matches!(local.ip(), std::net::IpAddr::V4(ip) if crate::portmap::is_public(ip))
            && local != address
        {
            candidates.push(Candidate {
                address: local,
                kind: CandidateType::Host,
                tcp_type: TcpType::SimultaneousOpen,
            });
        }
        Ok(Self {
            candidates,
            local,
            interface,
            listener,
            _stun: Some(control),
            config,
        })
    }
    /// Race incoming and repeated outgoing sockets through peer authentication. A SYN proxy's
    /// immediate connect() success never wins this race without the real peer's Noise proof.
    pub async fn punch<T, F, Fut>(
        &self,
        candidates: &[Candidate],
        cancel: &CancellationToken,
        authenticate: F,
    ) -> Result<T>
    where
        T: Send + 'static,
        F: Fn(TcpStream) -> Fut + Clone + Send + 'static,
        Fut: Future<Output = Result<T>> + Send + 'static,
    {
        if candidates.is_empty() || candidates.len() > 4 {
            return Err("Invalid peer candidate count".into());
        }
        for c in candidates {
            c.validate()?;
        }
        self.punch_addresses(
            &candidates.iter().map(|c| c.address).collect::<Vec<_>>(),
            cancel,
            authenticate,
        )
        .await
    }
    async fn punch_addresses<T, F, Fut>(
        &self,
        candidates: &[SocketAddr],
        cancel: &CancellationToken,
        authenticate: F,
    ) -> Result<T>
    where
        T: Send + 'static,
        F: Fn(TcpStream) -> Fut + Clone + Send + 'static,
        Fut: Future<Output = Result<T>> + Send + 'static,
    {
        let mut incoming: JoinSet<Result<T>> = JoinSet::new();
        let mut outgoing = JoinSet::new();
        let mut active = HashSet::new();
        let deadline = tokio::time::sleep(Duration::from_secs(24));
        tokio::pin!(deadline);
        let mut tick = tokio::time::interval(Duration::from_millis(1500));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut dials = 0;
        let mut next_candidate = 0;
        let mut accepted = 0;
        let mut last_error = "No peer socket answered".to_owned();
        loop {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err("TCP punching cancelled".into()),
                _ = &mut deadline => return Err(format!("Direct TCP punching failed: {last_error}").into()),
                Some(joined) = incoming.join_next(), if !incoming.is_empty() => match joined {
                    Ok(Ok(value)) => return Ok(value),
                    Ok(Err(error)) if transport::authentication_failed(&error) => return Err(error),
                    Ok(Err(error)) => { last_error = error.to_string(); tracing::debug!(%last_error, "TCP candidate authentication failed"); }
                    Err(_) => {}
                },
                Some(joined) = outgoing.join_next(), if !outgoing.is_empty() => {
                    let (address, result) = joined?;
                    active.remove(&address);
                    match result {
                        Ok(value) => return Ok(value),
                        Err(error) if transport::authentication_failed(&error) => return Err(error),
                        Err(error) => {
                            last_error = error.to_string();
                            tracing::debug!(%last_error, "TCP active candidate failed");
                        }
                    }
                }
                result = self.listener.accept(), if accepted < 16 && incoming.len() + outgoing.len() < 8 => {
                    let (raw, address) = result?;
                    if !candidates.iter().any(|c| c.ip() == address.ip()) { continue; }
                    accepted += 1;
                    tracing::info!(local = %self.local, peer = %address, "TCP punch accepted; not yet authenticated");
                    incoming.spawn(authenticate_candidate(raw, authenticate.clone()));
                }
                _ = tick.tick(), if dials < 6 && incoming.len() + outgoing.len() < 8 => {
                    // A pending connect or handshake owns this local/remote tuple.
                    // Retrying the same tuple while it is in use can disrupt the working socket.
                    let Some(index) = (0..candidates.len())
                        .map(|offset| (next_candidate + offset) % candidates.len())
                        .find(|&index| !active.contains(&candidates[index])) else { continue; };
                    let address = candidates[index];
                    next_candidate = (index + 1) % candidates.len();
                    dials += 1;
                    let socket = match self.config.socket(self.local, self.interface.as_ref()) {
                        Ok(socket) => socket,
                        Err(error) => {
                            // An accepted peer can still succeed after an active bind fails.
                            last_error = error.to_string();
                            continue;
                        }
                    };
                    active.insert(address);
                    let authenticate = authenticate.clone();
                    outgoing.spawn(async move {
                        let result = async move {
                            let connect = TcpSocket::from_std_stream(socket.into()).connect(address);
                            let raw = tokio::time::timeout(Duration::from_secs(7), connect).await??;
                            tracing::info!(local = %raw.local_addr()?, peer = %address, "TCP punch active socket; authenticating peer");
                            authenticate_candidate(raw, authenticate).await
                        }.await;
                        (address, result)
                    });
                }
            }
        }
    }
}

async fn authenticate_candidate<T, F, Fut>(raw: TcpStream, authenticate: F) -> Result<T>
where
    F: FnOnce(TcpStream) -> Fut,
    Fut: Future<Output = Result<T>>,
{
    let guard = provisional_socket(&raw)?;
    let result = tokio::time::timeout(Duration::from_secs(8), authenticate(raw)).await?;
    if result.is_ok() {
        guard.set_linger(None)?;
    }
    result
}

fn provisional_socket(raw: &TcpStream) -> Result<Socket> {
    let _ = raw.set_nodelay(true);
    // A failed handshake can leave the same source/destination tuple in TIME_WAIT.
    // Reset provisional sockets on close, and restore the normal close on winners.
    // Winsock tracks linger per handle. Keep this duplicate alive through
    // authentication so that it performs the final close on failure.
    let socket = socket2::SockRef::from(raw).try_clone()?;
    socket.set_linger(Some(Duration::ZERO))?;
    Ok(socket)
}

fn parse_stun(packet: &[u8], transaction: &[u8; 12]) -> Result<SocketAddr> {
    if packet.len() < 20
        || packet[..2] != [1, 1]
        || packet[4..8] != [0x21, 0x12, 0xa4, 0x42]
        || &packet[8..20] != transaction
        || u16::from_be_bytes(packet[2..4].try_into()?) as usize + 20 != packet.len()
    {
        return Err("Invalid TCP STUN response".into());
    }
    let mut offset = 20;
    let mut mapped = None;
    while offset + 4 <= packet.len() {
        let kind = u16::from_be_bytes(packet[offset..offset + 2].try_into()?);
        let length = u16::from_be_bytes(packet[offset + 2..offset + 4].try_into()?) as usize;
        offset += 4;
        let value = packet
            .get(offset..offset + length)
            .ok_or("Truncated TCP STUN attribute")?;
        if (kind == 0x20 || kind == 1) && length == 8 && value[1] == 1 {
            let mut port = u16::from_be_bytes(value[2..4].try_into()?);
            let mut ip: [u8; 4] = value[4..8].try_into()?;
            if kind == 0x20 {
                port ^= 0x2112;
                for (b, mask) in ip.iter_mut().zip([0x21, 0x12, 0xa4, 0x42]) {
                    *b ^= mask;
                }
            }
            mapped = Some(SocketAddr::from((Ipv4Addr::from(ip), port)));
            if kind == 0x20 {
                return Ok(mapped.unwrap());
            }
        }
        offset += (length + 3) & !3;
        if offset > packet.len() {
            return Err("Invalid TCP STUN padding".into());
        }
    }
    mapped.ok_or_else(|| "TCP STUN returned no IPv4 mapping".into())
}

const NOMINATE: &[u8] = b"ambra/tcp-punch/v1\0";
/// Noise role is the application role, independent of which side accepted the TCP socket.
/// Only the client's nominated, authenticated socket survives when both active opens work.
pub async fn secure_client(
    mut raw: TcpStream,
    identity: Identity,
    server: PublicKey,
) -> Result<(tokio::io::DuplexStream, transport::Pump)> {
    let started = std::time::Instant::now();
    raw.write_all(&crate::gate::knock(&identity, server))
        .await?;
    let (io, _, pump) = transport::secure(raw, &identity, Some(server)).await?;
    tracing::info!(
        noise_ms = started.elapsed().as_secs_f64() * 1000.,
        "TCP punch Noise handshake complete"
    );
    Ok((io, pump))
}
pub async fn nominate(io: &mut tokio::io::DuplexStream) -> Result<()> {
    io.write_all(NOMINATE).await?;
    let mut ack = [0; 1];
    io.read_exact(&mut ack).await?;
    if ack != [1] {
        return Err("TCP nomination rejected".into());
    }
    Ok(())
}
pub async fn secure_server(
    mut raw: TcpStream,
    identity: Identity,
    expected: PublicKey,
    admit: crate::gate::Admit,
    replay: Arc<crate::gate::Replay>,
) -> Result<(
    tokio::io::DuplexStream,
    transport::RemotePeer,
    transport::Pump,
)> {
    let address = raw.peer_addr()?;
    let mut knock = [0; crate::gate::KNOCK_LEN];
    raw.read_exact(&mut knock).await?;
    if crate::gate::check_knock(&knock, identity.public_key(), &admit, &replay) != Some(expected) {
        return Err("TCP punch admission rejected".into());
    }
    let (mut io, mut peer, pump) = transport::secure(raw, &identity, None).await?;
    if peer.public_key != expected || !admit(&expected) {
        return Err("TCP punch Noise identity rejected".into());
    }
    let mut nomination = vec![0; NOMINATE.len()];
    io.read_exact(&mut nomination).await?;
    if nomination != NOMINATE {
        return Err("TCP punch nomination rejected".into());
    }
    io.write_all(&[1]).await?;
    peer.address = address;
    Ok((io, peer, pump))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn local() -> Endpoint {
        let config = Config::default();
        let socket = config.socket("127.0.0.1:0".parse().unwrap(), None).unwrap();
        let local = socket.local_addr().unwrap().as_socket().unwrap();
        socket.listen(8).unwrap();
        Endpoint {
            candidates: Vec::new(),
            local,
            listener: TcpListener::from_std(socket.into()).unwrap(),
            _stun: None,
            interface: None,
            config,
        }
    }
    #[cfg(unix)]
    #[test]
    fn inherited_pool_rejects_invalid_files_and_udp_without_consuming_originals() {
        use std::os::fd::AsRawFd;
        assert!(inherited_socket(i32::MAX).is_err());
        let file = tempfile::tempfile().unwrap();
        assert!(inherited_socket(file.as_raw_fd()).is_err());
        assert!(file.metadata().is_ok());
        let udp = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP)).unwrap();
        udp.bind(&"127.0.0.1:0".parse::<SocketAddr>().unwrap().into())
            .unwrap();
        assert!(inherited_socket(udp.as_raw_fd()).is_err());
        assert!(udp.local_addr().is_ok());
    }
    #[cfg(windows)]
    async fn active(
        config: &Config,
        local: SocketAddr,
        peer: SocketAddr,
    ) -> std::io::Result<TcpStream> {
        let socket = config.socket(local, None).unwrap();
        TcpSocket::from_std_stream(socket.into())
            .connect(peer)
            .await
    }
    /// Gathering's order: STUN stream first, then a listener and active opens on its port.
    #[cfg(windows)]
    #[tokio::test]
    async fn windows_one_port_holds_stun_stream_listener_and_active_opens() {
        let config = Config::default();
        let stun = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let peer = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let first = config.socket("127.0.0.1:0".parse().unwrap(), None).unwrap();
        let local = first.local_addr().unwrap().as_socket().unwrap();
        let held = TcpSocket::from_std_stream(first.into())
            .connect(stun.local_addr().unwrap())
            .await
            .unwrap();
        let listener = config.socket(local, None).unwrap();
        listener.listen(8).unwrap();
        let listener = TcpListener::from_std(listener.into()).unwrap();
        let dial = active(&config, local, peer.local_addr().unwrap())
            .await
            .unwrap();
        let (accepted, source) = peer.accept().await.unwrap();
        assert_eq!(source, local);
        // A second active open to the same peer would duplicate the 4-tuple.
        assert!(
            active(&config, local, peer.local_addr().unwrap())
                .await
                .is_err()
        );
        let mut inbound = TcpStream::connect(local).await.unwrap();
        let (mut incoming, _) = listener.accept().await.unwrap();
        assert_eq!(incoming.local_addr().unwrap(), local);
        inbound.write_all(b"in").await.unwrap();
        let mut bytes = [0; 2];
        incoming.read_exact(&mut bytes).await.unwrap();
        assert_eq!(&bytes, b"in");
        for stream in [&held, &dial] {
            assert_eq!(stream.local_addr().unwrap(), local);
        }
        drop((held, dial, accepted, stun));
    }
    /// Two active opens with no listener anywhere: only a real SYN/SYN crossing connects them.
    #[cfg(windows)]
    #[tokio::test]
    async fn windows_simultaneous_open_without_listeners_joins_two_active_sockets() {
        let config = Config::default();
        let reserve = |config: &Config| {
            let socket = config.socket("127.0.0.1:0".parse().unwrap(), None).unwrap();
            socket.local_addr().unwrap().as_socket().unwrap()
        };
        for attempt in 0..5 {
            let (a, b) = (reserve(&config), reserve(&config));
            let (left, right) = tokio::join!(active(&config, a, b), active(&config, b, a));
            let (Ok(mut left), Ok(mut right)) = (left, right) else {
                eprintln!("simultaneous open attempt {attempt} missed; retrying");
                continue;
            };
            assert_eq!(
                (left.local_addr().unwrap(), left.peer_addr().unwrap()),
                (a, b)
            );
            assert_eq!(
                (right.local_addr().unwrap(), right.peer_addr().unwrap()),
                (b, a)
            );
            left.write_all(b"ping").await.unwrap();
            let mut bytes = [0; 4];
            right.read_exact(&mut bytes).await.unwrap();
            assert_eq!(&bytes, b"ping");
            return;
        }
        panic!("Windows never completed a TCP simultaneous open");
    }
    #[cfg(windows)]
    #[tokio::test]
    async fn windows_interface_binding_sets_unicast_if_and_still_connects() {
        use std::os::windows::io::AsRawSocket;
        use windows_sys::Win32::Networking::WinSock::{IP_UNICAST_IF, IPPROTO_IP, getsockopt};
        let loopback = if_addrs::get_if_addrs()
            .unwrap()
            .into_iter()
            .find(|i| i.is_loopback() && i.ip().is_ipv4() && i.index.is_some())
            .expect("IPv4 loopback interface");
        let index = loopback.index.unwrap();
        let config = Config::default();
        let socket = config
            .socket("127.0.0.1:0".parse().unwrap(), Some(&loopback))
            .unwrap();
        let mut value = 0u32;
        let mut length = std::mem::size_of::<u32>() as i32;
        let result = unsafe {
            getsockopt(
                socket.as_raw_socket() as _,
                IPPROTO_IP,
                IP_UNICAST_IF,
                (&mut value as *mut u32).cast(),
                &mut length,
            )
        };
        assert_eq!(result, 0);
        // Windows reads it back in host order, though setting it requires network order;
        // a host-order index > 255 is rejected, so a successful set round-trips here.
        assert_eq!(value, index);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        TcpSocket::from_std_stream(socket.into())
            .connect(listener.local_addr().unwrap())
            .await
            .unwrap();
    }
    #[test]
    fn candidates_reject_internal_overlay_reserved_and_zero_ports() {
        for addr in [
            "127.0.0.1:443",
            "10.0.0.1:443",
            "192.168.1.1:80",
            "100.95.127.9:443",
            "0.1.2.3:443",
            "198.18.0.1:443",
            "192.0.2.1:443",
            "224.1.1.1:443",
            "8.8.8.8:0",
            "[::ffff:8.8.8.8]:443",
        ] {
            let c = Candidate {
                address: addr.parse().unwrap(),
                kind: CandidateType::ServerReflexive,
                tcp_type: TcpType::SimultaneousOpen,
            };
            assert!(c.validate().is_err(), "{addr}");
        }
        let candidate = Candidate {
            address: "8.8.8.8:443".parse().unwrap(),
            kind: CandidateType::Host,
            tcp_type: TcpType::SimultaneousOpen,
        };
        assert!(candidate.validate().is_ok());
        assert_eq!(
            serde_json::from_str::<Candidate>(&serde_json::to_string(&candidate).unwrap()).unwrap(),
            candidate
        );
    }
    #[test]
    fn stun_checks_transaction_framing_and_xor_mapping_without_panics() {
        let transaction = [9; 12];
        let mut packet = vec![1, 1, 0, 12, 0x21, 0x12, 0xa4, 0x42];
        packet.extend(transaction);
        packet.extend([
            0,
            0x20,
            0,
            8,
            0,
            1,
            0x21 ^ 1,
            0x12 ^ 0xbb,
            0x21 ^ 8,
            0x12 ^ 8,
            0xa4 ^ 8,
            0x42 ^ 8,
        ]);
        assert_eq!(
            parse_stun(&packet, &transaction).unwrap(),
            "8.8.8.8:443".parse().unwrap()
        );
        assert!(parse_stun(&packet, &[0; 12]).is_err());
        for len in 0..packet.len() {
            assert!(parse_stun(&packet[..len], &transaction).is_err());
        }
        packet[22..24].copy_from_slice(&1024u16.to_be_bytes());
        assert!(parse_stun(&packet, &transaction).is_err());
    }
    #[tokio::test]
    async fn simultaneous_open_reuses_source_port_and_carries_authorized_http2_and_ranges() {
        use axum::{Router, body::Body, response::IntoResponse, routing::get};
        use http_body_util::BodyExt;
        let client = local();
        let server = local();
        let server_address = server.local;
        let client_address = client.local;
        let server_identity = Identity::generate().unwrap();
        let server_key = server_identity.public_key();
        let client_identity = Identity::generate().unwrap();
        let client_key = client_identity.public_key();
        let admit: crate::gate::Admit = Arc::new(move |key| *key == client_key);
        let cancel = CancellationToken::new();
        let stop = cancel.clone();
        let server_task = tokio::spawn(async move {
            let replay = Arc::new(crate::gate::Replay::default());
            let (io, peer, pump) = server
                .punch_addresses(&[client_address], &stop, move |raw| {
                    assert_eq!(raw.local_addr().unwrap().port(), server_address.port());
                    secure_server(
                        raw,
                        server_identity.clone(),
                        client_key,
                        admit.clone(),
                        replay.clone(),
                    )
                })
                .await
                .unwrap();
            assert_eq!(peer.public_key, client_key);
            let app = Router::new().route(
                "/audio",
                get(move |request: axum::extract::Request| async move {
                    if request
                        .headers()
                        .get("authorization")
                        .is_none_or(|h| h != "Bearer paired-fixture")
                    {
                        return hyper::StatusCode::UNAUTHORIZED.into_response();
                    }
                    assert_eq!(
                        request
                            .extensions()
                            .get::<transport::RemotePeer>()
                            .unwrap()
                            .public_key,
                        client_key
                    );
                    if request.headers().contains_key("range") {
                        (
                            hyper::StatusCode::PARTIAL_CONTENT,
                            [("content-range", "bytes 100-199/2097152")],
                            Body::from(vec![42; 100]),
                        )
                            .into_response()
                    } else {
                        Body::from(vec![42; 2 * 1024 * 1024]).into_response()
                    }
                }),
            );
            transport::serve(io, pump, peer, app, stop).await.unwrap();
        });
        let (mut io, pump) = tokio::time::timeout(
            Duration::from_secs(12),
            client.punch_addresses(&[server_address], &cancel, move |raw| {
                assert_eq!(raw.local_addr().unwrap().port(), client_address.port());
                secure_client(raw, client_identity.clone(), server_key)
            }),
        )
        .await
        .unwrap()
        .unwrap();
        nominate(&mut io).await.unwrap();
        let http = transport::HttpConnection::new(io, pump).await.unwrap();
        let request = |range: bool, token: &str| {
            let mut request = hyper::Request::builder()
                .uri("/audio")
                .header("authorization", token);
            if range {
                request = request.header("range", "bytes=100-199");
            }
            request.body(Body::empty()).unwrap()
        };
        assert_eq!(
            http.request(request(false, "Bearer wrong"))
                .await
                .unwrap()
                .status(),
            401
        );
        let (full, range) = tokio::join!(
            http.request(request(false, "Bearer paired-fixture")),
            http.request(request(true, "Bearer paired-fixture"))
        );
        let range = range.unwrap();
        assert_eq!(range.status(), 206);
        assert_eq!(
            range.into_body().collect().await.unwrap().to_bytes(),
            vec![42; 100]
        );
        let bytes = full
            .unwrap()
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes();
        assert_eq!(bytes.len(), 2 * 1024 * 1024);
        assert!(bytes.iter().all(|b| *b == 42));
        http.close();
        cancel.cancel();
        server_task.await.unwrap();
    }
    #[tokio::test]
    async fn cancellation_and_false_tcp_success_never_return_authenticated_connection() {
        let endpoint = local();
        let other = local();
        let cancel = CancellationToken::new();
        let addresses = [other.local];
        let operation = endpoint.punch_addresses(&addresses, &cancel, |_raw| async {
            Err::<(), _>("Noise peer identity rejected".into())
        });
        tokio::pin!(operation);
        tokio::select! { result = &mut operation => panic!("Unexpected result: {result:?}"), _ = tokio::time::sleep(Duration::from_millis(30)) => {} }
        cancel.cancel();
        assert!(
            operation
                .await
                .unwrap_err()
                .to_string()
                .contains("cancelled")
        );
    }
    #[tokio::test]
    async fn a_failed_active_bind_does_not_discard_the_listener() {
        let mut endpoint = local();
        let listening = endpoint.listener.local_addr().unwrap();
        // The Wi-Fi address can disappear before a new outbound socket is bound.
        // The listener may still accept a peer that was already on its way.
        endpoint.local = "192.0.2.1:0".parse().unwrap();
        let peer = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addresses = [peer.local_addr().unwrap()];
        let cancel = CancellationToken::new();
        let operation = endpoint.punch_addresses(&addresses, &cancel, |mut raw| async move {
            Ok(raw.read_u8().await?)
        });
        tokio::pin!(operation);
        tokio::select! {
            result = &mut operation => panic!("Listener was discarded: {result:?}"),
            _ = tokio::time::sleep(Duration::from_millis(30)) => {}
        }
        let mut remote = TcpStream::connect(listening).await.unwrap();
        remote.write_u8(42).await.unwrap();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), operation)
                .await
                .unwrap()
                .unwrap(),
            42
        );
    }
    #[tokio::test]
    async fn provisional_tcp_resets_on_failure_and_restores_graceful_close_on_success() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let client = TcpStream::connect(addr).await.unwrap();
        let (mut peer, _) = listener.accept().await.unwrap();
        let guard = provisional_socket(&client).unwrap();
        assert_eq!(guard.linger().unwrap(), Some(Duration::ZERO));
        guard.set_linger(None).unwrap();
        drop(guard);
        let failed = authenticate_candidate(client, |raw| async move {
            #[cfg(windows)]
            assert_eq!(socket2::SockRef::from(&raw).linger().unwrap(), None);
            #[cfg(not(windows))]
            assert_eq!(
                socket2::SockRef::from(&raw).linger().unwrap(),
                Some(Duration::ZERO)
            );
            Err::<TcpStream, _>("handshake failed".into())
        })
        .await;
        assert!(failed.is_err());
        let error = tokio::time::timeout(Duration::from_secs(2), peer.read_u8())
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::ConnectionReset);

        let client = TcpStream::connect(addr).await.unwrap();
        let (mut peer, _) = listener.accept().await.unwrap();
        let client = authenticate_candidate(client, |raw| async { Ok(raw) })
            .await
            .unwrap();
        assert_eq!(socket2::SockRef::from(&client).linger().unwrap(), None);
        drop(client);
        let error = tokio::time::timeout(Duration::from_secs(2), peer.read_u8())
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::UnexpectedEof);
    }
    #[tokio::test]
    async fn unpaired_knock_gets_no_noise_bytes_even_on_an_expected_source_socket() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = Identity::generate().unwrap();
        let server_key = server.public_key();
        let stranger = Identity::generate().unwrap();
        let claimed = stranger.public_key();
        let task = tokio::spawn(async move {
            let (raw, _) = listener.accept().await.unwrap();
            secure_server(
                raw,
                server,
                claimed,
                Arc::new(|_| false),
                Arc::new(crate::gate::Replay::default()),
            )
            .await
            .is_err()
        });
        let mut raw = TcpStream::connect(address).await.unwrap();
        raw.write_all(&crate::gate::knock(&stranger, server_key))
            .await
            .unwrap();
        let mut byte = [0];
        assert_eq!(raw.read(&mut byte).await.unwrap(), 0);
        assert!(task.await.unwrap());
    }
}
