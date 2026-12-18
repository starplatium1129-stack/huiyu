use ring::rand::{SecureRandom, SystemRandom};
pub use huiyu_desktop_protocol::gateway::is_lower_hex_32 as valid_secret;

pub fn random_secret() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    SystemRandom::new().fill(&mut bytes).map_err(|_| "OS randomness unavailable".to_string())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}
