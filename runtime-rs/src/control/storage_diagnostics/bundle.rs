//! A deliberately closed diagnostic vocabulary. Raw configuration, paths and
//! logs are never serialized; a secret hidden in arbitrary text cannot escape
//! through a pattern the redactor failed to recognize.

use serde_json::{Value, json};

const ERRORS: &[(&str, &str)] = &[
    ("CUDA_ERROR_OUT_OF_MEMORY", "gpu_out_of_memory"),
    ("OUT_OF_MEMORY", "out_of_memory"),
    ("WORKSPACE_UNAVAILABLE", "workspace_unavailable"),
    ("MODEL_NOT_READY", "model_not_ready"),
    ("TASK_PROVIDER_BUSY", "provider_busy"),
    ("MEDIA_INVALID", "media_invalid"),
    ("INVALID_RECEIPT", "invalid_receipt"),
    ("invalidReceipt", "invalid_receipt"),
    ("SEAL_MISMATCH", "verification_mismatch"),
    ("UPLOAD_TIMEOUT", "upload_timeout"),
    ("EXTERNAL_TIMEOUT", "external_timeout"),
];

fn error_code(line: &str) -> &'static str {
    for (marker, label) in ERRORS {
        if line.contains(marker) {
            return label;
        }
    }
    "unclassified"
}

pub(super) fn summary(
    hardware: &Value,
    state: &Value,
    recent: impl Iterator<Item = String>,
) -> Value {
    let devices: Vec<_> = hardware["devices"]
        .as_array()
        .into_iter()
        .flatten()
        .take(16)
        .map(|device| {
            let bytes = device["vramBytes"].as_u64().filter(|n| *n <= (1u64 << 40));
            // Driver/device names may contain OEM ids, hostnames or account
            // data. Memory capacity is all support needs from the hardware row.
            json!({ "vramBytes": bytes })
        })
        .collect();
    let errors: Vec<_> = recent
        .take(120)
        .filter_map(|line| {
            let category = error_code(&line);
            if category != "unclassified" || line.contains("ERROR") || line.contains("失败") {
                Some(category)
            } else {
                None
            }
        })
        .take(50)
        .collect();
    json!({
        "schemaVersion":1,
        "platform":{"os":std::env::consts::OS,"arch":std::env::consts::ARCH},
        "runtimeVersion":env!("CARGO_PKG_VERSION"),
        "hardware":{"gpus":devices},
        "engines":{
            "nativeEnabled":state["nativeEnabled"].as_bool(),
            "comfyReady":state["comfyReady"].as_bool(),
            "voiceReady":state["voiceReady"].as_bool(),
        },
        "locations":{"workspace":"<DATA_DIR>","home":"<USER_HOME>"},
        "recentErrorCategories":errors,
    })
}

// Single-file, stored ZIP32. The input consists only of the bounded summary
// above. Fixed filename and timestamps keep exported metadata anonymous.
pub(super) fn zip_summary(summary: &Value) -> Vec<u8> {
    let name = b"huiyu-diagnostics.json";
    let data = serde_json::to_vec_pretty(summary).expect("JSON value serializes");
    let crc = crc32(&data);
    let size = u32::try_from(data.len()).expect("bounded diagnostics");
    let name_len = name.len() as u16;
    let mut zip = Vec::with_capacity(data.len() + 160);
    fn word(out: &mut Vec<u8>, value: u16) {
        out.extend_from_slice(&value.to_le_bytes());
    }
    fn long(out: &mut Vec<u8>, value: u32) {
        out.extend_from_slice(&value.to_le_bytes());
    }
    long(&mut zip, 0x04034b50);
    for part in [20, 0, 0, 0, 33] {
        word(&mut zip, part);
    }
    for part in [crc, size, size] {
        long(&mut zip, part);
    }
    for part in [name_len, 0] {
        word(&mut zip, part);
    }
    zip.extend_from_slice(name);
    zip.extend_from_slice(&data);
    let directory_offset = zip.len() as u32;
    long(&mut zip, 0x02014b50);
    for part in [20, 20, 0, 0, 0, 33] {
        word(&mut zip, part);
    }
    for part in [crc, size, size] {
        long(&mut zip, part);
    }
    for part in [name_len, 0, 0, 0, 0] {
        word(&mut zip, part);
    }
    for part in [0, 0] {
        long(&mut zip, part);
    }
    zip.extend_from_slice(name);
    let directory_size = zip.len() as u32 - directory_offset;
    long(&mut zip, 0x06054b50);
    for part in [0, 0, 1, 1] {
        word(&mut zip, part);
    }
    for part in [directory_size, directory_offset] {
        long(&mut zip, part);
    }
    word(&mut zip, 0);
    zip
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = !0_u32;
    for &byte in bytes {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ if crc & 1 != 0 { 0xedb8_8320 } else { 0 };
        }
    }
    !crc
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn excludes_credentials_absolute_paths_private_identity_and_chat_from_zip() {
        let secret = [
            "sensitiveApiKey",
            "private-token",
            "cookie-secret",
            "/home/alice/private",
            "D:\\Users\\Alice",
            "alice@personal.invalid",
            "private dialogue",
        ];
        let raw = secret.join(" ");
        let summary = summary(
            &json!({"devices":[{"vramBytes":17179869184_u64,"name":raw}],"token":raw}),
            &json!({"nativeEnabled":true,"apiKey":raw,"chat":raw}),
            [
                format!("ERROR MEDIA_INVALID key={raw}"),
                raw.clone(),
                format!("失败 {raw}"),
            ]
            .into_iter(),
        );
        let zip = zip_summary(&summary);
        assert!(zip.starts_with(&[0x50, 0x4b, 0x03, 0x04]));
        let rendered = String::from_utf8_lossy(&zip);
        for forbidden in secret {
            assert!(!rendered.contains(forbidden), "{forbidden}");
        }
        assert!(rendered.contains("media_invalid"));
        assert!(rendered.contains("unclassified"));
        assert!(rendered.contains("<DATA_DIR>") && rendered.contains("<USER_HOME>"));
        assert_eq!(crc32(b"123456789"), 0xcbf43926);
        let length = u32::from_le_bytes(zip[18..22].try_into().unwrap()) as usize;
        let offset = 30 + u16::from_le_bytes(zip[26..28].try_into().unwrap()) as usize;
        assert_eq!(
            serde_json::from_slice::<Value>(&zip[offset..offset + length]).unwrap(),
            summary
        );
    }
}
