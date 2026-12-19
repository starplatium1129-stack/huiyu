//! Opt-in, process-local startup diagnostics. Only literal stage names enter
//! the trace; no request, workspace, filesystem or environment values do.
use serde::Serialize;
use std::time::Instant;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Stage {
    name: &'static str,
    duration_us: u128,
}
struct Recording {
    start: Instant,
    previous: Instant,
    stages: Vec<Stage>,
}
pub(super) struct Timeline(Option<Recording>);

impl Timeline {
    pub(super) fn start() -> Self {
        Self((std::env::var("HUIYU_TRACE_STARTUP").as_deref() == Ok("1")).then(|| {
            let start = Instant::now();
            Recording {
                start,
                previous: start,
                stages: Vec::with_capacity(14),
            }
        }))
    }

    pub(super) fn mark(&mut self, name: &'static str) {
        if let Some(record) = &mut self.0 {
            let now = Instant::now();
            record.stages.push(Stage {
                name,
                duration_us: now.duration_since(record.previous).as_micros(),
            });
            record.previous = now;
        }
    }

    pub(super) fn finish(self, packaged: bool, aggregate_ok: bool) {
        if let Some(record) = self.0 {
            // A closed diagnostic pipe must not prevent startup. Keep stdout's
            // ready/candidate record unchanged for older desktop hosts.
            use std::io::Write;
            let _ = writeln!(std::io::stderr().lock(), "{}", serde_json::json!({
                "event": "startupTiming", "version": 1,
                "mode": if packaged { "packaged" } else { "source" },
                "aggregateOk": aggregate_ok,
                "totalUs": record.previous.duration_since(record.start).as_micros(),
                "stages": record.stages,
            }));
        }
    }
}
