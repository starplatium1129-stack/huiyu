use super::*;
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    path::Path,
};

impl Storage {
    pub async fn save_studio_video(
        &self,
        target: PathBuf,
        principal: String,
        project: String,
        export: String,
        version: String,
        job: Arc<crate::workspace_jobs::Job>,
    ) -> Result<Value> {
        let requested = json!({"id":export,"projectId":project,"versionId":version});
        let clip = self
            .read(move |c| studio::saved_clip(c, &principal, &requested))
            .await?;
        let alias = string(&clip, "mediaAlias")?;
        let source = self.open_media(alias).await?;
        if clip["mime"] != "video/mp4"
            || source.media.mime != "video/mp4"
            || clip["sha256"] != source.media.sha256
            || clip["bytes"].as_u64() != Some(source.media.total_bytes)
        {
            return Err(invalid("成片原件与导出记录不一致"));
        }
        let name = target
            .file_name()
            .filter(|name| {
                Path::new(name)
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("mp4"))
            })
            .ok_or_else(|| invalid("请选择 MP4 文件名"))?
            .to_owned();
        let parent = target
            .parent()
            .filter(|path| path.is_absolute())
            .ok_or_else(|| invalid("请选择有效的保存目录"))?;
        schema::safe(parent, "")?;
        let folder = std::fs::canonicalize(parent)?;
        let native = crate::file_identity::path(&folder, true)?;
        let output_path = schema::safe(&folder, &name)?;
        if output_path.exists() {
            return Err(conflict(
                "STUDIO_SAVE_EXISTS",
                "同名文件已存在，请另选文件名",
            ));
        }
        let closed = source.closed.clone();
        let bytes = source.media.total_bytes;
        let digest = source.media.sha256.clone();
        let file = source.file.try_clone().await?.into_std().await;
        let (copy_folder, copy_native, copy_job, copy_closed) =
            (folder.clone(), native.clone(), job.clone(), closed.clone());
        let pending = tokio::task::spawn_blocking(move || -> Result<tempfile::TempPath> {
            let check = || {
                copy_job.check()?;
                if copy_closed.is_cancelled() {
                    return Err(unavailable());
                }
                Ok(())
            };
            check()?;
            artwork_export::check_directory(&copy_folder, &copy_native)?;
            let (mut output, pending) = tempfile::NamedTempFile::new_in(&copy_folder)?.into_parts();
            let mut input = file;
            let mut buffer = vec![0; 1024 * 1024];
            let mut remaining = bytes;
            let mut hasher = Sha256::new();
            copy_job.progress("copying-file", 0, bytes);
            while remaining > 0 {
                check()?;
                let len = remaining.min(buffer.len() as u64) as usize;
                input.read_exact(&mut buffer[..len])?;
                output.write_all(&buffer[..len])?;
                hasher.update(&buffer[..len]);
                remaining -= len as u64;
                copy_job.progress("copying-file", bytes - remaining, bytes);
            }
            if input.read(&mut [0; 1])? != 0 || hex::encode(hasher.finalize()) != digest {
                return Err(invalid("成片校验失败，未保存文件"));
            }
            output.sync_all()?;
            check()?;
            Ok(pending)
        })
        .await
        .map_err(|_| unavailable())??;
        self.finish_media(alias, source).await?;
        job.check()?;
        if closed.is_cancelled() {
            return Err(unavailable());
        }
        artwork_export::check_directory(&folder, &native)?;
        pending.persist_noclobber(output_path).map_err(|e| {
            if e.error.kind() == std::io::ErrorKind::AlreadyExists {
                conflict("STUDIO_SAVE_EXISTS", "同名文件已存在，请另选文件名")
            } else {
                ApiError::from(e.error)
            }
        })?;
        Ok(json!({"saved":true,"bytes":bytes}))
    }
}
