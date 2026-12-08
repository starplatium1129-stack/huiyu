//! ESRGAN admission, resident execution and compatibility CLI fallback.
#[cfg(windows)]
pub(super) mod lanczos;

use super::super::{Engine, Execution, Inner, Job, adapters, protocol_error, resources};
use super::leases::{
    FileLease, acquire_file_lease, acquire_hashed_lease, open_pinned_file, reject_reparse_chain,
    verify_runtime_dir, verify_unlocked_leases,
};
use super::media::open_still_image;
use super::server::OOM_RE;
use crate::error::{ApiError, Result};
use image::{
    DynamicImage, ImageDecoder, ImageFormat, RgbImage,
    imageops::{self, FilterType},
};
use regex::Regex;
use serde_json::{Value, json};
use std::{
    io::Write,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio_util::sync::CancellationToken;

pub(in super::super) const REVISION: &str = "sd-cpp-esrgan-v1";
pub(in super::super) const DIRECT_REVISION: &str = "sd-cpp-esrgan-direct-v1";
pub(crate) const ULTRASHARP_SHA256: &str =
    "a5812231fc936b42af08a5edba784195495d303d5b3248c24489ef0c4021fe01";
pub(crate) const ULTRASHARP_BYTES: u64 = 66_961_958;
const MAX_WEIGHT_BYTES: u64 = 256 * 1024 * 1024;
const MAX_SOURCE_SIDE: u32 = 2048;
const MAX_TARGET_SIDE: u32 = 3072;
static PROGRESS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:\|\s*|^\s*)([0-9]+)/([0-9]+)(?:\s+-|\s*$)").expect("valid progress regex")
});

pub(super) struct UpscaleRequest<'a> {
    pub model: &'a Path,
    pub source: &'a Path,
    pub output: &'a Path,
    pub target: (u32, u32),
    pub moss_scale: Option<f64>,
    pub source_dimensions: Option<(u32, u32)>,
}

struct CliFiles {
    leases: Vec<FileLease>,
    directory: tempfile::TempDir,
}

enum Prepared {
    #[cfg(windows)]
    InProcess { tile: u32, cache_hit: bool, direct: bool, pixels: Option<RgbImage> },
    Cli {
        runner: PathBuf,
        model: PathBuf,
        files: Arc<CliFiles>,
    },
}

#[cfg(any(windows, test))]
fn direct_ultrasharp(input: &Value) -> bool {
    // Keep inline hires recipes unchanged.
    input["hiresOnly"] == true
        && input["hiresUpscaler"] == "4x-UltraSharp"
        && input["ultraSharpClassic"] != true
}

pub(crate) fn verified_ultrasharp(root: &Path) -> Option<PathBuf> {
    let path = root.join("upscale_models").join(resources::ULTRASHARP_FILE);
    reject_reparse_chain(root, &path).ok()?;
    let canonical = resources::ultrasharp(root)?;
    if std::fs::metadata(&canonical).ok()?.len() != ULTRASHARP_BYTES {
        return None;
    }
    acquire_file_lease(&canonical, ULTRASHARP_SHA256, &CancellationToken::new()).ok()?;
    Some(canonical)
}

fn abort() -> ApiError {
    ApiError::new(499, "ABORT_ERR", "独立推理已取消")
}

fn invalid_raw_output() -> ApiError {
    ApiError::new(
        502,
        "INVALID_MODEL_OUTPUT",
        "sd-cli 未生成有效的 4 倍 PNG 图像",
    )
}

fn parse_progress(line: &str) -> Option<(u64, u64)> {
    let captures = PROGRESS.captures(line)?;
    let done = captures[1].parse().ok()?;
    let total = captures[2].parse().ok()?;
    (total > 0 && done <= total).then_some((done, total))
}

#[derive(Default)]
struct CliLog {
    oom: bool,
    tiles: Option<u64>,
}

impl CliLog {
    async fn record(&mut self, frame: &[u8], job: &Job, upscaler: &str) {
        let line = String::from_utf8_lossy(frame);
        if !self.oom {
            let lower = line.to_ascii_lowercase();
            self.oom = OOM_RE.is_match(&lower)
                || ["cuda error", "alloc failed", "ggml_gallocr"]
                    .iter()
                    .any(|hint| lower.contains(hint));
        }
        if let Some((done, total)) = parse_progress(&line) {
            self.tiles = Some(total);
            {
                let mut state = job.state.lock().await;
                if state.status == "running" {
                    state.progress = Some(done as f64 / total as f64);
                    state.progress_text = format!("{upscaler} 放大 {done}/{total}");
                }
            }
            if let Some(hooks) = &job.hooks {
                hooks.progress_changed();
            }
        }
    }
}

async fn read_log(mut pipe: impl AsyncRead + Unpin, job: &Job, upscaler: &str) -> Result<CliLog> {
    let mut log = CliLog::default();
    let mut chunk = [0; 4096];
    let mut frame = Vec::with_capacity(chunk.len());
    loop {
        let count = pipe.read(&mut chunk).await?;
        if count == 0 {
            log.record(&frame, job, upscaler).await;
            return Ok(log);
        }
        // Progress uses carriage returns. Keep both pipes drained with bounded memory.
        for &byte in &chunk[..count] {
            if matches!(byte, b'\r' | b'\n') {
                if !frame.is_empty() {
                    log.record(&frame, job, upscaler).await;
                    frame.clear();
                }
            } else if frame.len() < chunk.len() {
                frame.push(byte);
                if frame.ends_with(b"\x1b[K") {
                    log.record(&frame, job, upscaler).await;
                    frame.clear();
                }
            }
        }
    }
}

async fn run_cli(
    engine: &Engine,
    job: &Job,
    mut command: tokio::process::Command,
    files: Arc<CliFiles>,
    upscaler: &str,
    cancel: &CancellationToken,
) -> Result<(bool, CliLog)> {
    if cancel.is_cancelled() {
        return Err(abort());
    }
    let process = engine
        .processes
        .spawn_with_keep_alive(&mut command, files)?;
    #[cfg(windows)]
    let tree = match process.own_worker_tree() {
        Ok(tree) => tree,
        Err(err) => {
            process.stop().await?;
            return Err(err);
        }
    };
    let read = async {
        let (stdout, stderr) = process.take_output();
        let (stdout, stderr) = (stdout.ok_or_else(abort)?, stderr.ok_or_else(abort)?);
        let wait = async {
            loop {
                if let Some(success) = process.exited()? {
                    return Ok(success);
                }
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
        };
        let (success, stdout, stderr) = tokio::try_join!(
            wait,
            read_log(stdout, job, upscaler),
            read_log(stderr, job, upscaler)
        )?;
        Ok((
            success,
            CliLog {
                oom: stdout.oom || stderr.oom,
                tiles: stdout.tiles.max(stderr.tiles),
            },
        ))
    };
    let result = tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(abort()),
        result = read => result,
    };
    #[cfg(windows)]
    let retired = tree.retire().await;
    #[cfg(windows)]
    drop(tree);
    process.stop().await?;
    #[cfg(windows)]
    retired?;
    result
}

fn write_rgb_png(path: &Path, image: &RgbImage) -> Result<()> {
    let err = |_| ApiError::new(500, "INVALID_MODEL_OUTPUT", "无法保存放大 PNG");
    let file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    let mut writer = std::io::BufWriter::with_capacity(256 * 1024, file);
    let mut encoder = png::Encoder::new(&mut writer, image.width(), image.height());
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_compression(png::Compression::Fastest);
    encoder.set_filter(png::Filter::Up);
    let mut png_writer = encoder.write_header().map_err(err)?;
    png_writer.write_image_data(image.as_raw()).map_err(err)?;
    png_writer.finish().map_err(err)?;
    writer.flush()?;
    Ok(())
}

fn decode_raw_png(path: &Path, expected: (u32, u32)) -> Result<DynamicImage> {
    reject_reparse_chain(path.parent().ok_or_else(invalid_raw_output)?, path)
        .map_err(|_| invalid_raw_output())?;
    let (file, _ancestors) = open_pinned_file(path).map_err(|_| invalid_raw_output())?;
    let reader = image::ImageReader::with_format(std::io::BufReader::new(file), ImageFormat::Png);
    let decoder = reader.into_decoder().map_err(|_| invalid_raw_output())?;
    if decoder.dimensions() != expected {
        return Err(invalid_raw_output());
    }
    DynamicImage::from_decoder(decoder).map_err(|_| invalid_raw_output())
}

pub(super) async fn run_esrgan_upscale(
    inner: &Inner,
    job: &Job,
    request: UpscaleRequest<'_>,
    cancel: &CancellationToken,
) -> Result<Value> {
    Ok(run_esrgan(inner, job, request, None, false, cancel).await?.0)
}

pub(super) async fn run_esrgan(
    inner: &Inner,
    job: &Job,
    request: UpscaleRequest<'_>,
    input: Option<RgbImage>,
    memory_output: bool,
    cancel: &CancellationToken,
) -> Result<(Value, Option<RgbImage>)> {
    let started = Instant::now();
    let Execution::Native(plan) = &job.execution else {
        unreachable!()
    };
    let root = plan.settings.models_root.clone();
    let model_path = request.model.to_owned();
    let (upscaler, filename, expected_sha) =
        match model_path.file_name().and_then(|name| name.to_str()) {
            Some(resources::REMACRI_FILE) => ("Remacri", resources::REMACRI_FILE, None),
            Some(resources::ULTRASHARP_FILE) => (
                "4x-UltraSharp",
                resources::ULTRASHARP_FILE,
                Some(ULTRASHARP_SHA256),
            ),
            _ => {
                return Err(ApiError::new(
                    503,
                    "MODEL_INVALID",
                    "未知的 ESRGAN 权重文件",
                ));
            }
        };
    let target = request.target;
    if [target.0, target.1]
        .iter()
        .any(|side| !(1..=MAX_TARGET_SIDE).contains(side))
    {
        return Err(protocol_error());
    }
    let scratch = inner.config.runtime_root.join("tmp/sdcpp");
    let source = request.source.to_owned();
    let output_path = request.output.to_owned();
    let moss_scale = request.moss_scale;
    let source_dimensions = request.source_dimensions;
    #[cfg(windows)]
    let direct = expected_sha == Some(ULTRASHARP_SHA256)
        && direct_ultrasharp(&plan.input)
        && std::env::var_os("AICS_SDCPP_ULTRASHARP_DIRECT").as_deref() != Some(std::ffi::OsStr::new("0"));
    {
        let mut state = job.state.lock().await;
        if state.status == "running" {
            state.current_node = Some("upscaling".into());
            state.progress = None;
            state.progress_text = format!("{upscaler} 放大");
        }
    }
    let preparing = {
        let cancel = cancel.clone();
        tokio::task::spawn_blocking(move || -> Result<_> {
            let variant = adapters::detect_sd_cpp_runtime(&root).ok_or_else(|| {
                ApiError::new(503, "NATIVE_RUNTIME_UNAVAILABLE", "sd.cpp 执行器尚未安装")
            })?;
            let model = root.join("upscale_models").join(filename);
            reject_reparse_chain(&root, &model)?;
            let image = match input {
                Some(rgb) => DynamicImage::ImageRgb8(rgb),
                None => open_still_image(&source)?,
            };
            let dimensions = (image.width(), image.height());
            if dimensions.0 > MAX_SOURCE_SIDE
                || dimensions.1 > MAX_SOURCE_SIDE
                || source_dimensions.is_some_and(|expected| expected != dimensions)
                || moss_scale.is_some_and(|scale| !moss_dimensions_match(dimensions, target, scale))
            {
                return Err(ApiError::new(
                    400,
                    "INVALID_IMAGE",
                    "原图尺寸与放大任务不符",
                ));
            }
            let (runner, mut leases) = verify_runtime_dir(
                &root.join(&variant.directory),
                &variant,
                "sd-cli.exe",
                &cancel,
            )?;
            let (lease, sha) =
                acquire_hashed_lease(&model, expected_sha, Some(MAX_WEIGHT_BYTES), &cancel)?;
            let model = model.canonicalize()?;
            if model != model_path {
                return Err(ApiError::new(
                    503,
                    "MODEL_INVALID",
                    "ESRGAN 权重路径与模型清单不符",
                ));
            }
            if cancel.is_cancelled() {
                return Err(abort());
            }
            let image = image.into_rgb8();
            #[cfg(windows)]
            let lease = {
                let lease = Arc::new(lease);
                if std::env::var_os("AICS_SDCPP_CLI_UPSCALE").as_deref()
                    != Some(std::ffi::OsStr::new("1"))
                    && variant.server_files.contains_key("stable-diffusion.dll")
                {
                    let key = super::ffi_upscale::Key {
                        runtime_dir: runner.parent().ok_or_else(protocol_error)?.to_owned(),
                        backend: variant.backend.clone(),
                        model: model.clone(),
                        sha256: sha.clone(),
                        tile: 256,
                        // The pinned CUDA backend has implicit GEMM for Conv2d from SM75.
                        direct: direct && super::server::cuda_device(&variant.backend)
                            .and_then(|gpu| gpu.capability).is_some_and(|sm| sm >= (7, 5)),
                    };
                    match super::ffi_upscale::run(key, &image, &mut leases, &lease, &cancel)? {
                        super::ffi_upscale::Run::FfiFallback => {
                            if leases.is_empty() {
                                // A partially initialized DLL can hold the original leases.
                                let path = runner.parent().ok_or_else(protocol_error)?;
                                leases =
                                    verify_runtime_dir(path, &variant, "sd-cli.exe", &cancel)?.1;
                            }
                        }
                        super::ffi_upscale::Run::Completed {
                            image,
                            cache_hit,
                            tile,
                            direct,
                        } => {
                            let pixels = resize_output(&image, target, (!memory_output).then_some(output_path.as_path()), &cancel)?;
                            return Ok((
                                variant.backend,
                                dimensions,
                                sha,
                                Prepared::InProcess { tile, cache_hit, direct, pixels },
                            ));
                        }
                    }
                } else {
                    super::ffi_upscale::evict_resident();
                }
                Arc::try_unwrap(lease).map_err(|_| protocol_error())?
            };
            #[cfg(not(windows))]
            let _ = output_path;
            leases.push(lease);
            let scratch = std::path::absolute(scratch)?;
            std::fs::create_dir_all(&scratch)?;
            let directory = tempfile::Builder::new()
                .prefix("sdcpp-upscale-")
                .tempdir_in(scratch)?;
            write_rgb_png(&directory.path().join("input.png"), &image)?;
            Ok((
                variant.backend,
                dimensions,
                sha,
                Prepared::Cli {
                    runner,
                    model,
                    files: Arc::new(CliFiles { leases, directory }),
                },
            ))
        })
    };
    let (backend, (width, height), sha, prepared) =
        preparing.await.map_err(|_| protocol_error())??;
    let device = match backend.as_str() {
        "cuda0" => "cuda",
        "vulkan0" => "vulkan",
        _ => return Err(protocol_error()),
    };
    let metadata = |tile, tile_count, cache_hit, revision: &str| {
        json!({
            "upscaler": upscaler, "device": device, "sourceWidth": width, "sourceHeight": height,
            "width": target.0, "height": target.1, "upscaleModelSha256": sha,
            "elapsedSeconds": started.elapsed().as_secs_f64(), "tileSize": tile, "tileCount": tile_count,
            "weightsCacheHit": cache_hit, "executionRevision": revision, "performanceVerified": false,
        })
    };
    let (runner, model, files) = match prepared {
        #[cfg(windows)]
        Prepared::InProcess { tile, cache_hit, direct, pixels } => {
            return Ok((metadata(
                tile,
                Some(ffi_tile_count(width, height, tile)),
                cache_hit,
                if direct { DIRECT_REVISION } else { REVISION },
            ), pixels));
        }
        Prepared::Cli {
            runner,
            model,
            files,
        } => (runner, model, files),
    };
    for tile in [256, 128] {
        {
            let mut state = job.state.lock().await;
            if state.status == "running" {
                state.current_node = Some("upscaling".into());
                state.progress = None;
                state.progress_text = format!("{upscaler} 放大 ({tile}px)");
            }
        }
        verify_unlocked_leases(&files.leases, cancel).await?;
        let dir = files.directory.path();
        let raw = dir.join(format!("output-{tile}.png"));
        let mut command = tokio::process::Command::new(&runner);
        command
            .current_dir(dir)
            .args(["-M", "upscale", "--backend", &backend, "--upscale-model"])
            .arg(&model)
            .args(["--upscale-tile-size", &tile.to_string(), "-i"])
            .arg(dir.join("input.png"))
            .arg("-o")
            .arg(&raw)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let (success, log) =
            run_cli(&inner.native, job, command, files.clone(), upscaler, cancel).await?;
        verify_unlocked_leases(&files.leases, cancel).await?;
        let decoded = if success {
            let files = files.clone();
            tokio::task::spawn_blocking(move || {
                let _files = files;
                decode_raw_png(&raw, (width * 4, height * 4))
            })
            .await
            .map_err(|_| invalid_raw_output())?
        } else {
            Err(ApiError::new(
                502,
                "NATIVE_UPSCALE_FAILED",
                "sd-cli 放大进程异常退出",
            ))
        };
        let image = match decoded {
            Ok(image) => image,
            Err(_) if log.oom && tile == 256 => continue,
            Err(_) if log.oom => {
                return Err(ApiError::new(503, "OUT_OF_MEMORY", "ESRGAN 放大时显存不足"));
            }
            Err(error) => return Err(error),
        };
        let output = request.output.to_owned();
        let cancel_save = cancel.clone();
        let pixels = tokio::task::spawn_blocking(move || {
            resize_output(&image.into_rgb8(), target, (!memory_output).then_some(output.as_path()), &cancel_save)
        })
        .await
        .map_err(|_| protocol_error())??;
        let tile_count = log
            .tiles
            .or_else(|| (width <= tile && height <= tile).then_some(1));
        return Ok((metadata(tile, tile_count, false, REVISION), pixels));
    }
    unreachable!("the final tile attempt returns a result")
}

fn resize_output(
    image: &RgbImage,
    target: (u32, u32),
    output: Option<&Path>,
    cancel: &CancellationToken,
) -> Result<Option<RgbImage>> {
    #[cfg(windows)]
    let image = lanczos::resize(image, target, cancel)?;
    #[cfg(not(windows))]
    let image = imageops::resize(image, target.0, target.1, FilterType::Lanczos3);
    if cancel.is_cancelled() {
        return Err(abort());
    }
    if let Some(output) = output {
        write_rgb_png(output, &image)?;
        Ok(None)
    } else {
        Ok(Some(image))
    }
}

#[cfg(any(windows, test))]
fn ffi_tile_count(width: u32, height: u32, tile: u32) -> u64 {
    // Non-wrapping 25% target overlap in 6f3aac6's process_tiles_2d.
    let axis = |side: u32| {
        if side <= tile {
            return 1;
        }
        let extent = side - tile;
        let target = extent as f32 / (0.75 * tile as f32);
        let min = extent.div_ceil(tile - 1);
        let max = (2 * extent / tile).max(1);
        let below = (target.floor() as u32).clamp(min, max);
        let above = (target.ceil() as u32).clamp(min, max);
        let error = |count| (1.0 / count as f32 - 1.0 / target).abs();
        1 + if error(above) < error(below) {
            above
        } else {
            below
        }
    };
    u64::from(axis(width)) * u64::from(axis(height))
}

fn moss_dimensions_match(source: (u32, u32), target: (u32, u32), scale: f64) -> bool {
    let valid = |s: u32, t| {
        (512..=1536).contains(&s) && s % 16 == 0 && (f64::from(s) * scale).round() as u32 == t
    };
    matches!(scale, 1.5 | 2.) && valid(source.0, target.0) && valid(source.1, target.1)
}

pub(super) async fn lanczos_png(
    source: PathBuf,
    output: PathBuf,
    target: (u32, u32),
    cancel: &CancellationToken,
) -> Result<()> {
    let cancel = cancel.clone();
    tokio::task::spawn_blocking(move || {
        let image = open_still_image(&source)?.into_rgb8();
        let image = imageops::resize(&image, target.0, target.1, FilterType::Lanczos3);
        if cancel.is_cancelled() {
            return Err(abort());
        }
        write_rgb_png(&output, &image)
    })
    .await
    .map_err(|_| protocol_error())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn direct_convolution_defaults_only_to_standalone_ultrasharp() {
        let mut data = json!({"hiresOnly":true, "hiresUpscaler":"4x-UltraSharp"});
        assert!(direct_ultrasharp(&data));
        data["ultraSharpClassic"] = json!(true);
        assert!(!direct_ultrasharp(&data));
        assert!(!direct_ultrasharp(&json!({"hiresOnly":true, "hiresUpscaler":"Remacri"})));
        assert!(!direct_ultrasharp(&json!({"hiresFix":true, "hiresUpscaler":"4x-UltraSharp"})));
    }

    #[test]
    fn parses_cli_tile_progress() {
        assert_eq!(
            parse_progress("\r  |====>   | 3/9 - 2.11it/s\x1b[K"),
            Some((3, 9))
        );
        assert_eq!(parse_progress("|=========| 9/9 - 2.11it/s"), Some((9, 9)));
        assert_eq!(parse_progress("3/9"), Some((3, 9)));
        for line in [
            "loading 3/9 weights",
            "[E] CUDA error",
            "| | 9/0 - 2it/s",
            "| | 10/9 - 2it/s",
        ] {
            assert_eq!(parse_progress(line), None, "{line}");
        }
    }

    #[test]
    fn ffi_tile_count_uses_the_pinned_overlap_planner() {
        assert_eq!(ffi_tile_count(256, 128, 256), 1);
        assert_eq!(ffi_tile_count(257, 128, 256), 2);
        assert_eq!(ffi_tile_count(512, 512, 256), 9);
        assert_eq!(ffi_tile_count(512, 256, 128), 15);
    }

    #[test]
    fn rounds_hires_canvas_to_sixteen_and_caps_each_side() {
        let spec = adapters::model("anima-base-v1.0-sdcpp").unwrap();
        assert_eq!(
            adapters::anima_hires_dimensions(spec, 512, 528, 1.5),
            (768, 800)
        );
        assert_eq!(
            adapters::anima_hires_dimensions(spec, 1536, 832, 2.),
            (2048, 1664)
        );
        assert_eq!(
            adapters::anima_hires_dimensions(&Value::Null, 2048, 2048, 2.),
            (3072, 3072)
        );
    }
}
