use super::{
    MediaPacksService,
    archive::{self, PackKind},
    storage::{
        InstalledRecord, RemoteArchive, RemotePack, RemotePatch, TaskState, build_candidates,
        candidate_label, download_offset, effective_base_version, is_sha256, now_ms,
        read_json_file, resolve_patch_chain, valid_http_url, write_json_atomic,
    },
};
use crate::download_transport::{
    self as transfer, CopyError, Error as TransferError, ParallelProgress, ParallelRangeConfig,
    ParallelRangeOutcome,
};
use futures_util::StreamExt;
use reqwest::header::{HeaderMap, IF_RANGE, RANGE};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::io::{AsyncWriteExt, BufWriter};
use tokio_util::sync::CancellationToken;

fn validate_archive(archive: &RemoteArchive) -> bool {
    valid_http_url(&archive.url)
        && !archive.url.is_empty()
        && is_sha256(&archive.sha256)
        && (1..=archive::MAX_PACK_BYTES).contains(&archive.bytes)
}

fn valid_version_token(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 64
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

fn validate_patch(patch: &RemotePatch) -> bool {
    validate_archive(&patch.archive)
        && valid_version_token(&patch.from_version)
        && valid_version_token(&patch.to_version)
        && (1..=archive::MAX_PACK_BYTES).contains(&patch.bytes)
        && (1..=archive::MAX_FILES).contains(&patch.file_count)
}

impl MediaPacksService {
    fn update_task(&self, f: impl FnOnce(&mut TaskState)) {
        let mut inner = self.inner.lock().unwrap();
        if let Some(task) = inner.task.as_mut() {
            f(task);
        }
    }

    pub(super) async fn run_install_queue(
        self: Arc<Self>,
        queue: Vec<String>,
        cancel: CancellationToken,
        reviewed: Option<(super::storage::RemoteIndex,String)>,
    ) {
        let (pinned, mirror) = reviewed.map_or((None, None), |(i,m)| (Some(i),Some(m)));
        let (index, fetch_err) = if let Some(index) = pinned { (Some(index), None) } else { tokio::select! {
            biased;
            _ = cancel.cancelled() => (None, None),
            result = self.fetch_remote_index(true) => result,
        }};
        if cancel.is_cancelled() {
            self.finish_task("cancelled", "已暂停下载，已下载部分已保留可续传", None);
            return;
        }
        let Some(index) = index else {
            let reason = fetch_err.unwrap_or_else(|| "无法获取在线资源索引".into());
            self.finish_task(
                "failed",
                "获取在线资源索引失败",
                Some(format!("{reason}。请检查网络或在控制室配置 GitHub 镜像加速，也可直接使用本地离线素材包导入。")),
            );
            return;
        };

        for pack_id in queue {
            if cancel.is_cancelled() {
                self.finish_task("cancelled", "已暂停下载，已下载部分已保留可续传", None);
                return;
            }
            let Some(remote) = index.packs.get(&pack_id).cloned() else {
                self.finish_task(
                    "failed",
                    "在线资源索引中未发布该资源包",
                    Some(format!("当前发布页暂未包含 {pack_id} 资源包，请先在 GitHub Release 发布对应资源包或使用本地离线导入。")),
                );
                return;
            };
            if !validate_archive(&remote.archive)
                || remote.id != pack_id
                || !(1..=archive::MAX_PACK_BYTES).contains(&remote.bytes)
                || !(1..=archive::MAX_FILES).contains(&remote.file_count)
            {
                self.finish_task(
                    "failed",
                    "资源包校验信息无效",
                    Some(format!("{pack_id} 资源包的下载地址、校验值或大小无效")),
                );
                return;
            }
            if let Err(error) = self.install_one(&pack_id, &remote, &cancel, mirror.as_deref()).await {
                if error == "CANCELLED" || cancel.is_cancelled() {
                    self.finish_task("cancelled", "已暂停下载，已下载部分已保留可续传", None);
                } else {
                    self.finish_task("failed", "资源包安装未完成", Some(error));
                }
                return;
            }
            self.update_task(|t| t.completed_packs.push(pack_id.clone()));
        }

        // Automatically dismiss onboarding once user completed an install run.
        let _ = self.update_settings(None, None, Some(true), None);
        self.finish_task("completed", "所选资源包已下载并生效，无需重启软件", None);
    }

    fn finish_task(&self, state: &str, message: &str, error: Option<String>) {
        let mut inner = self.inner.lock().unwrap();
        inner.cancel = None;
        if let Some(task) = inner.task.as_mut() {
            task.state = state.into();
            task.message = message.into();
            task.error = error;
            task.speed_bps = 0;
            task.finished_at = now_ms();
        }
    }

    async fn download_and_verify_archive(
        self: &Arc<Self>,
        cache_stem: &str,
        archive: &RemoteArchive,
        step_label: &str,
        prior_bytes: u64,
        grand_total: u64,
        mirror: Option<&str>,
        cancel: &CancellationToken,
    ) -> Result<(PathBuf, PathBuf), String> {
        let downloads_dir = self.root.join("downloads");
        fs::create_dir_all(&downloads_dir).map_err(|e| format!("创建下载目录失败：{e}"))?;
        let part_path = downloads_dir.join(format!("{cache_stem}.zip.part"));
        let meta_path = downloads_dir.join(format!("{cache_stem}.zip.meta.json"));

        #[derive(Serialize, Deserialize)]
        struct PartMeta {
            sha256: String,
            bytes: u64,
            #[serde(default)]
            etag: Option<String>,
        }
        let saved_meta: Option<PartMeta> = read_json_file(&meta_path);
        let mut saved_etag = saved_meta.as_ref().and_then(|m| m.etag.clone());
        let mut offset = fs::metadata(&part_path)
            .ok()
            .filter(|m| m.is_file())
            .map(|m| m.len())
            .unwrap_or(0);
        if offset > 0
            && (saved_meta
                .as_ref()
                .is_none_or(|m| !m.sha256.eq_ignore_ascii_case(&archive.sha256) || m.bytes != archive.bytes)
                || offset > archive.bytes)
        {
            let _ = fs::remove_file(&part_path);
            offset = 0;
            saved_etag = None;
        }
        write_json_atomic(
            &meta_path,
            &PartMeta {
                sha256: archive.sha256.clone(),
                bytes: archive.bytes,
                etag: saved_etag.clone(),
            },
        )?;

        self.update_task(|t| {
            t.phase = "downloading".into();
            t.bytes = prior_bytes.saturating_add(offset);
            t.total = grand_total;
            t.speed_bps = 0;
            t.message = format!("正在测速优选下载源：{step_label}…");
        });

        if offset < archive.bytes {
            let mirror = mirror.map(str::to_owned).unwrap_or_else(|| self.settings().mirror_origin);
            let initial_candidates = build_candidates(&archive.url, &mirror);
            let raw_urls: Vec<String> = initial_candidates.iter().map(|(u, _)| u.clone()).collect();
            let http_client = self.client.current();
            let probe = transfer::probe_candidates(
                &http_client,
                &archive.url,
                raw_urls,
                Some(archive.bytes),
                false,
                cancel,
            )
            .await
            .map_err(|e| match e {
                TransferError::Cancelled => "CANCELLED".to_owned(),
                _ => "下载源测速失败".to_owned(),
            })?;
            let mut candidates: Vec<(String, String)> = probe
                .ordered
                .into_iter()
                .map(|u| {
                    let label = candidate_label(&u, &archive.url, &mirror);
                    (u, label)
                })
                .collect();
            let mut downloaded = false;
            let mut last_error = String::from("所有下载源均连接失败");

            // Large archives (> 32 MiB remaining): use 4-8 thread Range parallel download with ETag checks.
            if archive.bytes.saturating_sub(offset) > transfer::PARALLEL_MIN_BYTES
                && (probe.range_supported || candidates.len() == 1)
                && let Some((top_url, top_label)) = candidates.first().cloned()
                && let Ok(parsed_url) = url::Url::parse(&top_url)
            {
                let start = if offset > 0
                    && saved_etag.is_some()
                    && probe.etag.is_some()
                    && saved_etag != probe.etag
                {
                    0
                } else {
                    offset
                };
                let active_etag = probe.etag.clone().or_else(|| (start > 0).then(|| saved_etag.clone()).flatten());
                let _ = write_json_atomic(
                    &meta_path,
                    &PartMeta {
                        sha256: archive.sha256.clone(),
                        bytes: archive.bytes,
                        etag: active_etag.clone(),
                    },
                );
                self.update_task(|t| {
                    t.mirror_label = top_label.clone();
                    t.message = format!("正在通过{top_label}多线程下载{step_label}…");
                });
                let append = start > 0;
                let std_file = fs::OpenOptions::new()
                    .write(true)
                    .create(true)
                    .append(append)
                    .truncate(!append)
                    .open(&part_path)
                    .map_err(|e| format!("打开下载缓存文件失败：{e}"))?;
                let mut writer = BufWriter::with_capacity(256 * 1024, tokio::fs::File::from_std(std_file));
                let mut last_tick = Instant::now();
                let mut last_bytes = start;
                let config = ParallelRangeConfig::for_transfer(start, archive.bytes, active_etag, false);
                let parallel_res = transfer::copy_parallel_ranges(
                    &http_client,
                    parsed_url,
                    &mut writer,
                    config,
                    cancel,
                    || Ok::<(), String>(()),
                    |progress: ParallelProgress| {
                        let elapsed = last_tick.elapsed();
                        let bps = if elapsed >= Duration::from_millis(250) {
                            let delta = progress.received.saturating_sub(last_bytes);
                            let rate = ((delta as f64) / elapsed.as_secs_f64()).round() as u64;
                            last_bytes = progress.received;
                            last_tick = Instant::now();
                            Some(rate)
                        } else {
                            None
                        };
                        self.update_task(|t| {
                            t.bytes = prior_bytes.saturating_add(progress.received);
                            t.total = grand_total;
                            if let Some(rate) = bps {
                                t.speed_bps = rate;
                            }
                        });
                        Ok(())
                    },
                )
                .await;
                let _ = writer.flush().await;
                drop(writer);
                match parallel_res {
                    Ok(ParallelRangeOutcome::Complete { bytes, etag }) => {
                        offset = bytes;
                        if etag.is_some() {
                            saved_etag = etag;
                        }
                        transfer::note_host_success(&top_url, None);
                        self.update_task(|t| {
                            t.bytes = prior_bytes.saturating_add(bytes);
                            t.total = grand_total;
                        });
                        downloaded = true;
                    }
                    Ok(ParallelRangeOutcome::Fallback {
                        committed,
                        retry_other_source,
                        ..
                    }) => {
                        offset = committed;
                        self.update_task(|t| {
                            t.bytes = prior_bytes.saturating_add(committed);
                            t.total = grand_total;
                        });
                        if retry_other_source && candidates.len() > 1 {
                            transfer::note_host_failure(&top_url);
                            candidates.rotate_left(1);
                        }
                    }
                    Err(CopyError::Transfer(TransferError::Cancelled)) => {
                        return Err("CANCELLED".into());
                    }
                    Err(CopyError::Transfer(_)) | Err(CopyError::Observer(_)) => {
                        offset = fs::metadata(&part_path)
                            .ok()
                            .filter(|m| m.is_file())
                            .map(|m| m.len())
                            .unwrap_or(offset);
                        if candidates.len() > 1 {
                            transfer::note_host_failure(&top_url);
                            candidates.rotate_left(1);
                        }
                    }
                }
            }

            if !downloaded {
                'retry_rounds: for round in 0..=3 {
                    for (candidate_url, mirror_label) in &candidates {
                        if cancel.is_cancelled() {
                            return Err("CANCELLED".into());
                        }
                        self.update_task(|t| {
                            t.mirror_label = mirror_label.clone();
                            t.message = if round == 0 {
                                format!("正在通过{mirror_label}下载{step_label}…")
                            } else {
                                format!("连接波动，正在通过{mirror_label}重试下载{step_label}（{round}/3）…")
                            };
                        });
                        let mut headers = HeaderMap::new();
                        if offset > 0
                            && let Ok(val) = format!("bytes={offset}-").parse()
                        {
                            headers.insert(RANGE, val);
                            if let Some(etag) = &saved_etag
                                && let Ok(etag_val) = etag.parse()
                            {
                                headers.insert(IF_RANGE, etag_val);
                            }
                        }
                        let response = tokio::select! {
                            biased;
                            _ = cancel.cancelled() => return Err("CANCELLED".into()),
                            res = tokio::time::timeout(Duration::from_secs(15), http_client.get(candidate_url).headers(headers).send()) => {
                                match res {
                                    Ok(Ok(r)) => r,
                                    Ok(Err(e)) => {
                                        transfer::note_host_failure(candidate_url);
                                        last_error = format!("{mirror_label}连接失败：{e}");
                                        continue;
                                    }
                                    Err(_) => {
                                        transfer::note_host_failure(candidate_url);
                                        last_error = format!("{mirror_label}连接超时");
                                        continue;
                                    }
                                }
                            }
                        };
                        let status = response.status();
                        if !status.is_success() {
                            if status.as_u16() == 416 && offset > 0 {
                                let _ = fs::remove_file(&part_path);
                                offset = 0;
                                saved_etag = None;
                            }
                            transfer::note_host_failure(candidate_url);
                            last_error = format!("{mirror_label}返回 HTTP {}", status.as_u16());
                            continue;
                        }
                        let total = archive.bytes;
                        let Some(start) = download_offset(&response, offset, total) else {
                            transfer::note_host_failure(candidate_url);
                            last_error = format!("{mirror_label} 返回的下载范围或长度与索引不匹配");
                            continue;
                        };
                        if let Some(resp_etag) = transfer::strong_etag(response.headers()) {
                            saved_etag = Some(resp_etag);
                            let _ = write_json_atomic(
                                &meta_path,
                                &PartMeta {
                                    sha256: archive.sha256.clone(),
                                    bytes: archive.bytes,
                                    etag: saved_etag.clone(),
                                },
                            );
                        }
                        offset = start;
                        let append = offset > 0;
                        let std_file = fs::OpenOptions::new()
                            .write(true)
                            .create(true)
                            .append(append)
                            .truncate(!append)
                            .open(&part_path)
                            .map_err(|e| format!("打开下载缓存文件失败：{e}"))?;
                        let mut writer = BufWriter::with_capacity(256 * 1024, tokio::fs::File::from_std(std_file));
                        let mut stream = response.bytes_stream();
                        let mut received = offset;
                        let mut window_bytes = 0u64;
                        let mut last_tick = Instant::now();
                        let mut stream_err = None;

                        loop {
                            let next_chunk = tokio::select! {
                                biased;
                                _ = cancel.cancelled() => {
                                    let _ = writer.flush().await;
                                    self.update_task(|t| t.bytes = prior_bytes.saturating_add(received));
                                    return Err("CANCELLED".into());
                                }
                                item = tokio::time::timeout(Duration::from_secs(30), stream.next()) => item,
                            };
                            match next_chunk {
                                Ok(Some(Ok(chunk))) => {
                                    let n = chunk.len() as u64;
                                    if received.saturating_add(n) > total {
                                        stream_err = Some(format!("{mirror_label} 返回的下载数据超过索引大小"));
                                        break;
                                    }
                                    if let Err(e) = writer.write_all(&chunk).await {
                                        stream_err = Some(format!("写入磁盘失败：{e}"));
                                        break;
                                    }
                                    received += n;
                                    window_bytes += n;
                                    let elapsed = last_tick.elapsed();
                                    if elapsed >= Duration::from_millis(250) {
                                        let bps = ((window_bytes as f64) / elapsed.as_secs_f64()).round() as u64;
                                        self.update_task(|t| {
                                            t.bytes = prior_bytes.saturating_add(received);
                                            t.total = grand_total;
                                            t.speed_bps = bps;
                                        });
                                        window_bytes = 0;
                                        last_tick = Instant::now();
                                    }
                                }
                                Ok(Some(Err(e))) => {
                                    stream_err = Some(format!("{mirror_label}传输中断：{e}"));
                                    break;
                                }
                                Ok(None) => break,
                                Err(_) => {
                                    stream_err = Some(format!("{mirror_label}读取超时"));
                                    break;
                                }
                            }
                        }
                        writer.flush().await.map_err(|e| format!("刷盘失败：{e}"))?;
                        drop(writer);
                        offset = received;
                        self.update_task(|t| {
                            t.bytes = prior_bytes.saturating_add(received);
                            t.total = grand_total;
                        });

                        if let Some(err) = stream_err {
                            transfer::note_host_failure(candidate_url);
                            last_error = err;
                            continue;
                        }
                        if received != archive.bytes {
                            transfer::note_host_failure(candidate_url);
                            last_error = format!("{mirror_label}下载不完整（{received}/{} 字节）", archive.bytes);
                            continue;
                        }
                        transfer::note_host_success(candidate_url, None);
                        downloaded = true;
                        break 'retry_rounds;
                    }
                    if round < 3 {
                        tokio::select! {
                            biased;
                            _ = cancel.cancelled() => return Err("CANCELLED".into()),
                            _ = tokio::time::sleep(Duration::from_secs(1 << round)) => {}
                        }
                    }
                }
            }
            if !downloaded {
                return Err(format!("下载{step_label}失败：{last_error}"));
            }
        }

        // Verify SHA-256 of completed archive.
        self.update_task(|t| {
            t.phase = "verifying".into();
            t.speed_bps = 0;
            t.message = format!("正在校验{step_label}完整性（SHA-256）…");
        });
        let verify_path = part_path.clone();
        let verify_cancel = cancel.clone();
        let expected_sha = archive.sha256.clone();
        let actual_sha = tokio::task::spawn_blocking(move || -> Result<String, String> {
            use std::io::Read;
            let mut file = fs::File::open(&verify_path).map_err(|e| format!("读取下载包失败：{e}"))?;
            let mut hasher = Sha256::new();
            let mut buf = vec![0u8; 512 * 1024];
            loop {
                if verify_cancel.is_cancelled() {
                    return Err("CANCELLED".into());
                }
                let n = file.read(&mut buf).map_err(|e| format!("校验读取失败：{e}"))?;
                if n == 0 {
                    break;
                }
                hasher.update(&buf[..n]);
            }
            Ok(hex::encode(hasher.finalize()))
        })
        .await
        .map_err(|_| "校验任务异常中断".to_string())??;
        if !actual_sha.eq_ignore_ascii_case(&expected_sha) {
            let _ = fs::remove_file(&part_path);
            let _ = fs::remove_file(&meta_path);
            return Err(format!("{step_label}完整性校验不通过，已清理损坏缓存，请重新下载"));
        }
        Ok((part_path, meta_path))
    }

    async fn install_one(
        self: &Arc<Self>,
        pack_id: &str,
        remote: &RemotePack,
        cancel: &CancellationToken,
        mirror: Option<&str>,
    ) -> Result<(), String> {
        let pack_root = self.root.join(pack_id);
        let current_dir = pack_root.join("current");
        let installed_rec: Option<InstalledRecord> = if current_dir.is_dir() {
            read_json_file(&pack_root.join("installed.json"))
        } else {
            None
        };

        // Plan either delta patch chain (for eligible installed base) or full base (+ optional trailing patches).
        let delta_chain: Option<Vec<RemotePatch>> = installed_rec
            .as_ref()
            .and_then(|rec| resolve_patch_chain(remote, &rec.version))
            .filter(|chain| chain.iter().all(|p| validate_patch(p)))
            .map(|chain| chain.into_iter().cloned().collect());

        let base_patches: Vec<RemotePatch> = if delta_chain.is_none() {
            let base_ver = effective_base_version(remote);
            if base_ver != remote.version {
                let Some(chain) = resolve_patch_chain(remote, base_ver) else {
                    return Err(format!("{pack_id} 资源的增量补丁链不完整，无法从基础版本 {base_ver} 升级到 {}", remote.version));
                };
                if !chain.iter().all(|p| validate_patch(p)) {
                    return Err(format!("{pack_id} 资源的增量补丁校验信息无效"));
                }
                chain.into_iter().cloned().collect()
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };

        let label = if pack_id == "portraits" { "人物高清立绘包" } else { "场景样张资源库" };
        let is_delta = delta_chain.is_some();
        let patches_to_apply: Vec<RemotePatch> = delta_chain.unwrap_or(base_patches);
        let grand_total: u64 = if is_delta {
            patches_to_apply.iter().map(|p| p.archive.bytes).sum()
        } else {
            remote.archive.bytes
                + patches_to_apply.iter().map(|p| p.archive.bytes).sum::<u64>()
        };

        self.update_task(|t| {
            t.pack_id = Some(pack_id.to_owned());
            t.bytes = 0;
            t.total = grand_total;
            t.files_done = 0;
            t.files_total = if is_delta {
                patches_to_apply.iter().map(|p| p.file_count).sum()
            } else {
                remote.file_count
            };
        });

        let mut downloaded_files: Vec<(PathBuf, PathBuf)> = Vec::new();
        let mut prior_bytes = 0u64;

        let base_archive_path = if !is_delta {
            let step_label = if patches_to_apply.is_empty() {
                label.to_owned()
            } else {
                format!("{label}基础包")
            };
            let pair = self
                .download_and_verify_archive(
                    pack_id,
                    &remote.archive,
                    &step_label,
                    prior_bytes,
                    grand_total,
                    mirror,
                    cancel,
                )
                .await?;
            prior_bytes = prior_bytes.saturating_add(remote.archive.bytes);
            let path = pair.0.clone();
            downloaded_files.push(pair);
            Some(path)
        } else {
            None
        };

        let mut patch_archives: Vec<(RemotePatch, PathBuf)> = Vec::with_capacity(patches_to_apply.len());
        let patch_total = patches_to_apply.len();
        for (idx, patch) in patches_to_apply.into_iter().enumerate() {
            let step_label = if patch_total > 1 {
                format!("{label}增量补丁 ({}/{patch_total})", idx + 1)
            } else {
                format!("{label}增量补丁")
            };
            let stem = format!("{pack_id}-delta-{}-to-{}", patch.from_version, patch.to_version);
            let pair = self
                .download_and_verify_archive(
                    &stem,
                    &patch.archive,
                    &step_label,
                    prior_bytes,
                    grand_total,
                    mirror,
                    cancel,
                )
                .await?;
            prior_bytes = prior_bytes.saturating_add(patch.archive.bytes);
            let path = pair.0.clone();
            downloaded_files.push(pair);
            patch_archives.push((patch, path));
        }

        // Extract / overlay into isolated staging dir, then atomically swap into current.
        let staging_dir = pack_root.join(format!("staging-{}", uuid::Uuid::new_v4()));
        let previous_dir = pack_root.join(format!("previous-{}", uuid::Uuid::new_v4()));
        let kind = if pack_id == "portraits" {
            PackKind::Portraits
        } else {
            PackKind::Showcase
        };

        if let Some(base_path) = base_archive_path {
            // Note: when trailing patches exist, base archive's raw file_count/bytes come from itself only
            // when base_version == version; if base_version != version we verify archive entries against MAX limits.
            let expected_base = if patch_archives.is_empty() {
                (remote.file_count, remote.bytes)
            } else {
                // Base archive's exact file count may differ from final patched manifest; use archive byte bound.
                (0, remote.archive.bytes)
            };
            self.update_task(|t| {
                t.phase = "extracting".into();
                t.files_done = 0;
                t.files_total = remote.file_count;
                t.message = format!("正在解压安装{label}…");
            });
            let extract_dest = staging_dir.clone();
            let extract_cancel = cancel.clone();
            let progress_service = Arc::clone(self);
            tokio::task::spawn_blocking(move || {
                if expected_base.0 > 0 {
                    archive::extract_pack(
                        &base_path,
                        &extract_dest,
                        kind,
                        expected_base,
                        &extract_cancel,
                        |done, total| {
                            progress_service.update_task(|t| {
                                t.files_done = done;
                                t.files_total = total;
                            });
                        },
                    )?;
                } else {
                    archive::extract_pack_unbounded(
                        &base_path,
                        &extract_dest,
                        kind,
                        expected_base.1,
                        &extract_cancel,
                        |done, total| {
                            progress_service.update_task(|t| {
                                t.files_done = done;
                                t.files_total = total;
                            });
                        },
                    )?;
                }
                Ok::<(), String>(())
            })
            .await
            .map_err(|_| "解压任务异常中断".to_string())?
            .inspect_err(|_| {
                let _ = fs::remove_dir_all(&staging_dir);
            })?;
        } else {
            self.update_task(|t| {
                t.phase = "extracting".into();
                t.files_done = 0;
                t.files_total = patch_archives.iter().map(|(p, _)| p.file_count).sum();
                t.message = format!("正在准备{label}增量合并环境…");
            });
            let clone_src = current_dir.clone();
            let clone_dst = staging_dir.clone();
            let clone_cancel = cancel.clone();
            tokio::task::spawn_blocking(move || {
                archive::clone_tree_hardlink_or_copy(&clone_src, &clone_dst, &clone_cancel)
            })
            .await
            .map_err(|_| "准备增量暂存目录异常中断".to_string())?
            .inspect_err(|_| {
                let _ = fs::remove_dir_all(&staging_dir);
            })?;
        }

        // Apply incremental patch overlays in order.
        for (idx, (patch, patch_path)) in patch_archives.into_iter().enumerate() {
            if cancel.is_cancelled() {
                let _ = fs::remove_dir_all(&staging_dir);
                return Err("CANCELLED".into());
            }
            self.update_task(|t| {
                t.phase = "extracting".into();
                t.files_done = 0;
                t.files_total = patch.file_count;
                t.message = if patch_total > 1 {
                    format!("正在合并{label}增量补丁 ({}/{patch_total})…", idx + 1)
                } else {
                    format!("正在合并{label}增量补丁…")
                };
            });
            let dest = staging_dir.clone();
            let extract_cancel = cancel.clone();
            let progress_service = Arc::clone(self);
            tokio::task::spawn_blocking(move || {
                archive::apply_removed_files(&dest, kind, &patch.removed_files)?;
                archive::extract_pack_overlay(
                    &patch_path,
                    &dest,
                    kind,
                    (patch.file_count, patch.bytes),
                    &extract_cancel,
                    |done, total| {
                        progress_service.update_task(|t| {
                            t.files_done = done;
                            t.files_total = total;
                        });
                    },
                )?;
                Ok::<(), String>(())
            })
            .await
            .map_err(|_| "合并增量补丁任务异常中断".to_string())?
            .inspect_err(|_| {
                let _ = fs::remove_dir_all(&staging_dir);
            })?;
        }

        if cancel.is_cancelled() {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err("CANCELLED".into());
        }
        if kind == PackKind::Showcase && !staging_dir.join("manifest.json").is_file() {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err("合并后的样张资源缺少 manifest.json".into());
        }

        let measure_dir = staging_dir.clone();
        let (file_count, extracted_bytes) = tokio::task::spawn_blocking(move || archive::measure_tree(&measure_dir))
            .await
            .map_err(|_| "统计资源目录异常中断".to_string())?
            .inspect_err(|_| {
                let _ = fs::remove_dir_all(&staging_dir);
            })?;

        self.update_task(|t| {
            t.phase = "switching".into();
            t.message = format!("正在启用{label}…");
        });
        let final_sha = remote
            .patches
            .last()
            .map(|p| p.archive.sha256.clone())
            .unwrap_or_else(|| remote.archive.sha256.clone());
        let swap_res = (|| -> Result<(), String> {
            let had_current = current_dir.exists();
            if had_current {
                fs::rename(&current_dir, &previous_dir).map_err(|e| format!("切换旧资源目录失败：{e}"))?;
            }
            if let Err(e) = fs::rename(&staging_dir, &current_dir) {
                if had_current {
                    let _ = fs::rename(&previous_dir, &current_dir);
                }
                return Err(format!("启用新资源目录失败：{e}"));
            }
            if let Err(error) = write_json_atomic(
                &pack_root.join("installed.json"),
                &InstalledRecord {
                    version: remote.version.clone(),
                    sha256: final_sha,
                    bytes: extracted_bytes,
                    file_count,
                    installed_at: now_ms(),
                },
            ) {
                fs::rename(&current_dir, &staging_dir)
                    .map_err(|e| format!("{error}；撤回新资源目录失败：{e}"))?;
                if had_current {
                    fs::rename(&previous_dir, &current_dir)
                        .map_err(|e| format!("{error}；恢复旧资源目录失败：{e}"))?;
                }
                return Err(error);
            }
            if had_current {
                let _ = fs::remove_dir_all(&previous_dir);
            }
            Ok(())
        })();
        if let Err(e) = swap_res {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(e);
        }
        for (part, meta) in downloaded_files {
            let _ = fs::remove_file(&part);
            let _ = fs::remove_file(&meta);
        }
        Ok(())
    }
}
