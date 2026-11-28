//! The phone's loopback servers (the bridge and the offline player). iOS takes a listening
//! socket away while the app is suspended (Apple TN2277), so after the app comes back every
//! request the app makes to it is refused. This listener binds the same port again, so the
//! URLs the app already holds keep working.

use std::{io, net::SocketAddr, time::Duration};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::Notify,
};

static RESUMED: Notify = Notify::const_new();

/// The app is back in the foreground: each listener checks its socket still answers.
pub fn resumed() {
    RESUMED.notify_waiters();
}

pub struct Listener {
    listener: Option<TcpListener>,
    address: SocketAddr,
}

impl Listener {
    pub async fn bind() -> io::Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        Ok(Self { address: listener.local_addr()?, listener: Some(listener) })
    }

    pub fn address(&self) -> SocketAddr {
        self.address
    }

    async fn rebind(&mut self, why: &str) {
        // The old socket must let go of the port before it can be bound again.
        self.listener = None;
        loop {
            match TcpListener::bind(self.address).await {
                Ok(listener) => {
                    crate::diagnostics::record("loopback_rebind", serde_json::json!({ "port": self.address.port(), "why": why }));
                    self.listener = Some(listener);
                    return;
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(250)).await,
            }
        }
    }
}

impl axum::serve::Listener for Listener {
    type Io = TcpStream;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (TcpStream, SocketAddr) {
        loop {
            let Some(listener) = &self.listener else {
                self.rebind("unbound").await;
                continue;
            };
            let accept_failed = tokio::select! {
                accepted = listener.accept() => match accepted {
                    Ok(accepted) => return accepted,
                    Err(_) => true,
                },
                () = RESUMED.notified() => false,
            };
            if accept_failed {
                self.rebind("accept_failed").await;
            } else if tokio::time::timeout(Duration::from_secs(1), TcpStream::connect(self.address)).await.map_or(true, |connected| connected.is_err()) {
                // Refused: the system took the socket. A probe that connects is accepted
                // next and closes at once, which the server ignores.
                self.rebind("resumed").await;
            }
        }
    }

    fn local_addr(&self) -> io::Result<SocketAddr> {
        Ok(self.address)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_lost_socket_is_bound_again_on_the_same_port() {
        let mut listener = Listener::bind().await.unwrap();
        let address = listener.address();
        // What iOS leaves after a suspension: nothing listens on the port.
        listener.listener = None;
        assert!(TcpStream::connect(address).await.is_err());
        let accepted = tokio::spawn(async move { axum::serve::Listener::accept(&mut listener).await });
        let mut connected = None;
        for _ in 0..40 {
            if let Ok(stream) = TcpStream::connect(address).await {
                connected = Some(stream);
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(connected.is_some(), "port {address} never listened again");
        accepted.await.unwrap();
    }

    #[tokio::test]
    async fn resuming_keeps_a_socket_that_still_answers() {
        let mut listener = Listener::bind().await.unwrap();
        let address = listener.address();
        let accepted = tokio::spawn(async move {
            let probe = axum::serve::Listener::accept(&mut listener).await;
            let real = axum::serve::Listener::accept(&mut listener).await;
            (probe, real)
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        resumed();
        tokio::time::sleep(Duration::from_millis(50)).await;
        let _client = TcpStream::connect(address).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), accepted).await.unwrap().unwrap();
    }
}
