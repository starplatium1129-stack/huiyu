//! Workspace/principal-scoped *hints*, not a second task ledger. One watch value
//! per active audience, regardless of write frequency or the number of windows.
use std::{
    cell::RefCell,
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex, Weak},
};
use tokio::sync::watch;

#[derive(Default)]
struct Hints {
    revision: i64,
    serial: u64,
    evicted: u64,
    progress: VecDeque<(String, u64)>,
}
#[derive(Default)]
pub(super) struct Hub(Mutex<HashMap<String, Weak<watch::Sender<Hints>>>>);

pub struct TaskListEvents {
    rx: watch::Receiver<Hints>,
    _keep_alive: Arc<watch::Sender<Hints>>,
    serial: u64,
}
impl Hub {
    pub(super) fn subscribe(&self, principal: &str) -> TaskListEvents {
        let mut audiences = self.0.lock().unwrap();
        audiences.retain(|_, tx| tx.strong_count() != 0);
        let tx = audiences
            .get(principal)
            .and_then(Weak::upgrade)
            .unwrap_or_else(|| {
                let tx = Arc::new(watch::channel(Hints::default()).0);
                audiences.insert(principal.to_owned(), Arc::downgrade(&tx));
                tx
            });
        let rx = tx.subscribe();
        let serial = rx.borrow().serial;
        TaskListEvents {
            rx,
            _keep_alive: tx,
            serial,
        }
    }
    fn audience(&self, principal: &str) -> Option<Arc<watch::Sender<Hints>>> {
        self.0.lock().unwrap().get(principal)?.upgrade()
    }
    pub(super) fn progress(&self, principal: &str, id: &str) {
        if let Some(tx) = self.audience(principal) {
            tx.send_modify(|h| {
                h.serial += 1;
                if let Some(at) = h.progress.iter().position(|(key, _)| key == id) {
                    let (key, _) = h.progress.remove(at).unwrap();
                    h.progress.push_back((key, h.serial));
                } else {
                    if h.progress.len() == 32 {
                        h.evicted = h.progress.pop_front().unwrap().1;
                    }
                    h.progress.push_back((id.to_owned(), h.serial));
                }
            });
        }
    }
}
impl TaskListEvents {
    pub async fn changed(&mut self) -> bool {
        self.rx.changed().await.is_ok()
    }

    /// Latest durable hint, whether progress needs a fresh snapshot, and the
    /// distinct tasks that changed since this reader last emitted a frame.
    pub fn take(&mut self) -> (i64, bool, Vec<String>) {
        let hints = self.rx.borrow_and_update();
        let reset = self.serial < hints.evicted;
        let ids = if reset {
            Vec::new()
        } else {
            hints
                .progress
                .iter()
                .filter(|(_, n)| *n > self.serial)
                .map(|(id, _)| id.clone())
                .collect()
        };
        self.serial = hints.serial;
        (hints.revision, reset, ids)
    }
}

#[derive(Default)]
pub(super) struct Journal {
    pub(super) hub: Option<Arc<Hub>>,
    pending: RefCell<Vec<(String, i64)>>,
}
impl Journal {
    // Stage even if there are no listeners yet: a new one can subscribe and
    // read its snapshot while this SQLite transaction is still uncommitted.
    pub(super) fn record(&self, principal: &str, revision: i64) {
        let mut pending = self.pending.borrow_mut();
        if let Some((_, previous)) = pending.iter_mut().find(|(key, _)| key == principal) {
            *previous = (*previous).max(revision);
        } else {
            pending.push((principal.to_owned(), revision));
        }
    }
    pub(super) fn finish(&mut self, committed: bool) {
        for (principal, revision) in self.pending.get_mut().drain(..) {
            if committed
                && let Some(tx) = self.hub.as_ref().and_then(|hub| hub.audience(&principal))
            {
                tx.send_modify(|h| h.revision = h.revision.max(revision));
            }
        }
    }
}
