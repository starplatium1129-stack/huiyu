use super::*;

impl Storage {
    pub async fn export_portable_backup(
        &self,
        id: String,
        target: PathBuf,
        job: Arc<crate::workspace_jobs::Job>,
    ) -> Result<Value> {
        let root = self.root.as_ref().clone();
        let workspace_id = self.workspace_id.to_string();
        tokio::task::spawn_blocking(move || {
            backup::portable::export(root, workspace_id, id, target, job)
        })
        .await
        .map_err(|_| unavailable())?
    }
    pub async fn import_portable_backup(
        source: PathBuf,
        destination: PathBuf,
        id: String,
        principal: String,
        job: Arc<crate::workspace_jobs::Job>,
    ) -> Result<Value> {
        tokio::task::spawn_blocking(move || {
            backup::portable::import(source, destination, id, principal, job)
        })
        .await
        .map_err(|_| unavailable())?
    }
    pub async fn open(root: PathBuf, workspace_id: String, create: bool) -> Result<Self> {
        let epoch = uuid::Uuid::new_v4().to_string();
        let storage_root = Arc::new(root.clone());
        let (sender, receiver) = mpsc::channel(64);
        let (opened, ready) = oneshot::channel();
        let (id, thread_epoch) = (workspace_id.clone(), epoch.clone());
        let weak_sender = sender.downgrade();
        let derivatives = Arc::new(thumbnail::Cache::default());
        let gallery_catalog = Arc::new(std::sync::Mutex::new(None));
        let gallery_page_count = Arc::new(std::sync::Mutex::new(lru::LruCache::new(
            std::num::NonZeroUsize::new(64).unwrap(),
        )));
        let derivative_cache = derivatives.clone();
        let worker_catalog = gallery_catalog.clone();
        let worker_page_count = gallery_page_count.clone();
        let verification = Arc::new(verification::Verifier::new());
        let worker_verification = verification.clone();
        let task_events = Arc::new(task_events::Hub::default());
        let worker_events = task_events.clone();
        std::thread::Builder::new()
            .name("workspace-sqlite".into())
            .spawn(move || {
                worker::run(
                    root,
                    id,
                    thread_epoch,
                    create,
                    receiver,
                    opened,
                    weak_sender,
                    derivative_cache,
                    worker_catalog,
                    worker_page_count,
                    worker_verification,
                    worker_events,
                )
            })?;
        ready.await.map_err(|_| unavailable())??;
        Ok(Self {
            sender,
            task_events,
            workspace_id: workspace_id.into(),
            runtime_epoch: epoch.into(),
            root: storage_root,
            native_images: None,
            verification,
            thumbnails: Arc::new(readers::Activity::new()),
            readers: Arc::new(readers::Pool::new()),
            derivatives,
            gallery_catalog,
            gallery_page_count,
            result_writes: result_commit::Admission::new(),
            search_warming: Arc::new(AtomicBool::new(false)),
            jobs: Arc::default(),
        })
    }
    pub fn subscribe_task_list(&self, principal: &str) -> TaskListEvents {
        self.task_events.subscribe(principal)
    }
    pub fn notify_task_progress(&self, principal: &str, id: &str) {
        self.task_events.progress(principal, id);
    }
    pub fn workspace_id(&self) -> &str {
        &self.workspace_id
    }
    pub fn with_native_images(mut self, library: PathBuf) -> Self {
        self.native_images = Some(Arc::new(library));
        self
    }
    pub fn runtime_epoch(&self) -> &str {
        &self.runtime_epoch
    }
    pub async fn request(&self, command: Value, principal: &str) -> Result<Value> {
        self.request_job(command, principal, None).await
    }
    pub async fn request_job(
        &self,
        command: Value,
        principal: &str,
        job: Option<Arc<crate::workspace_jobs::Job>>,
    ) -> Result<Value> {
        self.request_payload(command, principal, job, None).await
    }
    pub async fn upload_chunk(
        &self,
        command: Value,
        bytes: Bytes,
        principal: &str,
    ) -> Result<Value> {
        self.request_payload(command, principal, None, Some(bytes))
            .await
    }
    async fn request_payload(
        &self,
        command: Value,
        principal: &str,
        job: Option<Arc<crate::workspace_jobs::Job>>,
        bytes: Option<Bytes>,
    ) -> Result<Value> {
        if principal.is_empty() {
            return Err(ApiError::new(
                401,
                "UNAUTHORIZED",
                "Desktop principal is required",
            ));
        }
        if command["kind"] == "readThumbnail" {
            return thumbnail::read(self, &command).await;
        }
        if matches!(
            command["kind"].as_str(),
            Some(
                "searchArtworks"
                    | "readArtworkRecentIndex"
                    | "readGalleryPage"
                    | "readGalleryCatalog"
            )
        ) {
            return artwork_index::request(self, command).await;
        }
        if matches!(
            command["kind"].as_str(),
            Some("listArtworks" | "getArtwork" | "getArtworks" | "listProjects" | "searchChatMemories")
        ) {
            validate_operation_id(&command)?;
            return self.read(move |context| records::read(context, &command)).await;
        }
        if matches!(
            command["kind"].as_str(),
            Some(
                "status"
                    | "readArtworkExportPage"
                    | "getOperation"
                    | "countMedia"
                    | "profile.readSettings"
                    | "profile.readChat"
                    | "profile.readChatArchive"
                    | "profile.readDrafts"
                    | "studio.list"
                    | "studio.get"
                    | "studio.videoList"
                    | "studio.videoPending"
                    | "studio.videoOwners"
                    | "studio.videoRun"
                    | "studio.exportPending"
                    | "studio.exportList"
                    | "imageBatch.get"
                    | "imageBatch.input"
            )
        ) {
            let principal = principal.to_owned();
            return self
                .read(move |context| context.execute_read(&command, &principal))
                .await;
        }
        let mutation = !is_read(command["kind"].as_str().unwrap_or(""));
        let cancellation = job
            .as_ref()
            .map(|job| job.cancel.clone())
            .unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
        let _cancel_on_drop = job.is_none().then(|| CancelOnDrop(cancellation.clone()));
        let (reply, result) = oneshot::channel();
        let permit = if result_commit::is_write(&command) {
            Some(self.result_writes.acquire(result_commit::is_commit(&command)).await?)
        } else {
            None
        };
        let work = Work::Request(
            command,
            principal.into(),
            cancellation,
            reply,
            permit,
            job,
            bytes,
        );
        self.sender.send(work).await.map_err(|_| unavailable())?;
        result.await.map_err(|_| {
            if mutation {
                commit_unknown()
            } else {
                unavailable()
            }
        })?
    }
    pub async fn task(
        &self,
        command: crate::task_contract::TaskCommand,
        principal: &str,
    ) -> Result<Value> {
        if command.is_read() {
            let principal = principal.to_owned();
            return self.read(move |context| tasks::query(context, &principal, command)).await;
        }
        let cancel = CancelOnDrop(Arc::new(AtomicBool::new(false)));
        let (reply, result) = oneshot::channel();
        self.sender
            .send(Work::Task(
                command,
                principal.into(),
                cancel.0.clone(),
                reply,
            ))
            .await
            .map_err(|_| unavailable())?;
        result.await.map_err(|_| commit_unknown())?
    }
    pub async fn patch_task(
        &self,
        id: &str,
        revision: i64,
        patch: crate::task_contract::TaskPatch,
        principal: &str,
    ) -> Result<crate::task_contract::TaskRecord> {
        let cancel = CancelOnDrop(Arc::new(AtomicBool::new(false)));
        let (reply, result) = oneshot::channel();
        self.sender
            .send(Work::TaskPatch(
                id.into(),
                revision,
                patch,
                principal.into(),
                cancel.0.clone(),
                reply,
            ))
            .await
            .map_err(|_| unavailable())?;
        result.await.map_err(|_| commit_unknown())?
    }
    pub async fn task_record(
        &self,
        task_id: &str,
        principal: &str,
    ) -> Result<Option<crate::task_contract::TaskRecord>> {
        self.task_record_lookup(tasks::RecordKey::Id(task_id.into()), principal)
            .await
    }
    pub async fn task_record_by_request(
        &self,
        request_key: &str,
        principal: &str,
    ) -> Result<Option<crate::task_contract::TaskRecord>> {
        self.task_record_lookup(tasks::RecordKey::Request(request_key.into()), principal)
            .await
    }
    async fn task_record_lookup(
        &self,
        key: tasks::RecordKey,
        principal: &str,
    ) -> Result<Option<crate::task_contract::TaskRecord>> {
        let principal = principal.to_owned();
        self.read(move |context| tasks::read_record(context, &principal, &key)).await
    }
    pub async fn task_recovery_page(
        &self,
        query: crate::task_contract::TaskListQuery,
        principal: &str,
    ) -> Result<RecoveryPage> {
        let principal = principal.to_owned();
        self.read(move |context| tasks::read_recovery_page(context, &principal, query)).await
    }
    pub async fn task_result_reference(
        &self,
        task_id: &str,
        index: u64,
        principal: &str,
    ) -> Result<ResultReference> {
        let (principal, task_id) = (principal.to_owned(), task_id.to_owned());
        self.read(move |context| tasks::read_result_reference(context, &principal, &task_id, index)).await
    }
    pub async fn task_revision(
        &self,
        task_id: &str,
        principal: &str,
    ) -> Result<Option<i64>> {
        let (principal, task_id) = (principal.to_owned(), task_id.to_owned());
        self.read(move |context| tasks::read_revision(context, &principal, &task_id)).await
    }
    pub async fn begin_task_result_import(
        &self,
        task_id: &str,
        index: u64,
        alias: &str,
        lease_id: &str,
        principal: &str,
    ) -> Result<ResultReference> {
        let value = self
            .request(
                json!({"kind":"task.result.import.begin",
            "taskId":task_id,"index":index,"alias":alias,"leaseId":lease_id}),
                principal,
            )
            .await?;
        serde_json::from_value(value).map_err(Into::into)
    }
    pub async fn begin_workspace_media_import(
        &self,
        alias: &str,
        lease_id: &str,
        principal: &str,
        expected: Option<(&str, u64)>,
    ) -> Result<crate::task_contract::ResultRef> {
        let value = self
            .request(
                json!({"kind":"task.result.import.workspace","alias":alias,"leaseId":lease_id,
                    "expected":expected.map(|(sha256,bytes)|json!({"sha256":sha256,"bytes":bytes}))}),
                principal,
            )
            .await?;
        serde_json::from_value(value).map_err(Into::into)
    }
    pub async fn end_task_result_import(
        &self,
        lease_id: &str,
        principal: &str,
    ) -> Result<()> {
        self.request(
            json!({"kind":"task.result.import.end","leaseId":lease_id}),
            principal,
        )
        .await?;
        Ok(())
    }
    pub async fn stage_task_file(
        &self,
        path: PathBuf,
        bytes: u64,
    ) -> Result<(TaskMediaSource, String)> {
        let (staged, hash) = self
            .verification
            .stage(self.root.clone(), path, bytes, self.sender.clone())
            .await?;
        Ok((TaskMediaSource::Staged(staged), hash))
    }
    pub async fn task_media_copy(
        &self,
        command: Value,
        source: TaskMediaSource,
        principal: &str,
    ) -> Result<Value> {
        let cancel = CancelOnDrop(Arc::new(AtomicBool::new(false)));
        let (reply, result) = oneshot::channel();
        let permit = self.result_writes.acquire(true).await?;
        self.sender
            .send(Work::TaskMediaCopy(
                command,
                source,
                principal.into(),
                cancel.0.clone(),
                reply,
                permit,
            ))
            .await
            .map_err(|_| unavailable())?;
        result.await.map_err(|_| commit_unknown())?
    }
    pub async fn media(&self, alias: &str) -> Result<Media> {
        Ok(self.open_media(alias).await?.media)
    }
    pub async fn media_derivative(
        &self,
        alias: &str,
        width: Option<u64>,
        version_hash: Option<&str>,
        matches_tag: impl FnOnce(&str) -> bool,
    ) -> Result<Option<DerivativeResponse>> {
        thumbnail::read_binary(self, alias, width, version_hash, matches_tag).await
    }
    pub async fn media_thumbnail(
        &self,
        alias: &str,
        tier: ThumbnailTier,
        version_hash: Option<&str>,
        matches_tag: impl FnOnce(&str) -> bool,
    ) -> Result<Option<ThumbnailResponse>> {
        thumbnail::ladder::read(self, alias, tier, version_hash, matches_tag).await
    }
    pub async fn open_media(&self, alias: &str) -> Result<OpenedMedia> {
        let media = self.lookup_media(alias).await?;
        self.verification
            .verify(self.root.clone(), media, self.sender.clone())
            .await
    }
    pub async fn finish_media(&self, alias: &str, source: OpenedMedia) -> Result<()> {
        let media = self.lookup_media(alias).await?;
        self.verification
            .finish(self.root.clone(), source, media, self.sender.clone())
            .await
    }
    pub(super) async fn lookup_media(&self, alias: &str) -> Result<Media> {
        let alias = alias.to_owned();
        self.read(move |context| context.lookup_media(&alias)).await
    }
    pub async fn close(&self) -> Result<()> {
        self.jobs.cancel_all();
        // Wake input/result writers outside the actor before draining admitted work.
        self.result_writes.close();
        self.derivatives.1.close();
        self.jobs.close().await;
        self.verification.close().await;
        self.thumbnails.close().await;
        self.readers.close().await;
        let (reply, result) = oneshot::channel();
        if self.sender.send(Work::Close(reply)).await.is_err() {
            return Ok(());
        }
        result.await.unwrap_or(Ok(()))
    }
}
