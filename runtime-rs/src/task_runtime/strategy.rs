//! Opt-in bridge from a persisted task record to the policy lane. Legacy
//! provider dispatch continues to use its current admission/driver ownership.
use crate::task_contract::TaskRecord;
use huiyu_core::scheduling::{PreemptiveTaskQueue, TaskRunError, TaskStep};
use std::{future::Future, num::NonZeroUsize, time::Duration};
use tokio_util::sync::CancellationToken;

pub struct TaskStrategy {
    queue: PreemptiveTaskQueue,
}
impl Default for TaskStrategy {
    fn default() -> Self {
        Self {
            queue: PreemptiveTaskQueue::new(NonZeroUsize::MIN, Duration::from_millis(50)),
        }
    }
}
impl TaskStrategy {
    /// Only opt-in async work whose drop releases its resources should enter.
    pub async fn run<T, F, Fut>(
        &self,
        record: &TaskRecord,
        cancel: &CancellationToken,
        work: F,
    ) -> Result<T, TaskRunError>
    where
        F: FnOnce(TaskStep) -> Fut,
        Fut: Future<Output = T>,
    {
        self.queue.run(record.priority(), cancel, work).await
    }
}
#[cfg(test)]
mod tests {
    use crate::task_contract::{SCHEDULER_PRIORITY_METADATA, task_priority};
    use huiyu_core::scheduling::TaskPriority;
    use serde_json::{Map, Value};

    #[test]
    fn legacy_or_unknown_scheduler_metadata_defaults_to_foreground() {
        let mut legacy = Map::new();
        assert_eq!(task_priority(&legacy), TaskPriority::Foreground);
        legacy.insert(
            SCHEDULER_PRIORITY_METADATA.to_owned(),
            Value::from("speculative"),
        );
        assert_eq!(task_priority(&legacy), TaskPriority::Speculative);
        legacy.insert(
            SCHEDULER_PRIORITY_METADATA.to_owned(),
            Value::from("interactive"),
        );
        assert_eq!(task_priority(&legacy), TaskPriority::Interactive);
        legacy.insert(
            SCHEDULER_PRIORITY_METADATA.to_owned(),
            Value::from("unexpected"),
        );
        assert_eq!(task_priority(&legacy), TaskPriority::Foreground);
    }
}
