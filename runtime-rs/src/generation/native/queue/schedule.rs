use super::TaskPriority;
use std::{collections::VecDeque, time::Instant};

// Count dispatches rather than wall time: a paused queue keeps its ordering.
// A model may finish a short burst, but newer work cannot bypass an older
// ticket indefinitely, even if every arrival has a higher priority.
const MODEL_BURST: usize = 3;
const MAX_BYPASSES: u8 = 4;

#[derive(Clone)]
pub(super) struct Entry {
    pub id: String,
    pub model: String,
    pub priority: TaskPriority,
    pub keyframe: bool,
    pub queued: Instant,
    pub bypassed: u8,
}

#[derive(Clone, Default)]
pub(super) struct Schedule {
    pub waiting: VecDeque<Entry>,
    pub active: Option<Entry>,
    pub previous: Option<String>,
    pub resident: Option<String>,
    pub streak: usize,
    pub paused: bool,
    pub selected: Option<Instant>,
    pub started: Option<Instant>,
    pub last_wait_ms: Option<u128>,
    pub last_run_ms: Option<u128>,
}

impl Schedule {
    pub fn next(&self) -> Option<usize> {
        let first = self.waiting.front()?;
        if first.bypassed >= MAX_BYPASSES {
            return Some(0);
        }
        let priority = self.waiting.iter().map(|e| e.priority).min()?;
        let eligible = self.waiting.iter().enumerate().filter(|(_, e)| e.priority == priority);
        let Some(previous) = &self.previous else {
            return eligible.min_by_key(|(_, e)| !e.keyframe).map(|(i, _)| i);
        };
        let prefer_same = self.streak < MODEL_BURST;
        eligible.min_by_key(|(_, e)| (&e.model == previous) != prefer_same).map(|(i, _)| i)
    }

    pub fn select(&mut self, index: usize) -> Option<Entry> {
        let entry = self.waiting.remove(index)?;
        for skipped in self.waiting.iter_mut().take(index) {
            skipped.bypassed = skipped.bypassed.saturating_add(1);
        }
        if self.previous.as_ref() == Some(&entry.model) {
            self.streak = self.streak.saturating_add(1);
        } else {
            self.previous = Some(entry.model.clone());
            self.streak = 1;
        }
        Some(entry)
    }
}
