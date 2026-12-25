use serde::Deserialize;
use serde_json::Value;
use std::path::PathBuf;

#[derive(Clone, Debug)]
pub struct Config {
    /// Part of the persisted Comfy provider fingerprint used by older workspaces.
    pub legacy_sd_host: String,
    pub comfy_host: String,
    pub ai_workspace_root: PathBuf,
    pub runtime_root: PathBuf,
}

impl Config {
    fn workspace_dir(&self, env_var: &str, relative: &str) -> PathBuf {
        std::env::var_os(env_var)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .unwrap_or_else(|| self.ai_workspace_root.join(relative))
    }

    pub fn outputs_root(&self) -> PathBuf {
        self.workspace_dir("AICS_OUTPUTS_ROOT", "outputs")
    }

    pub fn cache_root(&self) -> PathBuf {
        self.workspace_dir("AICS_CACHE_ROOT", "cache")
    }

    pub fn sdcpp_tmp_root(&self) -> PathBuf {
        self.workspace_dir("AICS_SDCPP_TMP_ROOT", "tmp/sdcpp")
    }
}

#[derive(Deserialize)]
pub(super) struct Lora {
    pub id: String,
    pub strength: f64,
    pub file: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Input {
    pub prompt: String,
    pub clean_prompt: String,
    pub negative: String,
    pub profile: String,
    pub model_id: String,
    pub character: Value,
    pub loras: Vec<Lora>,
    pub width: u32,
    pub height: u32,
    pub steps: u32,
    pub cfg: f64,
    pub seed: u64,
    pub sampler: String,
    pub scheduler: String,
    pub hires_fix: bool,
    pub hires_scale: f64,
    pub hires_upscaler: String,
    pub requested_hires_upscaler: Option<String>,
    pub hires_steps: u32,
    pub denoising_strength: f64,
    pub face_detailer: bool,
    pub comfy_hires: bool,
    pub super_res_model: Option<String>,
}
