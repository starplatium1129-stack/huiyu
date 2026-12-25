mod http;
use super::{
    Error, Result, Value, config::cancelled, fs, json, lease, lifecycle::Operation, manifest,
    policy,
};
use crate::download_transport::{
    self as transfer, CopyError, CopyEvent, Error as TransferError, ParallelProgress,
    ParallelRangeConfig, ParallelRangeOutcome,
};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::io::{AsyncWriteExt, BufWriter};
use tokio_util::sync::CancellationToken;
fn strong(value: Option<&str>) -> Option<String> {
    value
        .filter(|value| {
            value.starts_with('"')
                && value.ends_with('"')
                && value.len() >= 2
                && !value.contains(['\r', '\n'])
        })
        .map(str::to_owned)
}
async fn matches(op: &Operation, path: PathBuf, entry: manifest::Entry) -> Result<bool> {
    let cancel = op.cancel.clone();
    super::blocking(move || fs::file_matches(&path, &entry, &cancel)).await
}
fn publish(op: &Operation, partial: &Path, target: &Path, entry: &manifest::Entry) -> Result<()> {
    cancelled(&op.cancel)?;
    fs::ensure(target.parent().unwrap())?;
    fs::safe(partial, false, false)?;
    fs::remove(target)?;
    std::fs::rename(partial, target)?;
    fs::sync(target.parent().unwrap())?;
    op.event("downloaded", json!({"path":entry.path}))
}
fn is_retryable_transfer(cause: &TransferError) -> bool {
    transfer::is_retryable_error(cause)
}

fn open_partial(partial: &Path, start: u64) -> Result<BufWriter<tokio::fs::File>> {
    fs::safe(partial, true, false)?;
    let mut options = std::fs::OpenOptions::new();
    options
        .write(true)
        .create(true)
        .append(start > 0)
        .truncate(start == 0);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let opened = options.open(partial)?;
    fs::safe(partial, false, false)?;
    if crate::file_identity::opened(&opened)? != crate::file_identity::path(partial, false)? {
        return Err(Error::new("FILE_CHANGED", "Partial changed while opening"));
    }
    Ok(BufWriter::with_capacity(
        256 * 1024,
        tokio::fs::File::from_std(opened),
    ))
}

async fn entry(
    op: &Operation,
    client: &reqwest::Client,
    release: &Value,
    pack: &Path,
    parts: &Path,
    entry: &manifest::Entry,
) -> Result<()> {
    let target = fs::child(pack, &entry.path)?;
    if matches(op, target.clone(), entry.clone()).await? {
        return op.event("download-reused", json!({"path":entry.path}));
    }
    let key = super::digest(&entry.path);
    let partial = parts.join(format!("{key}.part"));
    let checkpoint = parts.join(format!("{key}.json"));
    let source_url = policy::source_url(release, &release["source"], &entry.path)?;

    let mut parallel_allowed = entry.bytes > transfer::PARALLEL_MIN_BYTES;
    const MAX_RETRIES: usize = 3;

    for attempt in 0..=MAX_RETRIES {
        op.check()?;
        let saved = fs::json(&checkpoint, true, false)?.unwrap_or(Value::Null);
        let mut stat = fs::safe(&partial, true, false)?;
        if stat
            .as_ref()
            .is_some_and(|stat| !stat.is_file() || stat.len() > entry.bytes)
        {
            return Err(Error::new("PARTIAL_INVALID", "Invalid partial resource"));
        }
        if stat.is_some() && (saved["sha256"] != entry.sha256 || saved["bytes"] != entry.bytes) {
            fs::remove(&partial)?;
            stat = None;
        }
        let mut offset = stat.as_ref().map(|stat| stat.len()).unwrap_or(0);
        if stat.is_some() && offset == entry.bytes {
            if matches(op, partial.clone(), entry.clone()).await? {
                return publish(op, &partial, &target, entry);
            }
            fs::remove(&partial)?;
            offset = 0;
        }
        fs::space(&op.ctx.store, entry.bytes - offset + 65536)?;
        let previous = strong(saved["etag"].as_str());

        if parallel_allowed && entry.bytes.saturating_sub(offset) > transfer::PARALLEL_MIN_BYTES {
            let probe_end = entry.bytes.saturating_sub(1).min(1023);
            let mut probe_headers = reqwest::header::HeaderMap::new();
            probe_headers.insert("range", format!("bytes=0-{probe_end}").parse().unwrap());
            let probe = transfer::response(
                client,
                source_url.clone(),
                probe_headers,
                Duration::from_secs(15),
                &op.cancel,
                true,
            )
            .await;
            match probe {
                Ok(resp)
                    if transfer::partial_range(&resp, 0, probe_end, entry.bytes, None).is_ok() =>
                {
                    let etag = strong(
                        resp.headers()
                            .get("etag")
                            .and_then(|value| value.to_str().ok()),
                    );
                    drop(resp);
                    let start = if offset > 0 && previous.is_some() && etag != previous {
                        0
                    } else {
                        offset
                    };
                    fs::space(&op.ctx.store, entry.bytes - start + 65536)?;
                    fs::write_json(
                        &checkpoint,
                        &json!({"schemaVersion":1,"sha256":entry.sha256,"bytes":entry.bytes,"etag":etag}),
                    )?;
                    let mut output = open_partial(&partial, start)?;
                    let config = ParallelRangeConfig::for_transfer(start, entry.bytes, etag, true);
                    let res = transfer::copy_parallel_ranges(
                        client,
                        source_url.clone(),
                        &mut output,
                        config,
                        &op.cancel,
                        || {
                            op.check()?;
                            fs::safe(&partial, false, false).map(|_| ())
                        },
                        |progress: ParallelProgress| {
                            op.check()?;
                            op.event(
                                "download-progress",
                                json!({
                                    "path": entry.path,
                                    "bytes": progress.received,
                                    "total": entry.bytes,
                                    "resumedFrom": start
                                }),
                            )
                        },
                    )
                    .await;
                    let synced = async {
                        output.flush().await?;
                        output.get_ref().sync_all().await
                    }
                    .await;
                    drop(output);
                    match res {
                        Ok(ParallelRangeOutcome::Complete { etag: final_etag, .. }) => {
                            synced?;
                            if final_etag.is_some() {
                                let _ = fs::write_json(
                                    &checkpoint,
                                    &json!({"schemaVersion":1,"sha256":entry.sha256,"bytes":entry.bytes,"etag":final_etag}),
                                );
                            }
                            break;
                        }
                        Ok(ParallelRangeOutcome::Fallback { cause, .. }) => {
                            let _ = synced;
                            if matches!(
                                cause,
                                TransferError::Range | TransferError::Status(200 | 416)
                            ) {
                                parallel_allowed = false;
                            }
                            if is_retryable_transfer(&cause) && attempt < MAX_RETRIES {
                                tokio::select! {
                                    biased;
                                    _ = op.cancel.cancelled() => return Err(Error::new("CANCELLED", "Download cancelled")),
                                    _ = tokio::time::sleep(Duration::from_secs(1 << attempt)) => {}
                                }
                                continue;
                            }
                            parallel_allowed = false;
                            // Refresh offset after partial parallel commit before single-stream fallback.
                            offset = fs::safe(&partial, true, false)?
                                .map(|m| m.len())
                                .unwrap_or(0);
                        }
                        Err(CopyError::Transfer(cause))
                            if is_retryable_transfer(&cause) && attempt < MAX_RETRIES =>
                        {
                            let _ = synced;
                            tokio::select! {
                                biased;
                                _ = op.cancel.cancelled() => return Err(Error::new("CANCELLED", "Download cancelled")),
                                _ = tokio::time::sleep(Duration::from_secs(1 << attempt)) => {}
                            }
                            continue;
                        }
                        Err(CopyError::Transfer(cause)) => return Err(http::error(cause)),
                        Err(CopyError::Observer(cause)) => return Err(cause),
                    }
                }
                Ok(_) => {
                    parallel_allowed = false;
                }
                Err(cause) if is_retryable_transfer(&cause) && attempt < MAX_RETRIES => {
                    tokio::select! {
                        biased;
                        _ = op.cancel.cancelled() => return Err(Error::new("CANCELLED", "Download cancelled")),
                        _ = tokio::time::sleep(Duration::from_secs(1 << attempt)) => {}
                    }
                    continue;
                }
                Err(TransferError::Cancelled) => {
                    return Err(Error::new("CANCELLED", "Download cancelled"));
                }
                Err(_) => {
                    parallel_allowed = false;
                }
            }
        }

        let mut headers = reqwest::header::HeaderMap::new();
        if offset > 0 {
            headers.insert("range", format!("bytes={offset}-").parse().unwrap());
            if let Some(etag) = &previous {
                headers.insert(
                    "if-range",
                    etag.parse()
                        .map_err(|_| Error::new("PARTIAL_INVALID", "Invalid checkpoint ETag"))?,
                );
            }
        }
        let mut response = match transfer::response(
            client,
            source_url.clone(),
            headers,
            Duration::from_secs(30),
            &op.cancel,
            true,
        )
        .await
        {
            Ok(resp) => resp,
            Err(cause) if is_retryable_transfer(&cause) && attempt < MAX_RETRIES => {
                tokio::select! {
                    biased;
                    _ = op.cancel.cancelled() => return Err(Error::new("CANCELLED", "Download cancelled")),
                    _ = tokio::time::sleep(Duration::from_secs(1 << attempt)) => {}
                }
                continue;
            }
            Err(cause) => return Err(http::error(cause)),
        };
        if matches!(response.status().as_u16(), 408 | 429 | 500..=599) && attempt < MAX_RETRIES {
            drop(response);
            tokio::select! {
                biased;
                _ = op.cancel.cancelled() => return Err(Error::new("CANCELLED", "Download cancelled")),
                _ = tokio::time::sleep(Duration::from_secs(1 << attempt)) => {}
            }
            continue;
        }
        let mut start = http::range(
            &response,
            offset,
            entry.bytes,
            if offset > 0 {
                previous.as_deref()
            } else {
                None
            },
        );
        if offset > 0
            && (response.status() == reqwest::StatusCode::RANGE_NOT_SATISFIABLE
                || start
                    .as_ref()
                    .is_err_and(|error| error.code == "HTTP_RANGE"))
        {
            drop(response);
            op.check()?;
            response = http::response(
                client,
                source_url.clone(),
                reqwest::header::HeaderMap::new(),
                &op.cancel,
            )
            .await?;
            start = http::range(&response, 0, entry.bytes, None);
        }
        let start = start?;
        fs::space(&op.ctx.store, entry.bytes - start + 65536)?;
        let etag = strong(
            response
                .headers()
                .get("etag")
                .and_then(|value| value.to_str().ok()),
        );
        fs::write_json(
            &checkpoint,
            &json!({"schemaVersion":1,"sha256":entry.sha256,"bytes":entry.bytes,"etag":etag}),
        )?;
        let mut output = open_partial(&partial, start)?;
        let copied = transfer::copy(
            response,
            &mut output,
            start,
            entry.bytes,
            Duration::from_secs(30),
            &op.cancel,
            |event| {
                op.check()?;
                match event {
                    CopyEvent::BeforeWrite => fs::safe(&partial, false, false).map(|_| ()),
                    CopyEvent::AfterWrite {
                        received,
                        report: true,
                    } => op.event(
                        "download-progress",
                        json!({"path":entry.path,"bytes":received,"total":entry.bytes,"resumedFrom":start}),
                    ),
                    CopyEvent::AfterWrite { .. } => cancelled(&op.cancel),
                }
            },
        )
        .await;
        // Flush/sync even on transient stream drops so the next retry resumes via Range.
        let synced = async {
            output.flush().await?;
            output.get_ref().sync_all().await
        }
        .await;
        drop(output);
        match copied {
            Ok(_) => {
                synced?;
                break;
            }
            Err(CopyError::Transfer(cause))
                if is_retryable_transfer(&cause) && attempt < MAX_RETRIES =>
            {
                let _ = synced;
                tokio::select! {
                    biased;
                    _ = op.cancel.cancelled() => return Err(Error::new("CANCELLED", "Download cancelled")),
                    _ = tokio::time::sleep(Duration::from_secs(1 << attempt)) => {}
                }
                continue;
            }
            Err(CopyError::Transfer(cause)) => return Err(http::error(cause)),
            Err(CopyError::Observer(cause)) => return Err(cause),
        }
    }

    if !matches(op, partial.clone(), entry.clone()).await? {
        fs::remove(&partial)?;
        return Err(Error::new(
            "CONTENT_INVALID",
            "Downloaded bytes differ from approved hash",
        ));
    }
    publish(op, &partial, &target, entry)
}
pub(super) async fn run(op: Operation, client: reqwest::Client, id: String) -> Result<Value> {
    let release = policy::release(&op.ctx, &id)?;
    if release["source"]["kind"] != "http" {
        return Err(Error::new(
            "SOURCE_REQUIRED",
            "Download requires configured HTTP source",
        ));
    }
    let manifest_url = policy::source_url(&release, &release["source"], "manifest.json")?;
    cancelled(&op.cancel)?;
    op.ctx.initialize()?;
    let _lock = lease::acquire(&op.ctx, "writer", 0)?;
    let directory = fs::child(
        &op.ctx.store,
        &format!("downloads/{}", release["packageIdentity"].as_str().unwrap()),
    )?;
    let pack = directory.join("pack");
    let parts = directory.join("parts");
    let complete = directory.join("complete.json");
    let done = fs::json(&complete, true, false)?;
    if done
        .as_ref()
        .is_some_and(|done| done["packageIdentity"] == release["packageIdentity"])
    {
        let ctx = op.ctx.clone();
        let approved = release.clone();
        let cancel = op.cancel.clone();
        match super::blocking(move || policy::read_pack(&ctx, &approved, &cancel)).await {
            Ok(existing) => {
                return Ok(
                    json!({"ok":true,"kind":"resource-download-result","action":"already-downloaded","releaseId":id,"installed":false,"files":existing.manifest.entries.len()}),
                );
            }
            Err(error)
                if [
                    "CONTENT_INVALID",
                    "PACKAGE_UNAPPROVED",
                    "TARGET_MISMATCH",
                    "METADATA_INVALID",
                ]
                .contains(&error.code.as_str()) =>
            {
                fs::remove(&complete)?
            }
            Err(error) => return Err(error),
        }
    }
    let raw = http::metadata(&client, manifest_url, &op.cancel).await?;
    let delta = if release["kind"] == "delta" {
        Some(
            http::metadata(
                &client,
                policy::source_url(&release, &release["source"], "delta.json")?,
                &op.cancel,
            )
            .await?,
        )
    } else {
        None
    };
    let decoded = policy::decode(raw, delta, &release)?;
    op.check()?;
    fs::space(
        &op.ctx.store,
        decoded.raw.len() as u64
            + decoded
                .delta_raw
                .as_ref()
                .map(|bytes| bytes.len())
                .unwrap_or(0) as u64
            + 65536,
    )?;
    fs::ensure(&pack)?;
    fs::ensure(&parts)?;
    fs::clean_temps(&pack, &["manifest.json", "delta.json"])?;
    fs::atomic(&pack.join("manifest.json"), &decoded.raw)?;
    if let Some(delta) = &decoded.delta_raw {
        fs::atomic(&pack.join("delta.json"), delta)?;
    }
    let manifest = decoded.manifest;
    let files = manifest.entries.len();
    let delta = decoded.delta.is_some();
    drop((decoded.raw, decoded.delta_raw, decoded.delta));
    for resource in &manifest.entries {
        entry(&op, &client, &release, &pack, &parts, resource).await?;
    }
    let root = pack;
    let cancel = op.cancel.clone();
    super::blocking(move || {
        manifest::verify(
            &root,
            &manifest,
            if delta {
                &["manifest.json", "delta.json"]
            } else {
                &["manifest.json"]
            },
            &cancel,
        )
    })
    .await?;
    op.check()?;
    fs::write_json(
        &complete,
        &json!({"schemaVersion":1,"packageIdentity":release["packageIdentity"]}),
    )?;
    Ok(
        json!({"ok":true,"kind":"resource-download-result","action":"downloaded","releaseId":id,"installed":false,"files":files}),
    )
}
