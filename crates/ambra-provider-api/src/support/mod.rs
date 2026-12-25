//! What provider plugins need besides the protocol: private files, caches and an HTTP client.
pub mod http_client;
pub mod media_cache;
pub mod service_auth;
pub mod storage;
pub mod upc;
pub mod write_behind;

pub use storage::write_private;

pub fn random_hex(bytes: usize) -> String {
    let mut buffer = vec![0_u8; bytes];
    getrandom::fill(&mut buffer).expect("the operating system's random source is available");
    buffer.iter().map(|byte| format!("{byte:02x}")).collect()
}
