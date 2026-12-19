//! Local, opt-in host observations. No wire, job-record, or scheduling effects.
use std::{
    ffi::OsStr,
    io::{self, Write},
    sync::{
        OnceLock,
        atomic::{AtomicU64, Ordering},
        mpsc::{SyncSender, sync_channel},
    },
    thread,
    time::Instant,
};

use uuid::Uuid;

#[derive(Clone, Copy, Debug)]
pub(in crate::generation) enum Phase {
    Created,
    Enqueued,
    Selected,
    SlotAcquired,
    AcquireFailed,
    WorkerOk,
    WorkerFailed,
    SettleEnd,
    SlotReleased,
    SlotBlocked,
    TicketRetired,
    #[cfg(windows)]
    PassSubmitted,
    #[cfg(windows)]
    StepOne,
    #[cfg(windows)]
    WorkerPassComplete,
    #[cfg(windows)]
    EncodeBegin,
    #[cfg(windows)]
    Encoded,
    GenerationFileBegin,
    GenerationFileReady,
    RecoveryFileBegin,
    RecoveryFileReady,
    ArchiveBegin,
    ArchiveOk,
    ArchiveFailed,
    InlineCollectBegin,
    InlineCollectOk,
    InlineCollectUnconfirmed,
    DeferredCollectBegin,
    DeferredCollectOk,
    DeferredCollectFailed,
}

struct Point {
    us: u128,
    job: Uuid,
    phase: Phase,
}

struct Sink {
    origin: Instant,
    tx: SyncSender<Point>,
}

static SINK: OnceLock<Option<Sink>> = OnceLock::new();
static LOST: AtomicU64 = AtomicU64::new(0);

fn open() -> Option<Sink> {
    if std::env::var_os("HUIYU_NATIVE_TIMELINE").as_deref() != Some(OsStr::new("1")) {
        return None;
    }
    // Slow stderr must not stall admission, inference, collection or release.
    let (tx, rx) = sync_channel::<Point>(512);
    thread::Builder::new()
        .name("native-timeline".into())
        .spawn(move || {
            let pid = std::process::id();
            for Point { us, job, phase } in rx {
                let lost = LOST.load(Ordering::Relaxed);
                // All fields are numeric, an internally generated UUID or a fixed enum.
                if writeln!(
                    io::stderr().lock(),
                    "HUIYU_NATIVE_TIMELINE/1 pid={pid} us={us} job={} phase={phase:?} lost={lost}",
                    job.simple()
                )
                .is_err()
                {
                    break;
                }
            }
        })
        .ok()?;
    Some(Sink {
        origin: Instant::now(),
        tx,
    })
}

pub(in crate::generation) fn mark(id: &str, phase: Phase) {
    let Some(sink) = SINK.get_or_init(open) else {
        return;
    };
    let us = sink.origin.elapsed().as_micros();
    let Ok(job) = Uuid::parse_str(id) else { return };
    if sink.tx.try_send(Point { us, job, phase }).is_err() {
        LOST.fetch_add(1, Ordering::Relaxed);
    }
}
