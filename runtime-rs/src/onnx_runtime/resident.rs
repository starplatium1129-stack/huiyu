use crate::error::Result;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

const IDLE: Duration = Duration::from_secs(300);

pub(crate) struct Cache<T>(Mutex<Option<Entry<T>>>);

impl<T> Default for Cache<T> {
    fn default() -> Self {
        Self(Mutex::new(None))
    }
}

struct Entry<T> {
    root: PathBuf,
    value: T,
    last_used: Instant,
    idle: CancellationToken,
}

impl<T> Entry<T> {
    fn reusable(&self, root: &Path, now: Instant) -> bool {
        self.root == root && now.duration_since(self.last_used) < IDLE
    }
}

impl<T> Drop for Entry<T> {
    fn drop(&mut self) {
        self.idle.cancel();
    }
}

impl<T: Send + 'static> Cache<T> {
    pub(crate) fn with<R>(
        self: &Arc<Self>,
        root: &Path,
        load: impl FnOnce() -> Result<T>,
        run: impl FnOnce(&mut T) -> Result<R>,
    ) -> Result<R> {
        let mut slot = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if slot
            .as_ref()
            .is_some_and(|entry| !entry.reusable(root, Instant::now()))
        {
            slot.take();
        }
        if slot.is_none() {
            *slot = Some(Entry {
                root: root.to_owned(),
                value: load()?,
                last_used: Instant::now(),
                idle: CancellationToken::new(),
            });
        }
        let entry = slot.as_mut().expect("resident session");
        entry.idle.cancel();
        let result = run(&mut entry.value);
        if result.is_err() {
            slot.take();
            return result;
        }
        entry.last_used = Instant::now();
        entry.idle = CancellationToken::new();
        let idle = entry.idle.clone();
        let cache = Arc::downgrade(self);
        tokio::spawn(async move {
            tokio::select! {
                _ = idle.cancelled() => {}
                _ = tokio::time::sleep(IDLE) => {
                    if let Some(cache) = cache.upgrade() {
                        let _ = tokio::task::spawn_blocking(move || {
                            let mut slot = cache.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                            if !idle.is_cancelled() {
                                slot.take();
                            }
                        }).await;
                    }
                }
            }
        });
        result
    }

    pub(crate) fn release(&self) {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
    }

    pub(crate) fn active_or_resident(&self, holds_gpu: impl FnOnce(&T) -> bool) -> bool {
        match self.0.try_lock() {
            Ok(slot) => slot.as_ref().is_some_and(|entry| holds_gpu(&entry.value)),
            Err(_) => true,
        }
    }
}

#[cfg(test)]
pub(crate) fn assert_reuse_and_release<T: Send + Copy + Eq + std::fmt::Debug + 'static>(value: T) {
    let cache = Arc::new(Cache::default());
    let root = Path::new("first");
    let other = Path::new("second");
    let mut loads = 0;
    for path in [root, other] {
        assert_eq!(
            cache
                .with(
                    path,
                    || {
                        loads += 1;
                        Ok(value)
                    },
                    |value| Ok(*value)
                )
                .unwrap(),
            value
        );
        cache
            .with(path, || panic!("session already resident"), |_| Ok(()))
            .unwrap();
        let slot = cache.0.lock().unwrap();
        let entry = slot.as_ref().unwrap();
        assert!(entry.reusable(path, entry.last_used + IDLE - Duration::from_nanos(1)));
        assert!(!entry.reusable(path, entry.last_used + IDLE));
    }
    assert_eq!(loads, 2);
    cache.0.lock().unwrap().as_mut().unwrap().last_used -= IDLE;
    cache
        .with(
            other,
            || {
                loads += 1;
                Ok(value)
            },
            |_| Ok(()),
        )
        .unwrap();
    assert_eq!(loads, 3);
    cache.release();
    assert!(cache.0.lock().unwrap().is_none());
}
