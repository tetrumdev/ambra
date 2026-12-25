//! The local socket both directions use: a Unix socket, or a named pipe on Windows.
#[cfg(unix)]
use std::io;

/// `path` is a socket file, or a pipe name like `\\.\pipe\ambra-…`.
pub(crate) fn client(path: &str) -> reqwest::Result<reqwest::Client> {
    let builder = crate::support::http_client::builder().no_proxy();
    #[cfg(unix)]
    let builder = builder.unix_socket(path);
    #[cfg(windows)]
    let builder = builder.windows_named_pipe(path);
    builder.build()
}

#[cfg(unix)]
pub(crate) fn listen(path: &str) -> io::Result<tokio::net::UnixListener> {
    use std::os::unix::fs::PermissionsExt;
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    let listener = tokio::net::UnixListener::bind(path)?;
    // The directory is already private; this covers a peer that made it otherwise.
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

#[cfg(windows)]
pub(crate) use pipe::listen;

#[cfg(windows)]
mod pipe {
    use std::{io, time::Duration};
    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};

    pub(crate) struct PipeListener {
        path: String,
        next: Option<NamedPipeServer>,
    }

    fn instance(path: &str, first: bool) -> io::Result<NamedPipeServer> {
        // Refusing an existing first instance keeps another process from posing as this one.
        ServerOptions::new().first_pipe_instance(first).reject_remote_clients(true).create(path)
    }

    pub(crate) fn listen(path: &str) -> io::Result<PipeListener> {
        Ok(PipeListener { path: path.to_owned(), next: Some(instance(path, true)?) })
    }

    impl axum::serve::Listener for PipeListener {
        type Io = NamedPipeServer;
        type Addr = ();

        async fn accept(&mut self) -> (NamedPipeServer, ()) {
            loop {
                let connected = match self.next.take() {
                    Some(pipe) => pipe.connect().await.map(|()| pipe),
                    None => Err(io::Error::other("no pipe instance")),
                };
                // The next instance must exist before this one is served, or a client finds no pipe.
                self.next = instance(&self.path, false).inspect_err(|error| eprintln!("Could not reopen the pipe: {error}")).ok();
                match connected {
                    Ok(pipe) => return (pipe, ()),
                    Err(_) => tokio::time::sleep(Duration::from_millis(20)).await,
                }
            }
        }

        fn local_addr(&self) -> io::Result<()> {
            Ok(())
        }
    }
}

/// A new socket address inside `directory`, which only this user can enter.
pub fn address(directory: &std::path::Path, name: &str) -> String {
    #[cfg(unix)]
    return directory.join(format!("{name}.sock")).to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        let _ = directory;
        format!(r"\\.\pipe\ambra-{name}-{}", crate::support::random_hex(16))
    }
}

/// Compares without telling how much matched.
pub(crate) fn same_token(given: &[u8], expected: &[u8]) -> bool {
    given.len() == expected.len() && given.iter().zip(expected).fold(0_u8, |difference, (a, b)| difference | (a ^ b)) == 0
}
