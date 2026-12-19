use super::*;
use std::collections::VecDeque;
use tokio::sync::Semaphore;

/// Per-workspace admission. Chunk upload, restore and bulk migration retain
/// their original exclusive access. Only independent result publications may
/// overlap. Tokio's FIFO acquire_many also prevents an exclusive writer from
/// starving behind a stream of small commits.
#[derive(Clone)]
pub(in crate::storage) struct Admission {
    permits: Arc<Semaphore>,
    slots: u32,
}
impl Admission {
    pub fn new() -> Self {
        let slots = match std::env::var("HUIYU_MEDIA_STAGING_WORKERS").as_deref() {
            Ok("1") => 1,
            Ok("4") => 4,
            Ok("2") => 2,
            Err(std::env::VarError::NotPresent) => {
                std::thread::available_parallelism().map_or(1, |n| n.get().min(2) as u32)
            }
            _ => 1,
        };
        Self {
            permits: Arc::new(Semaphore::new(slots as usize)),
            slots,
        }
    }
    pub async fn acquire(&self, independent: bool) -> Result<OwnedSemaphorePermit> {
        self.permits
            .clone()
            .acquire_many_owned(if independent { 1 } else { self.slots })
            .await
            .map_err(|_| unavailable())
    }
    pub fn close(&self) {
        self.permits.close();
    }
}

struct Request {
    command: Arc<Value>,
    principal: String,
    cancel: Arc<AtomicBool>,
    reply: oneshot::Sender<Result<Value>>,
    permit: OwnedSemaphorePermit,
    source: Option<TaskMediaSource>,
    blocked_by: Option<String>,
}

#[derive(Default)]
pub(in crate::storage) struct Queue {
    pub(super) active: VecDeque<Pending>,
    waiting: VecDeque<Request>,
}
impl Queue {
    pub fn is_empty(&self) -> bool {
        self.active.is_empty() && self.waiting.is_empty()
    }
    pub fn protects_hash(&self, hash: &str) -> bool {
        self.active.iter().any(|p| p.hash() == hash)
    }
    pub fn protects_key(&self, key: &str) -> bool {
        self.active.iter().any(|p| p.key() == key)
    }
    pub fn close(&mut self) {
        for pending in &self.active {
            pending.identity.cancel.store(true, Ordering::Relaxed);
        }
        // These have not started any file I/O. Drop their sources and permits;
        // active jobs keep theirs until their blocking workers return.
        for request in self.waiting.drain(..) {
            let _ = request.reply.send(Err(unavailable()));
        }
    }
}

pub(super) fn enqueue(
    c: &mut Context,
    command: Value,
    principal: String,
    reply: oneshot::Sender<Result<Value>>,
    permit: OwnedSemaphorePermit,
    sender: &mpsc::WeakSender<Work>,
    source: Option<TaskMediaSource>,
) {
    c.result_commits.waiting.push_back(Request {
        command: Arc::new(command),
        principal,
        cancel: c.cancel.clone(),
        reply,
        permit,
        source,
        blocked_by: None,
    });
    pump(c, sender);
}

pub(super) fn pump(c: &mut Context, sender: &mpsc::WeakSender<Work>) {
    // The semaphore bounds both queues together (including ready file handles).
    loop {
        if c.result_commits
            .active
            .front()
            .is_some_and(|p| p.ready.is_some())
        {
            let done = c.result_commits.active.pop_front().unwrap();
            give_receipt(c, done);
            continue;
        }
        let Some(mut request) = c.result_commits.waiting.pop_front() else {
            return;
        };
        if request.reply.is_closed() {
            continue;
        }
        if request
            .blocked_by
            .as_ref()
            .is_some_and(|id| c.result_commits.active.iter().any(|p| &p.id == id))
        {
            c.result_commits.waiting.push_front(request);
            return;
        }
        c.cancel = request.cancel.clone();
        let output = match prepare(c, &request.principal, &request.command) {
            Ok(Prepared::Complete(receipt)) => {
                let _ = request.reply.send(Ok(receipt));
                continue;
            }
            Ok(Prepared::Verify(output)) => output,
            Err(error) => {
                let _ = request.reply.send(Err(error));
                continue;
            }
        };
        if let Some(owner) = c.result_commits.active.iter().find(|p| {
            p.key() == output.key() || Some(p.hash()) == output.media()["sha256"].as_str()
        }) {
            // A same-key retry must see its own persisted receipt, not a copied
            // reply. The same digest must not change link counts under another
            // proof. Preserve admission order, then independently re-prepare.
            request.blocked_by = Some(owner.id.clone());
            c.result_commits.waiting.push_front(request);
            return;
        }
        let identity = match Identity::new(c) {
            Ok(identity) => identity,
            Err(error) => {
                let _ = request.reply.send(Err(error));
                continue;
            }
        };
        let mut pending = Pending {
            id: uuid::Uuid::new_v4().to_string(),
            output,
            identity,
            reply: request.reply,
            ready: None,
            _permit: request.permit,
        };
        pending.ready = verify_or_copy(c, &pending, sender, request.source).transpose();
        c.result_commits.active.push_back(pending);
    }
}
