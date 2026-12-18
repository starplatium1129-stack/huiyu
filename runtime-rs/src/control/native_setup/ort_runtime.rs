use super::*;
use crate::onnx_runtime;
use huiyu_runtime_distribution::onnx_install::install;

pub(super) const LABEL: &str = "Microsoft ONNX Runtime 1.31.1（WebGPU GPU / CPU 免 Python）";

pub(super) fn windows_build() -> Option<u64> {
    #[cfg(windows)]
    {
        hardware::windows_build().map(u64::from)
    }
    #[cfg(not(windows))]
    {
        None
    }
}

pub(super) fn support_reason(
    windows_x64: bool,
    build: Option<u64>,
    minimum: u64,
) -> Option<String> {
    if !windows_x64 {
        Some("ONNX Runtime 安装包适用于 Windows x64".into())
    } else if build.is_none_or(|build| build < minimum) {
        Some("ONNX Runtime 需要 Windows 10 22H2（19045）或更新版本".into())
    } else {
        None
    }
}

impl ControlService {
    pub(super) async fn install_ort_runtime(
        &self,
        models_root: &Path,
        operation: &Value,
        cancel: &CancellationToken,
        require_webgpu: bool,
    ) -> Result<()> {
        let manifest = onnx_runtime::manifest()?;
        let target = onnx_runtime::runtime_dir(models_root);
        let ready = move |dir: &Path| onnx_runtime::installed_runtime_dir(dir)
            .is_ok_and(|kind| !require_webgpu || kind == onnx_runtime::RuntimeKind::WebGpu);
        if ready(&target) {
            return Ok(());
        }
        let cache = models_root
            .join("_runners/.downloads")
            .join(&manifest.runtime_id);
        let pinned = &manifest.archive.file;
        let file = Artifact::plain(
            pinned.path.clone(),
            manifest.archive.url.clone(),
            pinned.bytes,
            pinned.sha256.clone(),
        );
        self.download_native_files(&cache, &[file], operation, cancel)
            .await?;
        if operation["kind"] == "prepare-pixai" {
            self.stage(operation, 2);
        }
        self.native_progress(
            operation,
            json!({"phase":"installing","message":"安装并核验 ONNX Runtime"}),
        );
        let cancel = cancel.clone();
        tokio::task::spawn_blocking(move || {
            let mut archive = pinned.verify_full(&cache, &cancel)?;
            static INSTALL: std::sync::Mutex<()> = std::sync::Mutex::new(());
            let _install = INSTALL
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if ready(&target) {
                return Ok(());
            }
            if require_webgpu && onnx_runtime::legacy_runtime_loaded() {
                return Err(ApiError::new(409, "ORT_IN_USE", "旧版 ONNX Runtime 正在使用，请重启绘遇后先升级反推"));
            }
            install(
                &mut archive.file,
                &target,
                &manifest.files,
                &manifest.runtime_id,
                &cancel,
            )
        })
        .await
        .map_err(|_| ApiError::new(503, "ORT_INSTALL_FAILED", "ONNX Runtime 安装未完成"))?
    }
}
