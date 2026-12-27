use rkyv::{Archive, Serialize, rancor::Error as RkyvError};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

// Must stay field-for-field identical to `src/embedded_manifests.rs::EmbeddedManifests`.
#[derive(Archive, Serialize)]
struct EmbeddedManifests {
    voice_packs_json: String,
    presets_json: Vec<u8>,
    presets_etag: String,
    docs_redirects: Vec<(String, String)>,
}

fn read_repo_json(manifest_dir: &Path, rel: &str) -> Vec<u8> {
    let path = manifest_dir.join("..").join(rel);
    println!("cargo::rerun-if-changed={}", path.display());
    std::fs::read(&path)
        .unwrap_or_else(|err| panic!("failed to read embedded manifest {rel}: {err}"))
}

fn embed_readonly_manifests() {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").unwrap());

    // 1. tools/voice/managed-voice-packs.json
    let voice_raw = read_repo_json(&manifest_dir, "tools/voice/managed-voice-packs.json");
    let voice_val: serde_json::Value = serde_json::from_slice(&voice_raw)
        .expect("tools/voice/managed-voice-packs.json must be valid JSON");
    assert!(
        voice_val["packs"].is_array(),
        "tools/voice/managed-voice-packs.json must contain a 'packs' array"
    );
    let voice_packs_json =
        serde_json::to_string(&voice_val).expect("serialize managed-voice-packs.json");

    // 2. data/presets.json — validate JSON while preserving exact source bytes
    // so remote_content.rs size + SHA-256 verification matches the approved manifest.
    let presets_raw = read_repo_json(&manifest_dir, "data/presets.json");
    let _: serde_json::Value =
        serde_json::from_slice(&presets_raw).expect("data/presets.json must be valid JSON");
    let presets_json = presets_raw;
    let presets_hash = hex::encode(Sha256::digest(&presets_json));
    let presets_etag = format!("\"{}\"", &presets_hash[..32]);

    // 3. docs/redirects.json
    let redirects_raw = read_repo_json(&manifest_dir, "docs/redirects.json");
    let redirects_map: BTreeMap<String, String> = serde_json::from_slice(&redirects_raw)
        .expect("docs/redirects.json must be a JSON object mapping string -> string");
    for (from, to) in &redirects_map {
        assert!(
            from.starts_with("/docs/") && to.starts_with("/docs/"),
            "docs/redirects.json entry must map /docs/* -> /docs/*: {from} -> {to}"
        );
    }
    let docs_redirects: Vec<(String, String)> = redirects_map.into_iter().collect();

    let bundle = EmbeddedManifests {
        voice_packs_json,
        presets_json,
        presets_etag,
        docs_redirects,
    };
    let archived = rkyv::to_bytes::<RkyvError>(&bundle).expect("rkyv serialize embedded manifests");
    std::fs::write(out_dir.join("embedded_manifests.rkyv"), archived.as_slice())
        .expect("write embedded_manifests.rkyv");
}

fn find_windows_rc() -> Option<PathBuf> {
    if let Ok(path) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path) {
            let candidate = dir.join("rc.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    let kits_bin = Path::new(r"C:\Program Files (x86)\Windows Kits\10\bin");
    let mut versions: Vec<PathBuf> = std::fs::read_dir(kits_bin)
        .ok()?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.is_dir())
        .collect();
    versions.sort();
    versions.reverse();
    for ver in versions {
        let candidate = ver.join("x64").join("rc.exe");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn embed_windows_resources() {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let icon_path = manifest_dir.join(r"..\desktop-tauri\src-tauri\icons\icon.ico");
    if !icon_path.is_file() {
        return;
    }
    println!("cargo::rerun-if-changed={}", icon_path.display());
    let Some(rc_exe) = find_windows_rc() else {
        return;
    };
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let rc_file = out_dir.join("huiyu-runtime.rc");
    let res_file = out_dir.join("huiyu-runtime.res");
    let icon_escaped = icon_path
        .canonicalize()
        .unwrap_or(icon_path)
        .to_string_lossy()
        .trim_start_matches(r"\\?\")
        .replace('\\', "\\\\");
    let ver = std::env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.1.0".into());
    let mut parts = ver.split('.').map(|s| s.parse::<u16>().unwrap_or(0));
    let (v1, v2, v3) = (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(1),
        parts.next().unwrap_or(0),
    );
    let rc_content = format!(
        "#pragma code_page(65001)\r\n\
         1 ICON \"{icon_escaped}\"\r\n\
         1 VERSIONINFO\r\n\
         FILEVERSION {v1},{v2},{v3},0\r\n\
         PRODUCTVERSION {v1},{v2},{v3},0\r\n\
         FILEOS 0x40004L\r\n\
         FILETYPE 0x1L\r\n\
         BEGIN\r\n\
           BLOCK \"StringFileInfo\"\r\n\
           BEGIN\r\n\
             BLOCK \"080404B0\"\r\n\
             BEGIN\r\n\
               VALUE \"CompanyName\", \"HUIYU\"\r\n\
               VALUE \"FileDescription\", \"绘遇 推理与网关引擎\"\r\n\
               VALUE \"FileVersion\", \"{v1}.{v2}.{v3}.0\"\r\n\
               VALUE \"InternalName\", \"huiyu-runtime\"\r\n\
               VALUE \"OriginalFilename\", \"huiyu-runtime.exe\"\r\n\
               VALUE \"ProductName\", \"绘遇 AI-CG-Studio\"\r\n\
               VALUE \"ProductVersion\", \"{v1}.{v2}.{v3}.0\"\r\n\
             END\r\n\
           END\r\n\
           BLOCK \"VarFileInfo\"\r\n\
           BEGIN\r\n\
             VALUE \"Translation\", 0x0804, 1200\r\n\
           END\r\n\
         END\r\n"
    );
    if std::fs::write(&rc_file, rc_content).is_err() {
        return;
    }
    let status = std::process::Command::new(&rc_exe)
        .args(["/nologo", "/c", "65001", "/fo"])
        .arg(&res_file)
        .arg(&rc_file)
        .status();
    if status.is_ok_and(|s| s.success()) && res_file.is_file() {
        println!(
            "cargo::rustc-link-arg-bin=huiyu-runtime={}",
            res_file.display()
        );
    }
}

fn main() {
    println!("cargo::rerun-if-changed=src/build.rs");
    embed_readonly_manifests();
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        // Native TLS exports symbols. Runtime and test executables need no
        // MSVC import library or .exp sidecar. Emitting them also produces linker stdout.
        println!("cargo::rustc-link-arg=/NOIMPLIB");
        println!("cargo::rustc-link-arg=/NOEXP");
        embed_windows_resources();
    }
}
