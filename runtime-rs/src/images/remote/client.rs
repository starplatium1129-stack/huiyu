use super::super::*;
use super::{COMPLETION_HEADER, COMPLETION_WAIT, Completion};
use futures_util::{StreamExt, TryStreamExt, stream};
use reqwest::Method;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use transport::{RECEIPT_LIMIT, header_enabled, read_body};

const UPLOAD_PARALLELISM: usize = 2;

pub(in crate::images) struct Client {
    base: String,
    key: String,
    http: reqwest::Client,
    admission: Arc<Semaphore>,
    uploads: Semaphore,
    completion_supported: AtomicBool,
    reuse_supported: AtomicBool,
}

pub(in crate::images) fn health(client: Arc<Client>, cancel: CancellationToken)
    -> Arc<dyn huiyu_core::runtime_ports::RemoteDrawingHealth>
{
    struct RemoteProbe(Arc<Client>, CancellationToken);
    impl huiyu_core::runtime_ports::RemoteDrawingHealth for RemoteProbe {
        fn online(&self) -> futures_util::future::BoxFuture<'_, Result<bool>> {
            Box::pin(async {
                Ok(self.0.status("krea2", &self.1).await?["online"] == true)
            })
        }
    }
    Arc::new(RemoteProbe(client, cancel))
}

impl Client {
    pub fn check_family(family: &str) -> Result<()> {
        route(family).map(|_| ())
    }

    pub fn identity(&self) -> Value {
        use sha2::{Digest, Sha256};
        json!({"remote":self.base,"keyHash":hex::encode(Sha256::digest(self.key.as_bytes()))})
    }
    pub fn new(settings: &generation::native::Settings) -> Result<Self> {
        let http = crate::http_client::tune_proxy(reqwest::Client::builder())
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .pool_max_idle_per_host(8)
            .build()
            .map_err(|_| unavailable())?;
        Ok(Self {
            base: settings.remote_url.trim_end_matches('/').to_owned(),
            key: settings.remote_key.clone(),
            http,
            admission: Arc::new(Semaphore::new(4)),
            uploads: Semaphore::new(UPLOAD_PARALLELISM),
            completion_supported: AtomicBool::new(false),
            reuse_supported: AtomicBool::new(false),
        })
    }

    pub fn reserve(&self, cancel: &CancellationToken) -> Result<OwnedSemaphorePermit> {
        if cancel.is_cancelled() {
            return Err(inputs::cancelled());
        }
        self.admission.clone().try_acquire_owned().map_err(|_| {
            ApiError::new(429, "REMOTE_QUEUE_FULL", "远程绘图请求正在准备，请稍后重试")
        })
    }

    pub async fn status(&self, family: &str, cancel: &CancellationToken) -> Result<Value> {
        let mut value = self
            .json(
                Method::GET,
                &format!("/api/{}/status", route(family)?),
                None,
                cancel,
            )
            .await?;
        if value["provider"] != "native" {
            return Err(ApiError::new(
                409,
                "REMOTE_ENGINE_INVALID",
                "远端必须启用本机原生绘图引擎",
            ));
        }
        value["remote"] = json!(true);
        self.reuse_supported
            .store(value["inputReuse"] == true, Ordering::Relaxed);
        Ok(value)
    }

    pub async fn submit(
        &self,
        mut raw: Value,
        input: &Value,
        family: &str,
        originals: &[inputs::Original],
        owner: &str,
        hooks: Option<&dyn ExecutionHooks>,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        let route = route(family)?;
        if cancel.is_cancelled() {
            return Err(inputs::cancelled());
        }
        self.prepare_uploads(&mut raw, originals, route, cancel)
            .await?;
        raw["seed"] = input["seed"].clone();
        let key = uuid::Uuid::new_v4().simple().to_string();
        if let Some(hooks) = hooks {
            hooks.checkpoint(json!({"gatewayJobId":key,"provider":"native","effectiveInput":input,"remoteFamily":family})).await?;
            hooks.submitting("native".into()).await?;
        }
        raw["requestKey"] = json!(remote_request_id(&key, owner)?);
        // Do not retry an uncertain POST: the saved key is the sole recovery identity.
        self.json(
            Method::POST,
            &format!("/api/{route}/jobs"),
            Some(&raw),
            cancel,
        )
        .await?;
        if let Some(hooks) = hooks {
            hooks
                .observed(key.clone(), json!({"gatewayJobId":key,"remote":true}))
                .await?;
        }
        Ok(json!({"id":key,"provider":"native","status":"queued"}))
    }

    async fn receipt(
        &self,
        id: &str,
        owner: &str,
        family: &str,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        let remote_id = remote_request_id(id, owner)?;
        let value = self
            .json(
                Method::GET,
                &format!("/api/{}/requests/{remote_id}", route(family)?),
                None,
                cancel,
            )
            .await?;
        if value["requestKey"] != remote_id {
            return Err(protocol());
        }
        if value["found"] != true {
            return Err(ApiError::new(
                503,
                "REMOTE_REQUEST_UNKNOWN",
                "远程端未找到原请求，提交结果尚未确认",
            ));
        }
        Ok(value)
    }

    pub async fn job(
        &self,
        id: &str,
        owner: &str,
        family: &str,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        let receipt = self.receipt(id, owner, family, cancel).await?;
        Self::job_from_receipt(&receipt, id, family)
    }

    pub async fn wait_for_completion(
        &self,
        id: &str,
        owner: &str,
        family: &str,
        cancel: &CancellationToken,
    ) -> Option<Completion> {
        if !self.completion_supported.load(Ordering::Relaxed) {
            return None;
        }
        let remote_id = remote_request_id(id, owner).ok()?;
        let route = route(family).ok()?;
        let request = self
            .request(
                Method::GET,
                &format!("/api/{route}/requests/{remote_id}/completion?receipt=1&progress=1"),
            )
            .timeout(COMPLETION_WAIT + Duration::from_secs(5));
        let response = tokio::select! {
            biased;
            _ = cancel.cancelled() => return None,
            response = request.send() => response.ok()?,
        };
        if !header_enabled(&response, "x-huiyu-image-protocol")
            || !header_enabled(&response, COMPLETION_HEADER)
        {
            return None;
        }
        match response.status() {
            reqwest::StatusCode::NO_CONTENT => Some(Completion::Signalled),
            status @ (reqwest::StatusCode::OK | reqwest::StatusCode::ACCEPTED) => {
                let receipt = read_body(response, RECEIPT_LIMIT, cancel)
                    .await
                    .ok()
                    .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
                if let Some(receipt) = receipt
                    && receipt["ok"] == true
                    && receipt["found"] == true
                    && receipt["requestKey"] == remote_id
                    && ((status == reqwest::StatusCode::ACCEPTED && receipt["job"].is_object())
                        || receipt["rejected"].is_object()
                        || (receipt["job"]["upstreamSettled"] == true
                            && receipt["job"]["unknown"] == false))
                {
                    return Some(Completion::Receipt(receipt));
                }
                (status == reqwest::StatusCode::OK).then_some(Completion::Signalled)
            }
            _ => None,
        }
    }

    fn job_from_receipt(receipt: &Value, id: &str, family: &str) -> Result<Value> {
        if let Some(rejected) = receipt["rejected"].as_object() {
            let status = match rejected.get("code").and_then(Value::as_str) {
                Some("IMAGE_REQUEST_CANCELLED" | "CANCELLED") => "cancelled",
                _ => "failed",
            };
            return Ok(
                json!({"id":id,"provider":"native","status":status,"upstreamSettled":true,"unknown":false,"resultAvailable":false,"metadata":{},"code":rejected.get("code"),"error":rejected.get("message")}),
            );
        }
        if receipt["job"].is_null() {
            return Ok(
                json!({"id":id,"provider":"native","status":"queued","upstreamSettled":false,"unknown":false,"resultAvailable":false,"metadata":{},"progressText":"远程端正在准备"}),
            );
        }
        let mut job = receipt["job"].clone();
        if !job.is_object()
            || job["provider"] != "native"
            || !matches!(
                job["status"].as_str(),
                Some("queued" | "running" | "cancelling" | "succeeded" | "failed" | "cancelled")
            )
            || !job["metadata"].is_object()
        {
            return Err(protocol());
        }
        job["id"] = json!(id);
        let result_url = if job["resultAvailable"] == true {
            Some(format!("/api/{}/jobs/{id}/result", route(family)?))
        } else {
            None
        };
        job["resultUrl"] = json!(result_url);
        job["metadata"]["resultUrl"] = json!(result_url);
        job["metadata"]["remote"] = json!(true);
        Ok(job)
    }

    pub async fn observe(
        &self,
        id: &str,
        owner: &str,
        family: &str,
        completed: Option<Value>,
        cancel: &CancellationToken,
    ) -> Result<Observation> {
        let receipt = match completed {
            Some(receipt) if receipt["requestKey"] == remote_request_id(id, owner)? => receipt,
            _ => self.receipt(id, owner, family, cancel).await?,
        };
        let mut job = Self::job_from_receipt(&receipt, id, family)?;
        let status = job["status"].as_str().ok_or_else(protocol)?.to_owned();
        let settled = job["upstreamSettled"] == true;
        let unknown = job["unknown"] == true;
        let outputs = if status == "succeeded" && settled && !unknown {
            vec![
                self.download_result(&receipt["job"], family, cancel)
                    .await?,
            ]
        } else {
            vec![]
        };
        let mut metadata = job["metadata"].take();
        metadata["gatewayJobId"] = json!(id);
        Ok(Observation {
            status,
            settled,
            unknown,
            error_code: job["code"].as_str().map(str::to_owned),
            metadata,
            outputs,
        })
    }

    pub async fn result(
        &self,
        id: &str,
        owner: &str,
        family: &str,
        cancel: &CancellationToken,
    ) -> Result<Output> {
        let receipt = self.receipt(id, owner, family, cancel).await?;
        self.download_result(&receipt["job"], family, cancel).await
    }

    pub async fn cancel(
        &self,
        id: &str,
        owner: &str,
        family: &str,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        let remote_id = remote_request_id(id, owner)?;
        let receipt = self
            .json(
                Method::DELETE,
                &format!("/api/{}/requests/{remote_id}", route(family)?),
                None,
                cancel,
            )
            .await?;
        if receipt["requestKey"] == remote_id && receipt["job"].is_object() {
            return Self::job_from_receipt(&receipt, id, family);
        }
        self.job(id, owner, family, cancel).await
    }
}

fn remote_request_id(id: &str, owner: &str) -> Result<String> {
    if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(protocol());
    }
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    hash.update(b"huiyu-remote-image-request\0");
    hash.update((owner.len() as u64).to_be_bytes());
    hash.update(owner.as_bytes());
    hash.update(id.as_bytes());
    Ok(hex::encode(&hash.finalize()[..16]))
}

fn route(family: &str) -> Result<&'static str> {
    match family {
        "anima" => Ok("anima"),
        "krea2" => Ok("creative"),
        "qwen-image" => Ok("qwen"),
        "moss-image" => Ok("moss"),
        _ => Err(ApiError::new(
            501,
            "REMOTE_FAMILY_UNSUPPORTED",
            "远程原生绘图暂不支持该任务类型",
        )),
    }
}

fn unavailable() -> ApiError {
    ApiError::new(
        503,
        "REMOTE_UNAVAILABLE",
        "无法连接远程原生绘图服务，请检查地址、端口和网络",
    )
}
fn protocol() -> ApiError {
    ApiError::new(
        502,
        "REMOTE_RESPONSE_INVALID",
        "远程原生绘图服务返回的数据无效",
    )
}

mod download {
    use super::*;
    use crate::download_transport::{self, CopyError, Error};
    use reqwest::{Response, StatusCode, header};

    const MAX_RESULT: usize = 32 * 1024 * 1024;
    const READ_TIMEOUT: Duration = Duration::from_secs(60);

    impl Client {
        pub(super) async fn download_result(
            &self,
            job: &Value,
            family: &str,
            cancel: &CancellationToken,
        ) -> Result<Output> {
            if job["status"] != "succeeded" {
                return Err(ApiError::new(409, "RESULT_NOT_READY", "远程结果尚未就绪"));
            }
            let id = job["id"]
                .as_str()
                .filter(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()))
                .ok_or_else(protocol)?;
            let digest = job
                .get("resultSha256")
                .filter(|v| !v.is_null())
                .map(|value| {
                    let mut digest = [0u8; 32];
                    hex::decode_to_slice(value.as_str().ok_or_else(protocol)?, &mut digest)
                        .map_err(|_| protocol())?;
                    Ok::<_, ApiError>(digest)
                })
                .transpose()?;
            let size = job
                .get("resultBytes")
                .filter(|v| !v.is_null())
                .map(|value| value.as_u64().ok_or_else(protocol))
                .transpose()?;
            let path = format!("/api/{}/jobs/{id}/result", route(family)?);
            let get = || {
                self.request(Method::GET, &path)
                    .header(header::ACCEPT_ENCODING, "identity")
                    .timeout(READ_TIMEOUT)
            };
            let response = self.send(get(), cancel).await?;
            if response.status() != StatusCode::OK {
                return Err(protocol());
            }
            let size = size.or(download_transport::length(&response).map_err(|_| protocol())?);
            let bytes = if let Some(size) = size {
                if size == 0 || size > MAX_RESULT as u64 {
                    return Err(protocol());
                }
                let etag = response
                    .headers()
                    .get(header::ETAG)
                    .and_then(|v| v.to_str().ok())
                    .filter(|v| v.len() >= 2 && v.starts_with('"') && v.ends_with('"'))
                    .map(str::to_owned);
                let mut bytes = Vec::with_capacity(size as usize);
                let result = copy_result(response, &mut bytes, size, None, cancel).await;
                if let Err(error) = result {
                    let offset = bytes.len() as u64;
                    let Some(etag) = etag.filter(|_| {
                        offset > 0
                            && offset < size
                            && matches!(error, Error::Network | Error::Timeout | Error::Incomplete)
                    }) else {
                        return Err(transfer_error(error));
                    };
                    let resume = get()
                        .header(header::RANGE, format!("bytes={offset}-"))
                        .header(header::IF_RANGE, &etag);
                    let response = self.send(resume, cancel).await?;
                    copy_result(response, &mut bytes, size, Some(&etag), cancel)
                        .await
                        .map_err(transfer_error)?;
                }
                bytes
            } else {
                read_body(response, MAX_RESULT, cancel).await?
            };
            let bytes = Arc::new(bytes);
            crate::image_decode::validate_png_bytes(bytes.clone(), digest, cancel).await?;
            Ok(Output::Bytes {
                bytes,
                mime: "image/png".into(),
            })
        }
    }

    async fn copy_result(
        response: Response,
        bytes: &mut Vec<u8>,
        size: u64,
        etag: Option<&str>,
        cancel: &CancellationToken,
    ) -> std::result::Result<(), Error> {
        // A peer may ignore Range or replace the representation. A complete 200
        // replaces the prefix. Only a matching 206 can append to it.
        let start = download_transport::range(&response, bytes.len() as u64, size, etag)?;
        bytes.truncate(start as usize);
        download_transport::copy(response, bytes, start, size, READ_TIMEOUT, cancel, |_| {
            Ok::<_, Error>(())
        })
        .await
        .map(|_| ())
        .map_err(|error| match error {
            CopyError::Transfer(e) | CopyError::Observer(e) => e,
        })
    }

    fn transfer_error(error: Error) -> ApiError {
        match error {
            Error::Cancelled => inputs::cancelled(),
            Error::Network | Error::Timeout | Error::Incomplete => unavailable(),
            _ => protocol(),
        }
    }
}

mod transport {
    use super::*;

    impl Client {
        pub(super) async fn bytes(
            &self,
            method: Method,
            path: &str,
            body: Option<Vec<u8>>,
            content_type: &str,
            max: usize,
            cancel: &CancellationToken,
        ) -> Result<Vec<u8>> {
            let mut request =
                self.request(method, path)
                    .timeout(Duration::from_secs(if path.ends_with("/status") {
                        4
                    } else {
                        60
                    }));
            if let Some(body) = body {
                request = request.header("content-type", content_type).body(body);
            }
            read_body(self.send(request, cancel).await?, max, cancel).await
        }

        pub(super) fn request(&self, method: Method, path: &str) -> reqwest::RequestBuilder {
            self.http
                .request(method, format!("{}{path}", self.base))
                .header("x-token", &self.key)
        }

        pub(super) async fn send(
            &self,
            request: reqwest::RequestBuilder,
            cancel: &CancellationToken,
        ) -> Result<reqwest::Response> {
            let response = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(inputs::cancelled()),
                response = request.send() => response.map_err(|_| unavailable())?,
            };
            if !header_enabled(&response, "x-huiyu-image-protocol") {
                return Err(ApiError::new(
                    502,
                    "REMOTE_PROTOCOL_MISMATCH",
                    "该地址不是兼容的绘遇远程绘图端口",
                ));
            }
            let status = response.status();
            if status.is_success() {
                self.completion_supported.store(
                    header_enabled(&response, COMPLETION_HEADER),
                    Ordering::Relaxed,
                );
                return Ok(response);
            }
            let bytes = read_body(response, 64 * 1024, cancel).await?;
            let value: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            let message = value["error"]
                .as_str()
                .unwrap_or("请检查远程绘图服务、地址和连接密钥")
                .replace(&self.key, "[redacted]");
            Err(ApiError::new(
                status.as_u16(),
                "REMOTE_REQUEST_FAILED",
                message.chars().take(300).collect::<String>(),
            ))
        }

        pub(super) async fn json(
            &self,
            method: Method,
            path: &str,
            body: Option<&Value>,
            cancel: &CancellationToken,
        ) -> Result<Value> {
            let body = body.map(serde_json::to_vec).transpose()?;
            let bytes = self
                .bytes(
                    method,
                    path,
                    body,
                    "application/json",
                    RECEIPT_LIMIT,
                    cancel,
                )
                .await?;
            let value: Value = serde_json::from_slice(&bytes).map_err(|_| protocol())?;
            if value["ok"] != true {
                return Err(protocol());
            }
            Ok(value)
        }
    }

    pub(super) const RECEIPT_LIMIT: usize = 2 * 1024 * 1024;

    pub(super) async fn read_body(
        response: reqwest::Response,
        max: usize,
        cancel: &CancellationToken,
    ) -> Result<Vec<u8>> {
        let too_large = || ApiError::new(502, "REMOTE_RESPONSE_INVALID", "远程绘图返回的数据过大");
        let length = response.content_length().unwrap_or_default();
        if length > max as u64 {
            return Err(too_large());
        }
        let mut bytes = Vec::with_capacity(if response.status().is_success() {
            length as usize
        } else {
            0
        });
        let mut stream = response.bytes_stream();
        loop {
            let chunk = tokio::select! {
                _ = cancel.cancelled() => return Err(inputs::cancelled()),
                chunk = stream.next() => chunk,
            };
            let Some(chunk) = chunk else { break };
            let chunk = chunk.map_err(|_| unavailable())?;
            if chunk.len() > max - bytes.len() {
                return Err(too_large());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }

    pub(super) fn header_enabled(response: &reqwest::Response, header: &str) -> bool {
        response
            .headers()
            .get(header)
            .is_some_and(|value| value == "1")
    }
}

mod uploads {
    use super::*;
    use std::collections::HashMap;

    impl Client {
        pub(super) async fn prepare_uploads(
            &self,
            raw: &mut Value,
            originals: &[inputs::Original],
            route: &str,
            cancel: &CancellationToken,
        ) -> Result<()> {
            if originals.is_empty() {
                return Ok(());
            }
            let mut unique = HashMap::new();
            for (index, original) in originals.iter().enumerate() {
                original.input.check()?;
                unique.entry(original.input.hash.as_str()).or_insert(index);
            }
            let mut found = HashMap::<String, String>::new();
            if self.reuse_supported.load(Ordering::Relaxed) {
                let hashes = json!(unique.keys().collect::<Vec<_>>());
                match self
                    .json(
                        Method::POST,
                        super::super::upload_index::PATH,
                        Some(&hashes),
                        cancel,
                    )
                    .await
                {
                    Ok(mut value) => {
                        found =
                            serde_json::from_value(value["inputs"].take()).map_err(|_| protocol())?;
                        if found.iter().any(|(hash, name)| {
                            !unique.contains_key(hash.as_str()) || !inputs::valid_name(name)
                        }) {
                            return Err(protocol());
                        }
                    }
                    Err(error) if matches!(error.status.as_u16(), 404 | 405) => {
                        self.reuse_supported.store(false, Ordering::Relaxed);
                    }
                    Err(error) => return Err(error),
                }
            }
            let missing: Vec<_> = unique
                .into_iter()
                .filter_map(|(hash, index)| (!found.contains_key(hash)).then_some(index))
                .collect();
            let path = format!("/api/{route}/images/raw");
            let path = path.as_str();
            let mut pending = stream::iter(missing)
                .map(|index| async move {
                    self.upload(&originals[index], path, cancel)
                        .await
                        .map(|name| (originals[index].input.hash.clone(), name))
                })
                .buffer_unordered(UPLOAD_PARALLELISM);
            while let Some((hash, name)) = pending.try_next().await? {
                found.insert(hash, name);
            }
            let mut names = HashMap::new();
            for original in originals {
                names.insert(
                    original.name.as_str(),
                    found.get(&original.input.hash).ok_or_else(protocol)?,
                );
            }
            let replace = |value: &mut Value| {
                if let Some(name) = value.as_str().and_then(|key| names.get(key)) {
                    *value = json!(name);
                }
            };
            for key in ["initImage", "maskImage", "penLines"] {
                if let Some(value) = raw.get_mut(key) {
                    replace(value);
                }
            }
            if let Some(value) = raw
                .get_mut("sketchControl")
                .and_then(|control| control.get_mut("image"))
            {
                replace(value);
            }
            if let Some(references) = raw.get_mut("referenceImages").and_then(Value::as_array_mut) {
                references.iter_mut().for_each(replace);
            }
            Ok(())
        }

        async fn upload(
            &self,
            original: &inputs::Original,
            path: &str,
            cancel: &CancellationToken,
        ) -> Result<String> {
            let _permit = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(inputs::cancelled()),
                permit = self.uploads.acquire() => permit.map_err(|_| unavailable())?,
            };
            let bytes = original.input.read_verified(cancel).await?;
            let uploaded = self
                .bytes(
                    Method::POST,
                    path,
                    Some(bytes),
                    "application/octet-stream",
                    65536,
                    cancel,
                )
                .await?;
            let response: Value = serde_json::from_slice(&uploaded).map_err(|_| protocol())?;
            self.reuse_supported
                .store(response["inputReuse"] == true, Ordering::Relaxed);
            response["name"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 128)
                .map(str::to_owned)
                .ok_or_else(protocol)
        }
    }
}
