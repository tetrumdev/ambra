//! Spotify ZeroConf activation. The login blob encoding is adapted from
//! Spotifast by Carmine Paolino. See SPOTIFAST-LICENSE.

use aes::cipher::{BlockEncrypt, KeyInit, KeyIvInit, StreamCipher};
use ambra_connect_discovery::{DeviceInfo, Endpoint};
use anyhow::{Context, Result, anyhow, bail};
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use hmac::{Hmac, Mac};
use librespot_core::Session;
use librespot_core::diffie_hellman::DhLocalKeys;
use sha1::{Digest, Sha1};
use zeroize::Zeroizing;

type HmacSha1 = Hmac<Sha1>;
type Aes128Ctr = ctr::Ctr128BE<aes::Aes128>;

const FIXED_IV: [u8; 16] = [
    253, 81, 222, 19, 70, 203, 45, 89, 141, 68, 210, 240, 93, 20, 76, 30,
];

struct Credentials {
    username: String,
    auth_data: Zeroizing<Vec<u8>>,
}

pub(super) async fn activate(
    endpoint: &Endpoint,
    remembered: &DeviceInfo,
    session: &Session,
) -> Result<()> {
    let info = endpoint
        .info()
        .await
        .context("The Spotify receiver did not answer")?;
    if info.device_id != remembered.device_id || info.public_key != remembered.public_key {
        bail!("The Spotify receiver changed. Wait for discovery and select it again");
    }
    if !info.token_type.is_empty() && !info.token_type.eq_ignore_ascii_case("default") {
        bail!("This receiver requires a different Spotify activation method");
    }
    if session.is_invalid() {
        bail!("Spotify Connect is reconnecting");
    }
    let credentials = Credentials {
        username: session.username().to_owned(),
        auth_data: Zeroizing::new(session.auth_data()),
    };
    if credentials.username.is_empty() || credentials.auth_data.is_empty() {
        bail!("Spotify has not issued a receiver login credential");
    }
    let (blob, key) = login_blob(&credentials, &info.device_id, &info.public_key)?;
    endpoint
        .add_user(&[
            ("action", "addUser"),
            (
                "version",
                if info.version.is_empty() {
                    "2.9.0"
                } else {
                    &info.version
                },
            ),
            ("tokenType", "default"),
            ("clientKey", &key),
            ("loginId", &credentials.username),
            ("userName", &credentials.username),
            ("blob", &blob),
            ("deviceName", "Ambra"),
            ("deviceId", session.device_id()),
        ])
        .await?;
    Ok(())
}

fn login_blob(
    credentials: &Credentials,
    receiver_device_id: &str,
    receiver_public_key: &str,
) -> Result<(String, String)> {
    let remote_key = BASE64
        .decode(receiver_public_key)
        .context("receiver public key is malformed")?;
    let keys = DhLocalKeys::random(&mut rand::rng());
    let shared = Zeroizing::new(
        keys.checked_shared_secret(&remote_key)
            .context("receiver offered an invalid public key")?,
    );

    let mut blob = Zeroizing::new(Vec::new());
    write_int(&mut blob, 0x49);
    write_bytes(&mut blob, credentials.username.as_bytes());
    write_int(&mut blob, 0x50);
    write_int(&mut blob, librespot_protocol::authentication::AuthenticationType::AUTHENTICATION_STORED_SPOTIFY_CREDENTIALS as u32);
    write_int(&mut blob, 0x51);
    write_bytes(&mut blob, &credentials.auth_data);
    let padding = 16 - (blob.len() % 16) - 1;
    blob.extend(std::iter::repeat_n(0u8, padding));
    blob.push(padding as u8 + 1);
    // Spotify's own obfuscation pass over the padded blob.
    for index in 16..blob.len() {
        let previous = blob[index - 16];
        blob[index] ^= previous;
    }

    let secret = Sha1::digest(receiver_device_id.as_bytes());
    let mut derived = [0u8; 20];
    pbkdf2::pbkdf2_hmac::<Sha1>(
        &secret,
        credentials.username.as_bytes(),
        0x100,
        &mut derived,
    );
    let mut blob_key = Sha1::digest(derived).to_vec();
    blob_key.extend_from_slice(&[0, 0, 0, 20]);

    // AES-192-ECB, because the key is the 20-byte digest plus its length.
    let cipher = aes::Aes192::new_from_slice(&blob_key)
        .map_err(|_| anyhow!("could not prepare the credential cipher"))?;
    let mut encrypted_blob = blob;
    for block in encrypted_blob.chunks_exact_mut(16) {
        cipher.encrypt_block(block.into());
    }
    let encoded_blob = BASE64.encode(&encrypted_blob);

    let base_key = &Sha1::digest(&shared)[..16];
    let encryption_key = {
        let mut mac =
            <HmacSha1 as Mac>::new_from_slice(base_key).expect("HMAC accepts any key length");
        mac.update(b"encryption");
        mac.finalize().into_bytes()
    };
    let mut encrypted = encoded_blob.into_bytes();
    let mut stream = Aes128Ctr::new_from_slices(&encryption_key[..16], &FIXED_IV)
        .map_err(|_| anyhow!("could not prepare the transport cipher"))?;
    stream.apply_keystream(&mut encrypted);

    let checksum = {
        let checksum_key = {
            let mut mac =
                <HmacSha1 as Mac>::new_from_slice(base_key).expect("HMAC accepts any key length");
            mac.update(b"checksum");
            mac.finalize().into_bytes()
        };
        let mut mac =
            <HmacSha1 as Mac>::new_from_slice(&checksum_key).expect("HMAC accepts any key length");
        mac.update(&encrypted);
        mac.finalize().into_bytes()
    };

    let mut signed = FIXED_IV.to_vec();
    signed.extend_from_slice(&encrypted);
    signed.extend_from_slice(&checksum);
    Ok((BASE64.encode(signed), BASE64.encode(keys.public_key())))
}

fn write_int(out: &mut Vec<u8>, value: u32) {
    if value < 0x80 {
        out.push(value as u8);
    } else {
        out.push(0x80 | (value & 0x7F) as u8);
        out.push((value >> 7) as u8);
    }
}

fn write_bytes(out: &mut Vec<u8>, value: &[u8]) {
    write_int(out, value.len() as u32);
    out.extend_from_slice(value);
}

#[cfg(test)]
mod tests {
    use super::*;
    use librespot_core::authentication::Credentials as SpotifyCredentials;

    #[test]
    fn receiver_can_read_the_encrypted_zero_conf_login() {
        let receiver_keys = DhLocalKeys::random(&mut rand::rng());
        let receiver_id = "test-connect-receiver";
        let auth = Credentials {
            username: "receiver-test".into(),
            auth_data: Zeroizing::new(vec![0xde; 180]),
        };
        let (blob, client_key) = login_blob(
            &auth,
            receiver_id,
            &BASE64.encode(receiver_keys.public_key()),
        )
        .unwrap();
        let bytes = BASE64.decode(blob).unwrap();
        let (iv, data) = bytes.split_at(16);
        let (encrypted, checksum) = data.split_at(data.len() - 20);
        let peer = BASE64.decode(client_key).unwrap();
        let shared = receiver_keys.checked_shared_secret(&peer).unwrap();
        let base = &Sha1::digest(&shared)[..16];
        let mac = |key: &[u8], message: &[u8]| {
            let mut mac = <HmacSha1 as Mac>::new_from_slice(key).unwrap();
            mac.update(message);
            mac.finalize().into_bytes()
        };
        assert_eq!(iv, FIXED_IV);
        assert_eq!(checksum, &mac(&mac(base, b"checksum"), encrypted)[..]);
        let mut wrapped = encrypted.to_vec();
        Aes128Ctr::new_from_slices(&mac(base, b"encryption")[..16], iv)
            .unwrap()
            .apply_keystream(&mut wrapped);
        let opened = SpotifyCredentials::with_blob(&auth.username, wrapped, receiver_id).unwrap();
        assert_eq!(opened.username.as_deref(), Some(auth.username.as_str()));
        assert_eq!(&opened.auth_data, &*auth.auth_data);
        assert_eq!(opened.auth_type,
            librespot_protocol::authentication::AuthenticationType::AUTHENTICATION_STORED_SPOTIFY_CREDENTIALS);
    }

    #[test]
    fn receiver_with_a_weak_public_key_gets_no_blob() {
        let auth = Credentials {
            username: "receiver-test".into(),
            auth_data: Zeroizing::new(vec![1; 24]),
        };
        for remote in [vec![], vec![0], vec![1], vec![2; 97]] {
            assert!(login_blob(&auth, "receiver", &BASE64.encode(remote)).is_err());
        }
    }
}
