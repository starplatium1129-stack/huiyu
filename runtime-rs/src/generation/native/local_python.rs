use super::{adapters, sd_cpp};
use serde::Serialize;
use serde_json::Value;
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

#[derive(Clone, Serialize, PartialEq, Eq)]
pub(crate) struct Candidate {
    pub(crate) python: PathBuf,
    version: Option<String>,
    cuda: bool,
    pub(crate) anima: bool,
    pub(crate) adapters: bool,
}

fn python_version(config: Option<&str>, bin: &Path) -> Option<String> {
    if let Some(version) = config.and_then(|config| {
        config.lines().find_map(|line| {
            let (key, value) = line.split_once('=')?;
            let value = value.trim();
            (key.trim().eq_ignore_ascii_case("version")
                && value.split('.').count() >= 2
                && value
                    .split('.')
                    .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit())))
            .then(|| value.to_owned())
        })
    }) {
        return Some(version);
    }
    fs::read_dir(bin)
        .ok()?
        .take(2048)
        .flatten()
        .find_map(|entry| {
            let name = entry.file_name();
            let digits = name
                .to_str()?
                .strip_prefix("python")?
                .strip_suffix(".dll")?;
            (digits.len() >= 2
                && digits.bytes().all(|byte| byte.is_ascii_digit())
                && local_file(&entry.path()))
            .then(|| format!("{}.{}", &digits[..1], &digits[1..]))
        })
}

fn local_file(path: &Path) -> bool {
    sd_cpp::reject_reparse_chain(path, path).is_ok()
        && fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file() && meta.len() > 0)
}

fn small_text(path: &Path) -> Option<String> {
    if !local_file(path) {
        return None;
    }
    let mut content = String::new();
    fs::File::open(path)
        .ok()?
        .take(8193)
        .read_to_string(&mut content)
        .ok()?;
    (content.len() <= 8192).then_some(content)
}

pub(crate) fn inspect(python: &Path) -> Option<Candidate> {
    if !python.is_absolute()
        || !python.file_name()?.eq_ignore_ascii_case("python.exe")
        || !local_file(python)
    {
        return None;
    }
    let mut signature = [0; 2];
    fs::File::open(python)
        .ok()?
        .read_exact(&mut signature)
        .ok()?;
    if &signature != b"MZ" {
        return None;
    }
    let bin = python.parent()?;
    let root = if bin.file_name()?.eq_ignore_ascii_case("Scripts") {
        bin.parent()?
    } else {
        bin
    };
    let venv = root.join("pyvenv.cfg");
    let mut venv_config = None;
    if fs::symlink_metadata(&venv).is_ok() {
        let config = small_text(&venv)?;
        let home = config.lines().find_map(|line| {
            let (key, value) = line.split_once('=')?;
            key.trim()
                .eq_ignore_ascii_case("home")
                .then(|| Path::new(value.trim()))
        })?;
        if !home.is_absolute() || !local_file(&home.join("python.exe")) {
            return None;
        }
        venv_config = Some(config);
    }
    let site = [root, bin]
        .into_iter()
        .map(|dir| dir.join("Lib/site-packages"))
        .find(|site| {
            local_file(&site.join("torch/__init__.py"))
                && local_file(&site.join("torch/lib/torch_cuda.dll"))
        })?;
    let entries: Vec<_> = fs::read_dir(&site)
        .ok()?
        .take(2049)
        .collect::<std::io::Result<_>>()
        .ok()?;
    let distribution = |name: &str, version: &str| {
        let name = name.to_ascii_lowercase().replace('-', "_");
        let prefix = format!("{name}-{version}");
        if entries.len() > 2048 {
            return None;
        }
        entries.iter().find_map(|entry| {
            let folder = entry.file_name().to_string_lossy().to_ascii_lowercase();
            let tag = folder.strip_prefix(&prefix)?.strip_suffix(".dist-info")?;
            let path = entry.path();
            ((tag.is_empty() || tag.starts_with('+')) && local_file(&path.join("METADATA")))
                .then_some(path)
        })
    };
    let has = |versions: &[(&str, &str)]| {
        versions
            .iter()
            .all(|&(name, version)| distribution(name, version).is_some())
    };
    let shared = has(&[
        ("accelerate", "1.12.0"),
        ("safetensors", "0.8.0"),
        ("huggingface-hub", "1.32.0"),
    ]);
    let anima_extras = shared
        && has(&[
            ("peft", "0.19.0"),
            ("sentencepiece", "0.2.1"),
            ("protobuf", "6.33.5"),
        ])
        && local_file(&site.join("diffusers/modular_pipelines/anima/modular_blocks_anima.py"));
    let reviewed_diffusers = distribution("diffusers", "0.41.0.dev0")
        .and_then(|path| small_text(&path.join("direct_url.json")))
        .and_then(|content| serde_json::from_str::<Value>(&content).ok())
        .is_some_and(|value| {
            value["vcs_info"]["commit_id"] == adapters::manifest()["implementation"]["revision"]
        });
    let unified = has(&[
        ("torch", "2.9.0"),
        ("torchvision", "0.24.0"),
        ("transformers", "5.17.0"),
        ("pillow", "11.3.0"),
    ]) && reviewed_diffusers;
    let legacy_anima = (has(&[("torch", "2.8.0"), ("torchvision", "0.23.0")])
        || has(&[("torch", "2.9.1"), ("torchvision", "0.24.1")]))
        && has(&[
            ("diffusers", "0.41.0"),
            ("transformers", "5.10.1"),
            ("pillow", "11.3.0"),
        ]);
    let comfy = has(&[
        ("torch", "2.13.0"),
        ("torchvision", "0.28.0"),
        ("transformers", "5.14.1"),
        ("pillow", "12.2.0"),
        ("sageattention", "2.2.0"),
    ]) && reviewed_diffusers;
    Some(Candidate {
        python: python.into(),
        version: python_version(venv_config.as_deref(), bin),
        cuda: true,
        anima: anima_extras && (unified || legacy_anima),
        adapters: shared
            && (unified || comfy)
            && has(&[("ftfy", "6.3.1")])
            && local_file(&site.join("numpy/__init__.py")),
    })
}

/// Inspect only known layouts and immediate inference folders. No subprocesses,
/// imports, recursive searches or changes to the candidate environments.
pub(crate) fn discover(workspace: &Path) -> Vec<Candidate> {
    let inference = workspace.join("inference");
    let mut environments = [
        workspace.to_owned(),
        inference.clone(),
        workspace.join("ComfyUI"),
        workspace.join("ComfyUI_windows_portable"),
    ]
    .to_vec();
    if let Ok(folders) = fs::read_dir(&inference) {
        let folders: Vec<_> = folders.take(129).collect();
        if folders.len() <= 128 {
            environments.extend(
                folders
                    .into_iter()
                    .flatten()
                    .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
                    .map(|entry| entry.path()),
            );
        }
    }
    let mut paths = environments
        .iter()
        .flat_map(|root| {
            [
                ".venv/Scripts/python.exe",
                "venv/Scripts/python.exe",
                "Scripts/python.exe",
                "python_embeded/python.exe",
                "python.exe",
            ]
            .map(|relative| root.join(relative))
        })
        .collect::<Vec<_>>();
    paths.sort_unstable();
    paths.dedup();
    paths.iter().filter_map(|path| inspect(path)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovery_checks_cuda_files_and_rejects_links_and_missing_paths() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path();
        let root = workspace.join("ComfyUI/python_embeded");
        let torch = root.join("Lib/site-packages/torch");
        fs::create_dir_all(torch.join("lib")).unwrap();
        let python = root.join("python.exe");
        fs::write(&python, b"MZ fixture, deliberately not executable").unwrap();
        fs::write(
            torch.join("__init__.py"),
            b"raise RuntimeError('must never be imported')",
        )
        .unwrap();
        assert!(discover(workspace).is_empty());
        fs::write(torch.join("lib/torch_cuda.dll"), b"CUDA fixture").unwrap();
        fs::write(root.join("python311.dll"), b"version fixture").unwrap();
        assert!(inspect(&workspace.join("missing/python.exe")).is_none());
        let candidate = inspect(&python).unwrap();
        assert_eq!(candidate.version.as_deref(), Some("3.11"));
        assert!(candidate.cuda);
        assert_eq!(
            discover(workspace)
                .iter()
                .map(|c| &c.python)
                .collect::<Vec<_>>(),
            [&python]
        );

        let linked = workspace.join("linked");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&root, &linked).unwrap();
        #[cfg(windows)]
        if std::os::windows::fs::symlink_dir(&root, &linked).is_err() {
            let command = format!("mklink /J \"{}\" \"{}\"", linked.display(), root.display());
            assert!(
                std::process::Command::new("cmd")
                    .args(["/d", "/c", &command])
                    .output()
                    .unwrap()
                    .status
                    .success()
            );
        }
        assert!(linked.join("python.exe").is_file());
        assert!(inspect(&linked.join("python.exe")).is_none());
        fs::write(
            root.join("pyvenv.cfg"),
            format!("home = {}\n", workspace.join("missing").display()),
        )
        .unwrap();
        assert!(discover(workspace).is_empty());
    }
}
