use super::leases::{identify_loras, lora_path, parse_lora_prompt, stage_loras};
use serde_json::json;
use tokio_util::sync::CancellationToken;

#[test]
fn lora_tags_and_paths_reject_filename_injection() {
    assert_eq!(
        parse_lora_prompt("art <lora:ink_01:0.75><lora:detail:-0.5>").unwrap(),
        ("art".into(), vec![("ink_01", 0.75), ("detail", -0.5)])
    );
    for tag in [
        "<lora:../ink:1>",
        "<lora:C:\\ink:1>",
        "<lora:ink:1:2>",
        "<lora:ink:1",
        "<lora:ink:3>",
        "<lora:NUL:1>",
        "<lora:ink:NaN>",
        "<LORA:ink:1>",
        "<lora:ink:1><lora:INK:1>",
        "<lora:ink.safetensors:1>",
        "<lora:ink:1><lora:../../path:1>",
    ] {
        assert!(parse_lora_prompt(tag).is_err(), "{tag}");
    }
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("loras");
    std::fs::create_dir(&root).unwrap();
    let path = root.join("ink_01.safetensors");
    std::fs::write(&path, b"selected").unwrap();
    assert_eq!(lora_path(&root, "ink_01").unwrap(), path);
    assert!(lora_path(&root, "../outside").is_err());
    let loras = [json!({"path":path,"strength":1})];
    let cache = temp.path().join("cache");
    let cancel = CancellationToken::new();
    let identified = identify_loras(&root, &loras, &cancel).unwrap();
    let (target, _leases) = stage_loras(&root, &cache, &loras, &identified, &cancel).unwrap();
    assert_eq!(std::fs::read(target.join("ink_01.safetensors")).unwrap(), b"selected");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&path, root.join("linked.safetensors")).unwrap();
        assert!(lora_path(&root, "linked").is_err());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::symlink_file;
        // Developer Mode or SeCreateSymbolicLinkPrivilege is needed on Windows.
        if symlink_file(&path, root.join("linked.safetensors")).is_ok() {
            assert!(lora_path(&root, "linked").is_err());
        }
    }
}
