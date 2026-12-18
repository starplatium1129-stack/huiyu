//! Gateway protocol v1. A valid MAC is not authorization: peer/origin checks,
//! timestamp and replay admission, and the owned-child lease remain at the endpoints.
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

pub const VERSION: i64 = 1;
pub const HEALTH_PATH: &str = "/api/health";
pub const HOST_PATH: &str = "/api/desktop-host";
pub const CHALLENGE_HEADER: &str = "X-AICS-Desktop-Challenge";
pub const HOST_PROOF_HEADER: &str = "X-AICS-Host-Proof";
pub const TOKEN_ENV: &str = "AICS_DESKTOP_GATEWAY_TOKEN";
pub const SHUTDOWN: &str = "shutdown";
const APP: &str = "ai-cg-studio";
const HOST_DOMAIN: &[u8] = b"aics-desktop-host:v1\n";

pub fn is_lower_hex_32(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn mac(secret: &str, domain: &[u8], payload: &[u8]) -> Hmac<Sha256> {
    // The key is the UTF-8 bytes of the token as passed through the environment,
    // NOT the decoded hex. Never parse and reserialize a signed HTTP body.
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC accepts all key lengths");
    mac.update(domain);
    mac.update(payload);
    mac
}

fn verify(mac: Hmac<Sha256>, proof: &str) -> bool {
    let mut tag = [0u8; 32];
    hex::decode_to_slice(proof, &mut tag).is_ok() && mac.verify_slice(&tag).is_ok()
}

/// Only a direct-local caller may be given this proof (enforced by the HTTP handler).
pub fn health_proof(secret: &str, challenge: &str) -> Option<String> {
    is_lower_hex_32(challenge).then(|| {
        hex::encode(
            mac(secret, b"", challenge.as_bytes())
                .finalize()
                .into_bytes(),
        )
    })
}

pub fn sign_host_body(secret: &str, body: &[u8]) -> String {
    hex::encode(mac(secret, HOST_DOMAIN, body).finalize().into_bytes())
}

pub fn verify_host_body(secret: &str, body: &[u8], proof: &str) -> bool {
    // Unlike the historic health proof, host request tags are *lowercase* only.
    is_lower_hex_32(proof) && verify(mac(secret, HOST_DOMAIN, body), proof)
}

/// Older and newer runtimes may advertise different queues/capabilities. They
/// are not evidence of identity. The desktop only needs the signed handshake.
#[derive(Deserialize)]
pub struct IgnoreHealthDetails {}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthReply<T = IgnoreHealthDetails> {
    ok: bool,
    app: String,
    // Descriptive legacy marker, never a required field or an authority check.
    #[serde(skip_deserializing)]
    gateway: bool,
    desktop_protocol: i64,
    #[serde(flatten)]
    details: T,
    #[serde(skip_serializing_if = "Option::is_none")]
    desktop_proof: Option<String>,
}

impl<T> HealthReply<T> {
    pub fn new(details: T, desktop_proof: Option<String>) -> Self {
        Self {
            ok: true,
            app: APP.into(),
            gateway: true,
            desktop_protocol: VERSION,
            details,
            desktop_proof,
        }
    }

    pub fn authenticates(&self, secret: &str, challenge: &str) -> bool {
        self.ok
            && self.app == APP
            && self.desktop_protocol == VERSION
            && self.desktop_proof.as_ref().is_some_and(|proof| {
                // v1 clients accept either hex case for health replies.
                verify(mac(secret, b"", challenge.as_bytes()), proof)
            })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DrainRequest<'a> {
    action: &'static str,
    window_id: &'static str,
    origin: &'a str,
    source_profile_id: &'a str,
}

impl<'a> DrainRequest<'a> {
    pub fn new(origin: &'a str, source_profile_id: &'a str) -> Self {
        Self {
            action: SHUTDOWN,
            window_id: "atelier",
            origin,
            source_profile_id,
        }
    }
}

#[derive(Deserialize, Serialize)]
pub struct DrainReceipt {
    pub closed: bool,
}
