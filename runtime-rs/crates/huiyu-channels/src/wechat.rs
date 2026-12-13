use hmac::{Hmac, Mac};
use sha2::Sha256;
use serde::{Serialize, Deserialize};

#[derive(Serialize, Deserialize)]
pub struct Settings {
    pub character: String,
    pub enabled: bool,
    pub drawing: bool,
    pub token_hash: Option<String>,
    pub pair_hash: Option<String>,
    pub expires: u64,
    pub owner: Option<(String, String)>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            character: "nene".into(),
            enabled: false,
            drawing: false,
            token_hash: None,
            pair_hash: None,
            expires: 0,
            owner: None,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Change {
    pub character: String,
    pub enabled: bool,
    pub drawing: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Message {
    pub account: String,
    pub peer: String,
    pub id: String,
    pub text: String,
}

fn mac(value: &str) -> Hmac<Sha256> {
    let mut mac = Hmac::<Sha256>::new_from_slice(b"huiyu-wechat-bridge").unwrap();
    mac.update(value.as_bytes());
    mac
}
pub fn tag(value: &str) -> String {
    hex::encode(mac(value).finalize().into_bytes())
}
pub fn matches_tag(value: &str, tag: Option<&str>) -> bool {
    tag.and_then(|tag| hex::decode(tag).ok())
        .is_some_and(|tag| mac(value).verify_slice(&tag).is_ok())
}
