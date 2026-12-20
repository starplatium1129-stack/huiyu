//! Only the currently owned stdout pipe may publish advisory pacing hints.
use std::sync::{Arc, Mutex};

pub(super) struct Publisher {
    generation: Arc<Mutex<u64>>,
    publish: Arc<dyn Fn(bool) + Send + Sync>,
}

impl Publisher {
    pub fn new(publish: impl Fn(bool) + Send + Sync + 'static) -> Self {
        Self { generation: Arc::default(), publish: Arc::new(publish) }
    }

    pub fn attach(&self) -> Feed {
        let mut current = self.generation.lock().unwrap_or_else(|e| e.into_inner());
        *current = current.wrapping_add(1);
        (self.publish)(false);
        Feed { id: *current, generation: self.generation.clone(), publish: self.publish.clone() }
    }
}

pub(super) struct Feed {
    id: u64,
    generation: Arc<Mutex<u64>>,
    publish: Arc<dyn Fn(bool) + Send + Sync>,
}

impl Feed {
    fn update(&self, busy: bool) {
        let current = self.generation.lock().unwrap_or_else(|e| e.into_inner());
        if self.id == *current { (self.publish)(busy); }
    }
    pub fn consume(&self, line: &[u8]) -> bool {
        match line.trim_ascii_end() {
            b"HUIYU_RENDER_PRESSURE_V1 1" => self.update(true),
            b"HUIYU_RENDER_PRESSURE_V1 0" => self.update(false),
            _ => return false,
        }
        true
    }
}
impl Drop for Feed {
    fn drop(&mut self) { self.update(false); }
}
