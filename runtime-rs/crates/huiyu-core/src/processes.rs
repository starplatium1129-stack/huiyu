use crate::error::{ApiError, Result};
use crate::mutex::RecoverMutex;
#[cfg(windows)]
pub mod windows_tree;
#[cfg(windows)]
use std::process::Stdio;
use std::{
    collections::HashMap,
    future::{Future, poll_fn},
    pin::pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    task::Poll,
    time::Duration,
};
use tokio::process::{Child, ChildStderr, ChildStdout, Command};
use tokio::sync::OwnedSemaphorePermit;
use tokio_util::{sync::CancellationToken, task::TaskTracker};

#[derive(Default)]
pub struct Processes {
    children: Mutex<HashMap<u64, ChildEntry>>,
    next: AtomicU64,
    cleanup: TaskTracker,
    closed: AtomicBool,
    // Wake an event-driven waiter after this pool has taken its child for cleanup.
    closing: CancellationToken,
}
pub struct OwnedProcess {
    pool: Arc<Processes>,
    id: u64,
    reaped: Arc<AtomicBool>,
}
struct ChildEntry {
    child: Child,
    permit: Option<Arc<OwnedSemaphorePermit>>,
    _keep_alive: Option<Arc<dyn Send + Sync>>,
    reaped: Arc<AtomicBool>,
}
impl Processes {
    pub fn spawn(self: &Arc<Self>, command: &mut Command) -> Result<OwnedProcess> {
        self.spawn_inner(command, None, None)
    }
    pub fn spawn_with_keep_alive(
        self: &Arc<Self>,
        command: &mut Command,
        keep_alive: Arc<dyn Send + Sync>,
    ) -> Result<OwnedProcess> {
        self.spawn_inner(command, None, Some(keep_alive))
    }
    pub fn spawn_with_permit(
        self: &Arc<Self>,
        command: &mut Command,
        permit: Arc<OwnedSemaphorePermit>,
        keep_alive: Option<Arc<dyn Send + Sync>>,
    ) -> Result<OwnedProcess> {
        self.spawn_inner(command, Some(permit), keep_alive)
    }
    fn spawn_inner(
        self: &Arc<Self>,
        command: &mut Command,
        permit: Option<Arc<OwnedSemaphorePermit>>,
        keep_alive: Option<Arc<dyn Send + Sync>>,
    ) -> Result<OwnedProcess> {
        let mut children = self.children.recover_lock();
        if self.closed.load(Ordering::Acquire) {
            return Err(ApiError::new(499, "ABORT_ERR", "进程操作已取消"));
        }
        command.kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        #[cfg(unix)]
        command.process_group(0);
        let child = command.spawn().map_err(|error| {
            eprintln!("local process spawn failed: {error}");
            ApiError::new(
                503,
                "PROCESS_UNAVAILABLE",
                format!("本地进程启动失败: {error}"),
            )
        })?;
        child
            .id()
            .ok_or_else(|| ApiError::new(503, "PROCESS_UNAVAILABLE", "本地进程已退出"))?;
        // The OS can reuse a PID after try_wait reaps a child. A handle still
        // held by a caller must never refer to a newer process with that PID.
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let reaped = Arc::new(AtomicBool::new(false));
        children.insert(
            id,
            ChildEntry {
                child,
                permit,
                _keep_alive: keep_alive,
                reaped: reaped.clone(),
            },
        );
        Ok(OwnedProcess {
            pool: self.clone(),
            id,
            reaped,
        })
    }
    pub async fn close(self: &Arc<Self>) {
        self.closed.store(true, Ordering::Release);
        {
            let mut children = self.children.recover_lock();
            for (_, entry) in children.drain() {
                self.cleanup.spawn(terminate(self.clone(), entry));
            }
        }
        self.closing.cancel();
        self.cleanup.close();
        let _ = tokio::time::timeout(Duration::from_secs(8), self.cleanup.wait()).await;
    }
}
impl OwnedProcess {
    pub fn pid(&self) -> Option<u32> {
        self.pool
            .children
            .recover_lock()
            .get(&self.id)
            .and_then(|entry| entry.child.id())
    }
    pub fn exited(&self) -> Result<Option<bool>> {
        Ok(self.exit_status()?.map(|status| status.success()))
    }
    pub fn exit_status(&self) -> Result<Option<std::process::ExitStatus>> {
        let mut children = self.pool.children.recover_lock();
        let Some(child) = children.get_mut(&self.id) else {
            return Err(ApiError::new(499, "ABORT_ERR", "进程操作已取消"));
        };
        let status = child.child.try_wait();
        if matches!(&status, Ok(Some(_))) {
            child.reaped.store(true, Ordering::Release);
        }
        Ok(status?)
    }
    /// Wait for the owned child without a periodic polling timer. This closes
    /// its standard input, just like Tokio's process wait. Only one caller may
    /// wait on this owner; the pool can still stop it during shutdown.
    pub async fn wait_status(&mut self) -> Result<std::process::ExitStatus> {
        let wait = poll_fn(|cx| {
            let mut children = self.pool.children.recover_lock();
            let Some(entry) = children.get_mut(&self.id) else {
                return Poll::Ready(Err(ApiError::new(499, "ABORT_ERR", "进程操作已取消")));
            };
            // The reaper and its waker live inside Child, not in this temporary
            // borrow. Release the registry lock before returning Pending.
            let status = pin!(entry.child.wait()).poll(cx);
            match status {
                Poll::Ready(Ok(status)) => {
                    entry.reaped.store(true, Ordering::Release);
                    Poll::Ready(Ok(status))
                }
                Poll::Ready(Err(error)) => Poll::Ready(Err(error.into())),
                Poll::Pending => Poll::Pending,
            }
        });
        tokio::select! {
            biased;
            _ = self.pool.closing.cancelled() => Err(ApiError::new(499, "ABORT_ERR", "进程操作已取消")),
            status = wait => status,
        }
    }

    pub async fn stop(&self) -> Result<()> {
        let cleanup = {
            let mut children = self.pool.children.recover_lock();
            // Transfer under the same lock used by close. Dropping this caller
            // must not detach Windows tree termination from tracked cleanup.
            children.remove(&self.id).map(|child| {
                self.pool
                    .cleanup
                    .spawn(terminate(self.pool.clone(), child))
            })
        };
        if let Some(cleanup) = cleanup {
            cleanup.await.map_err(|_| {
                ApiError::new(
                    503,
                    "TERMINATION_UNCONFIRMED",
                    "进程清理任务未完成，请检查控制面板。",
                )
            })?
        } else {
            // close() or another stop may already own cleanup. An absent map
            // entry alone does not prove that the same child has been reaped.
            if self.reaped.load(Ordering::Acquire) {
                Ok(())
            } else {
                Err(termination_unconfirmed())
            }
        }
    }
    pub fn take_output(&self) -> (Option<ChildStdout>, Option<ChildStderr>) {
        let mut children = self.pool.children.recover_lock();
        let Some(child) = children.get_mut(&self.id) else {
            return (None, None);
        };
        (child.child.stdout.take(), child.child.stderr.take())
    }
    pub fn take_input(&self) -> Option<tokio::process::ChildStdin> {
        self.pool
            .children
            .recover_lock()
            .get_mut(&self.id)
            .and_then(|entry| entry.child.stdin.take())
    }
}
impl Drop for OwnedProcess {
    fn drop(&mut self) {
        let mut children = self.pool.children.recover_lock();
        if let Some(child) = children.remove(&self.id) {
            self.pool
                .cleanup
                .spawn(terminate(self.pool.clone(), child));
        }
    }
}
fn termination_unconfirmed() -> ApiError {
    ApiError::new(
        503,
        "TERMINATION_UNCONFIRMED",
        "后台进程退出超时，已尝试强制清理并释放槽位，请重试。",
    )
}
fn finalize_termination(
    pool: &Arc<Processes>,
    mut entry: ChildEntry,
    result: Result<()>,
) -> Result<()> {
    if let Err(error) = result {
        // Log the timeout/failure and drop the semaphore permit and keep-alive
        // guards cleanly instead of permanently poisoning/closing the semaphore.
        drop(entry.permit.take());
        drop(entry._keep_alive.take());
        eprintln!("owned process termination unconfirmed; releasing slot: {}", error.code);
        let child = entry.child;
        let reaped = entry.reaped;
        pool.cleanup.spawn(reap(child, reaped));
        return Err(termination_unconfirmed());
    }
    entry.reaped.store(true, Ordering::Release);
    Ok(())
}
async fn terminate(pool: Arc<Processes>, mut entry: ChildEntry) -> Result<()> {
    let result = terminate_child(&mut entry.child).await;
    finalize_termination(&pool, entry, result)
}
async fn reap(mut child: Child, reaped: Arc<AtomicBool>) {
    match child.wait().await {
        Ok(_) => reaped.store(true, Ordering::Release),
        Err(error) => {
            eprintln!("owned process wait unconfirmed: {error}");
        }
    }
}
async fn terminate_child(child: &mut Child) -> Result<()> {
    if child.try_wait().ok().flatten().is_some() {
        return Ok(());
    }
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        // Only a child handle owned by this runtime supplies the PID; never
        // scan names or terminate unrelated Python/model processes.
        let mut kill = Command::new("taskkill.exe");
        kill.args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(0x08000000)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let _ = tokio::time::timeout(Duration::from_secs(5), kill.status()).await;
    }
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        unsafe extern "C" {
            fn kill(pid: i32, signal: i32) -> i32;
        }
        // spawn() creates a dedicated process group. This negative PID addresses
        // only that owned group, never a system-wide process-name search.
        unsafe {
            kill(-(pid as i32), 9);
        }
    }
    let _ = tokio::time::timeout(Duration::from_secs(1), child.kill()).await;
    tokio::time::timeout(Duration::from_secs(1), child.wait())
        .await
        .map_err(|_| {
            ApiError::new(
                503,
                "TERMINATION_UNCONFIRMED",
                "工具进程未能正常退出，请检查控制面板。",
            )
        })??;
    Ok(())
}

pub fn liveness(pid: u64) -> &'static str {
    liveness_before(pid, None)
}

/// A PID created after a lease was written cannot be that lease's owner.
pub fn liveness_before(pid: u64, written: Option<std::time::SystemTime>) -> &'static str {
    if pid == 0 || pid > u32::MAX as u64 {
        return "unknown";
    }
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut std::ffi::c_void;
            fn GetExitCodeProcess(process: *mut std::ffi::c_void, exit: *mut u32) -> i32;
            fn GetProcessTimes(
                process: *mut std::ffi::c_void,
                start: *mut u64,
                end: *mut u64,
                kernel: *mut u64,
                user: *mut u64,
            ) -> i32;
            fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
        }
        let handle = unsafe { OpenProcess(0x1000, 0, pid as u32) };
        if handle.is_null() {
            return if std::io::Error::last_os_error().raw_os_error() == Some(87) {
                "dead"
            } else {
                "unknown"
            };
        }
        let mut code = 0;
        let ok = unsafe { GetExitCodeProcess(handle, &mut code) };
        let mut start = 0;
        let mut end = 0;
        let mut kernel = 0;
        let mut user = 0;
        let times_ok = unsafe { GetProcessTimes(handle, &mut start, &mut end, &mut kernel, &mut user) };
        unsafe {
            CloseHandle(handle);
        }
        let replaced = written
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .is_some_and(|age| {
                times_ok != 0
                    && u128::from(start) > age.as_nanos() / 100 + 116_444_736_000_000_000
            });
        if replaced {
            "dead"
        } else if ok == 0 {
            "unknown"
        } else if code == 259 {
            "alive"
        } else {
            "dead"
        }
    }
    #[cfg(unix)]
    {
        let _ = written;
        unsafe extern "C" {
            fn kill(pid: i32, signal: i32) -> i32;
        }
        if pid > i32::MAX as u64 {
            return "unknown";
        }
        if unsafe { kill(pid as i32, 0) } == 0 {
            "alive"
        } else if std::io::Error::last_os_error().raw_os_error() == Some(3) {
            "dead"
        } else {
            "unknown"
        }
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = written;
        "unknown"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::Semaphore;

    fn quick_exit_command() -> Command {
        #[cfg(windows)]
        {
            let mut cmd = Command::new("cmd.exe");
            cmd.args(["/C", "exit", "0"]);
            cmd
        }
        #[cfg(not(windows))]
        {
            let mut cmd = Command::new("true");
            cmd
        }
    }

    #[tokio::test]
    async fn timeout_releases_permit_without_closing_semaphore() {
        let pool = Arc::new(Processes::default());
        let sem = Arc::new(Semaphore::new(1));
        let permit = Arc::new(sem.clone().try_acquire_owned().expect("initial permit"));
        assert_eq!(sem.available_permits(), 0);

        let mut cmd = quick_exit_command();
        let owned = pool
            .spawn_with_permit(&mut cmd, permit, None)
            .expect("spawn child with permit");
        let entry = pool
            .children
            .recover_lock()
            .remove(&owned.id)
            .expect("entry present");

        let err = finalize_termination(&pool, entry, Err(termination_unconfirmed()))
            .expect_err("unconfirmed termination should still report error");
        assert_eq!(err.code, "TERMINATION_UNCONFIRMED");

        // The semaphore must stay open and its slot must be released cleanly
        // so subsequent operations can proceed instead of bricking the app.
        assert!(!sem.is_closed(), "semaphore must not be permanently closed");
        let next_permit = sem
            .clone()
            .try_acquire_owned()
            .expect("slot must be available immediately after timeout");
        let mut next_cmd = quick_exit_command();
        let next_owned = pool
            .spawn_with_permit(&mut next_cmd, Arc::new(next_permit), None)
            .expect("subsequent spawn with re-acquired permit must succeed");
        next_owned.stop().await.expect("clean stop succeeds");
        assert!(!sem.is_closed());
        assert_eq!(sem.available_permits(), 1);
        pool.close().await;
    }
}
