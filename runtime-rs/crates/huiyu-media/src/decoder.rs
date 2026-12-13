use huiyu_core::error::{ApiError, Result};
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::Semaphore;
use tokio_util::{sync::CancellationToken, task::TaskTracker};

pub fn closed() -> ApiError {
    ApiError::new(503, "GENERATION_CLOSED", "生成服务已关闭")
}
use huiyu_core::byte_buffer::Buffer;

const BLOCKING_THRESHOLD: usize = 512 * 1024;

pub struct Decoder {
    slots: Arc<Semaphore>,
    workers: TaskTracker,
    closed: std::sync::Mutex<bool>,
}

impl Default for Decoder {
    fn default() -> Self {
        Self {
            slots: Arc::new(Semaphore::new(2)),
            workers: TaskTracker::new(),
            closed: std::sync::Mutex::new(false),
        }
    }
}
fn cancelled(request: &CancellationToken, shutdown: &CancellationToken) -> Result<()> {
    if shutdown.is_cancelled() {
        Err(closed())
    } else if request.is_cancelled() {
        Err(ApiError::new(499, "ABORT_ERR", "上游解码已取消"))
    } else {
        Ok(())
    }
}
impl Decoder {
    async fn run<T: Send + 'static>(
        &self,
        size: usize,
        request: &CancellationToken,
        shutdown: &CancellationToken,
        decode: impl FnOnce() -> Result<T> + Send + 'static,
    ) -> Result<T> {
        cancelled(request, shutdown)?;
        if self.slots.is_closed() {
            return Err(closed());
        }
        if size < BLOCKING_THRESHOLD {
            let _work = {
                let closing = self.closed.lock().unwrap();
                if *closing {
                    return Err(closed());
                }
                self.workers.token()
            };
            let result = decode();
            cancelled(request, shutdown)?;
            return result;
        }
        let scope = request.child_token();
        let _scope = scope.clone().drop_guard();
        let permit = tokio::select! {
            biased;
            _ = shutdown.cancelled() => return Err(closed()),
            _ = scope.cancelled() => return Err(ApiError::new(499, "ABORT_ERR", "上游解码已取消")),
            permit = self.slots.clone().acquire_owned() => permit.map_err(|_| closed())?,
        };
        let worker_scope = scope.clone();
        let worker_shutdown = shutdown.clone();

        // CPU work cannot be forcibly stopped. Its permit stays with the worker,
        // including after its caller disconnects, until bounded decoding ends.
        let worker = {
            let closing = self.closed.lock().unwrap();
            if *closing {
                return Err(closed());
            }
            // Registration and tracker closure share this scope. TaskTracker
            // permits registration after close, so checking its state alone
            // would let shutdown miss a worker admitted just before closure.
            self.workers.spawn_blocking(move || {
                let _permit = permit;
                cancelled(&worker_scope, &worker_shutdown)?;
                let result = decode();
                cancelled(&worker_scope, &worker_shutdown)?;
                result
            })
        };
        let result = tokio::select! {
            biased;
            _ = shutdown.cancelled() => return Err(closed()),
            _ = scope.cancelled() => return Err(ApiError::new(499, "ABORT_ERR", "上游解码已取消")),
            result = worker => result.map_err(|_| ApiError::new(502, "UPSTREAM_DECODE_FAILED", "上游解码未完成"))?,
        };
        cancelled(request, shutdown)?;
        result
    }
    pub async fn close(&self) {
        {
            let mut closing = self.closed.lock().unwrap();
            *closing = true;
            self.slots.close();
            self.workers.close();
        }
        self.workers.wait().await;
    }
    pub async fn json(
        &self,
        status: u16,
        bytes: Buffer,
        request: &CancellationToken,
        shutdown: &CancellationToken,
    ) -> Result<Value> {
        self.run(bytes.as_ref().len(), request, shutdown, move || {
            if bytes.as_ref().is_empty() {
                Ok(Value::Null)
            } else if !(200..300).contains(&status) {
                Ok(serde_json::from_slice(bytes.as_ref()).unwrap_or_else(|_| {
                    Value::String(String::from_utf8(bytes.into_vec()).unwrap_or_else(|error| {
                        String::from_utf8_lossy(error.as_bytes()).into_owned()
                    }))
                }))
            } else {
                serde_json::from_slice(bytes.as_ref())
                    .map_err(|_| ApiError::new(502, "COMFY_INVALID_RESPONSE", "上游返回无效 JSON"))
            }
        })
        .await
    }
}
