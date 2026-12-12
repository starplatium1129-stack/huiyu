//! Priority policy for bounded, cooperative asynchronous work. This module does
//! not launch or abort GPU/OS workers: an executor must own its work in the
//! returned future and must not detach blocking work from that future.
pub mod residency;

use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    future::Future,
    num::NonZeroUsize,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

/// Lower values win admission. Existing tasks default to ordinary foreground work.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskPriority {
    #[default]
    Foreground,
    Interactive,
    Speculative,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq, thiserror::Error)]
pub enum TaskRunError {
    #[error("task was cancelled")]
    Cancelled,
    #[error("speculative work was preempted by foreground work")]
    Preempted,
}

#[derive(Clone, Debug)]
pub struct TaskStep {
    cancel: CancellationToken,
}
impl TaskStep {
    pub fn cancellation(&self) -> &CancellationToken {
        &self.cancel
    }
    /// For executors that break expensive work into cooperative steps.
    pub fn checkpoint(&self) -> Result<(), TaskRunError> {
        if self.cancel.is_cancelled() {
            Err(TaskRunError::Cancelled)
        } else {
            Ok(())
        }
    }
}

type QueueKey = (TaskPriority, u64);
const MAX_FOREGROUND_BURST: u8 = 4;
#[derive(Default)]
struct State {
    next: u64,
    foreground_burst: u8,
    waiting: BTreeMap<QueueKey, CancellationToken>,
    active: BTreeMap<QueueKey, CancellationToken>,
}
struct Shared {
    slots: usize,
    grace: Duration,
    state: Mutex<State>,
    changed: Notify,
}

/// FIFO within each priority, with one owner for each execution slot.
#[derive(Clone)]
pub struct PreemptiveTaskQueue(Arc<Shared>);

struct Ticket {
    queue: PreemptiveTaskQueue,
    key: QueueKey,
}
impl Drop for Ticket {
    fn drop(&mut self) {
        let shared = &self.queue.0;
        {
            let mut state = shared
                .state
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            state.waiting.remove(&self.key);
            state.active.remove(&self.key);
        }
        shared.changed.notify_waiters();
    }
}

impl PreemptiveTaskQueue {
    pub fn new(slots: NonZeroUsize, grace: Duration) -> Self {
        Self(Arc::new(Shared {
            slots: slots.get(),
            grace,
            state: Mutex::new(State::default()),
            changed: Notify::new(),
        }))
    }

    async fn acquire(
        &self,
        priority: TaskPriority,
        local_cancel: &CancellationToken,
    ) -> Result<Ticket, TaskRunError> {
        let shared = &self.0;
        if local_cancel.is_cancelled() {
            return Err(TaskRunError::Cancelled);
        }
        let ticket = {
            let mut state = shared
                .state
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            state.next = state
                .next
                .checked_add(1)
                .expect("an execution queue cannot exhaust u64 tickets");
            let key = (priority, state.next);
            state.waiting.insert(key, local_cancel.clone());
            if priority == TaskPriority::Foreground {
                // One active victim per uncovered foreground demand. Don't
                // cancel another background task just because one is draining.
                let foreground = state
                    .waiting
                    .iter()
                    .filter(|(key, token)| {
                        key.0 == TaskPriority::Foreground && !token.is_cancelled()
                    })
                    .count();
                let draining = state
                    .active
                    .iter()
                    .filter(|(key, token)| {
                        key.0 == TaskPriority::Speculative && token.is_cancelled()
                    })
                    .count();
                let missing = foreground
                    .saturating_sub(shared.slots.saturating_sub(state.active.len()))
                    .saturating_sub(draining);
                for (_, token) in state
                    .active
                    .iter()
                    .rev()
                    .filter(|(key, token)| {
                        key.0 == TaskPriority::Speculative && !token.is_cancelled()
                    })
                    .take(missing)
                {
                    token.cancel();
                }
            }
            Ticket {
                queue: self.clone(),
                key,
            }
        };
        shared.changed.notify_waiters();
        loop {
            let ready = shared.changed.notified();
            tokio::pin!(ready);
            ready.as_mut().enable();
            {
                let mut state = shared
                    .state
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner());
                if local_cancel.is_cancelled() {
                    return Err(TaskRunError::Cancelled);
                }
                if state.active.len() < shared.slots {
                    let first = state.waiting.iter().find(|(_, token)| !token.is_cancelled());
                    // Only user work ages. Speculative warm-ups remain expendable.
                    let interactive = state
                        .waiting
                        .range((TaskPriority::Interactive, 0)..(TaskPriority::Speculative, 0))
                        .find(|(_, token)| !token.is_cancelled());
                    let selected = if state.foreground_burst >= MAX_FOREGROUND_BURST {
                        interactive.or(first)
                    } else {
                        first
                    };
                    if selected.is_some_and(|(key, _)| *key == ticket.key) {
                        state.foreground_burst = if priority == TaskPriority::Foreground
                            && interactive.is_some()
                        {
                            state.foreground_burst + 1
                        } else {
                            0
                        };
                        state.waiting.remove(&ticket.key);
                        state.active.insert(ticket.key, local_cancel.clone());
                        drop(state);
                        shared.changed.notify_waiters();
                        return Ok(ticket);
                    }
                }
            }
            tokio::select! {
                biased;
                () = local_cancel.cancelled() => return Err(TaskRunError::Cancelled),
                () = &mut ready => {}
            }
        }
    }

    pub async fn run<T, F, Fut>(
        &self,
        priority: TaskPriority,
        requested: &CancellationToken,
        work: F,
    ) -> Result<T, TaskRunError>
    where
        F: FnOnce(TaskStep) -> Fut,
        Fut: Future<Output = T>,
    {
        let local = requested.child_token();
        let _ticket = self.acquire(priority, &local).await?;
        if local.is_cancelled() {
            return Err(if requested.is_cancelled() {
                TaskRunError::Cancelled
            } else {
                TaskRunError::Preempted
            });
        }
        // Declared after the ticket: its resources are dropped before the slot
        // is released, including forced retirement after the grace deadline.
        let future = work(TaskStep {
            cancel: local.clone(),
        });
        tokio::pin!(future);
        tokio::select! {
            biased;
            () = local.cancelled() => {
                let _ = tokio::time::timeout(self.0.grace, &mut future).await;
                if requested.is_cancelled() { Err(TaskRunError::Cancelled) } else { Err(TaskRunError::Preempted) }
            }
            // Cancellation can race between polling the first branch and
            // polling work that itself completes in response to cancellation.
            value = &mut future => {
                if requested.is_cancelled() {
                    Err(TaskRunError::Cancelled)
                } else if local.is_cancelled() {
                    Err(TaskRunError::Preempted)
                } else {
                    Ok(value)
                }
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::{sync::oneshot, time::timeout};

    fn queue() -> PreemptiveTaskQueue {
        PreemptiveTaskQueue::new(NonZeroUsize::MIN, Duration::from_millis(25))
    }
    struct MarkOnDrop(Arc<AtomicBool>);
    impl Drop for MarkOnDrop {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Release);
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn foreground_preempts_cooperative_background() {
        let m = queue();
        let (entered, observed) = oneshot::channel();
        let background = {
            let m = m.clone();
            tokio::spawn(async move {
                m.run(
                    TaskPriority::Speculative,
                    &CancellationToken::new(),
                    |step| async move {
                        entered.send(()).unwrap();
                        step.cancellation().cancelled().await;
                        assert!(step.checkpoint().is_err());
                    },
                )
                .await
            })
        };
        observed.await.unwrap();
        assert_eq!(
            timeout(
                Duration::from_secs(1),
                m.run(
                    TaskPriority::Foreground,
                    &CancellationToken::new(),
                    |_| async { 42 }
                )
            )
            .await
            .unwrap(),
            Ok(42)
        );
        assert_eq!(background.await.unwrap(), Err(TaskRunError::Preempted));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn timed_out_background_is_dropped_before_the_next_slot() {
        let m = queue();
        let dropped = Arc::new(AtomicBool::new(false));
        let background = {
            let m = m.clone();
            let dropped = dropped.clone();
            let (entered, observed) = oneshot::channel();
            let job = tokio::spawn(async move {
                m.run(
                    TaskPriority::Speculative,
                    &CancellationToken::new(),
                    move |_| async move {
                        let _guard = MarkOnDrop(dropped);
                        entered.send(()).unwrap();
                        std::future::pending::<()>().await;
                    },
                )
                .await
            });
            observed.await.unwrap();
            job
        };
        let foreground_stop = CancellationToken::new();
        let run = m.run(TaskPriority::Foreground, &foreground_stop, |_| async {
            assert!(dropped.load(Ordering::Acquire));
        });
        timeout(Duration::from_secs(1), run).await.unwrap().unwrap();
        assert_eq!(background.await.unwrap(), Err(TaskRunError::Preempted));
    }

    #[tokio::test]
    async fn cancelled_waiter_releases_its_ticket_and_priority_is_respected() {
        let m = queue();
        let low_stop = CancellationToken::new();
        let permit = m
            .acquire(TaskPriority::Speculative, &low_stop)
            .await
            .unwrap();
        let cancelled = CancellationToken::new();
        let fg = CancellationToken::new();
        let mut cancelled_wait = Box::pin(m.acquire(TaskPriority::Interactive, &cancelled));
        assert!(futures_util::poll!(&mut cancelled_wait).is_pending());
        cancelled.cancel();
        assert!(matches!(cancelled_wait.await, Err(TaskRunError::Cancelled)));
        let next_token = CancellationToken::new();
        let mut next = Box::pin(m.acquire(TaskPriority::Interactive, &next_token));
        let mut first = Box::pin(m.acquire(TaskPriority::Foreground, &fg));
        assert!(futures_util::poll!(&mut next).is_pending());
        assert!(futures_util::poll!(&mut first).is_pending());
        drop(permit);
        assert!(futures_util::poll!(&mut next).is_pending());
        drop(first.await.unwrap());
        drop(next.await.unwrap());
    }
}
