//! Advisory wakeup only. Existing resource permits remain the authority for
//! admission, ownership and completion. Non-desktop runtimes do not register.
use std::sync::OnceLock;
use tokio::sync::Notify;

static DESKTOP: OnceLock<Notify> = OnceLock::new();

pub fn desktop_wakeup() -> &'static Notify {
    DESKTOP.get_or_init(Notify::new)
}

pub fn local_execution_started() {
    if let Some(wakeup) = DESKTOP.get() { wakeup.notify_one(); }
}
