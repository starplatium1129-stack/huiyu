use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use ring::{digest, hmac};

fn read_profile(file: &std::path::Path) -> Result<String, String> {
    let metadata = std::fs::symlink_metadata(file).map_err(|_| "PROFILE_IDENTITY")?;
    if metadata.file_type().is_symlink() { return Err("PROFILE_IDENTITY".into()); }
    let value = std::fs::read_to_string(file).map_err(|_| "PROFILE_IDENTITY")?;
    if value.strip_prefix("profile-").is_some_and(super::identity::valid_secret) { Ok(value) } else { Err("PROFILE_IDENTITY".into()) }
}

pub fn profile_id(profile_root: &std::path::Path) -> Result<String, String> {
    std::fs::create_dir_all(profile_root).map_err(|_| "PROFILE_UNAVAILABLE")?;
    let file = profile_root.join(".huiyu-source-profile");
    match std::fs::symlink_metadata(&file) {
        Ok(_) => return read_profile(&file),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {},
        Err(_) => return Err("PROFILE_UNAVAILABLE".into()),
    }
    // Same-directory publication retains Windows extended-length paths. A
    // readable existing identity never needs creation/deletion permissions.
    let root = std::fs::canonicalize(profile_root).map_err(|_| "PROFILE_UNAVAILABLE")?;
    let file = root.join(".huiyu-source-profile");
    let value = format!("profile-{}", super::identity::random_secret()?);
    let temporary = root.join(format!(".huiyu-source-profile.{}.pending", &value[8..]));
    let mut handle = std::fs::OpenOptions::new().create_new(true).write(true).open(&temporary).map_err(|_| "PROFILE_UNAVAILABLE")?;
    let written = handle.write_all(value.as_bytes()).and_then(|()| handle.sync_all());
    drop(handle);
    let published = written.and_then(|()| publish_profile(&temporary, &file));
    // Only our create_new temporary is removed, never an existing identity.
    let _ = std::fs::remove_file(&temporary);
    match published {
        Ok(()) => Ok(value),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => read_profile(&file),
        Err(_) => Err("PROFILE_IDENTITY".into()),
    }
}
#[cfg(not(windows))]
fn publish_profile(temporary: &std::path::Path, file: &std::path::Path) -> std::io::Result<()> {
    std::fs::hard_link(temporary, file)?;
    std::fs::File::open(file.parent().unwrap())?.sync_all()
}
#[cfg(windows)]
fn publish_profile(temporary: &std::path::Path, file: &std::path::Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH};
    let wide = |path: &std::path::Path| -> std::io::Result<Vec<u16>> {
        let mut value: Vec<u16> = path.as_os_str().encode_wide().collect();
        if value.contains(&0) { return Err(std::io::ErrorKind::InvalidInput.into()); }
        value.push(0); Ok(value)
    };
    let (source, target) = (wide(temporary)?, wide(file)?);
    // No REPLACE_EXISTING or COPY_ALLOWED: never overwrite a racing publisher
    // or silently turn same-directory publication into a cross-volume copy.
    if unsafe { MoveFileExW(source.as_ptr(), target.as_ptr(), MOVEFILE_WRITE_THROUGH) } != 0 { return Ok(()); }
    let error = std::io::Error::last_os_error();
    if matches!(error.raw_os_error(), Some(80 | 183)) { Err(std::io::ErrorKind::AlreadyExists.into()) } else { Err(error) }
}

pub fn epoch(secret: &str) -> String {
    let hash = digest::digest(&digest::SHA256, format!("aics-runtime-epoch:v1:{secret}").as_bytes());
    hash.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

const HOST_OPERATION_LIMIT: Duration = Duration::from_secs(30 * 60);
const HOST_OPERATION_STALL: Duration = Duration::from_secs(5 * 60);
const HOST_OPERATION_TIMEOUT: &str = "HOST_OPERATION_TIMEOUT: 工作区操作长时间无进展，请重试核对状态";

struct OperationDeadlines {
    overall: Instant,
    stall: Instant,
}

impl OperationDeadlines {
    fn new(now: Instant) -> Self {
        Self {
            overall: now + HOST_OPERATION_LIMIT,
            stall: now + HOST_OPERATION_STALL,
        }
    }

    fn next(&self) -> Instant {
        self.overall.min(self.stall)
    }

    fn observe(
        &mut self,
        previous: &serde_json::Value,
        current: &serde_json::Value,
        now: Instant,
    ) {
        if previous["progress"] != current["progress"] || previous["state"] != current["state"] {
            self.stall = now + HOST_OPERATION_STALL;
        }
    }
}

pub fn request(base: &str, secret: &str, mut payload: serde_json::Value) -> Result<serde_json::Value, String> {
    if !matches!(payload["action"].as_str(), Some("activate" | "enable-bundled")) {
        return request_once(base, secret, payload, None);
    }
    let mut deadlines = OperationDeadlines::new(Instant::now());
    let mut response = request_before(base, secret, payload.clone(), deadlines.next())?;
    let Some(id) = response["job"]["operationId"].as_str().map(str::to_owned) else { return Ok(response); };
    // The server owns the copy and verification job even if polling times out.
    loop {
        let job = &response["job"];
        match job["state"].as_str() {
            Some("succeeded") => {
                payload["action"] = serde_json::json!("session");
                return request_before(base, secret, payload, deadlines.overall);
            }
            Some("failed" | "cancelled") => {
                return Err(format!(
                    "{}: {}",
                    job["code"].as_str().unwrap_or("HOST_OPERATION"),
                    job["error"].as_str().unwrap_or("工作区操作未完成，可继续原操作"),
                ));
            }
            Some("running"|"cancelling") => {}
            _ => return Err("HOST_OPERATION_RESPONSE".into()),
        }
        let deadline = deadlines.next();
        std::thread::sleep(Duration::from_millis(250).min(operation_time_left(deadline)?));
        payload["action"] = serde_json::json!("operation-status");
        payload["operationId"] = serde_json::json!(id);
        let next = request_before(base, secret, payload.clone(), deadline)?;
        if next["job"]["operationId"] != id {
            return Err("HOST_OPERATION_IDENTITY".into());
        }
        deadlines.observe(job, &next["job"], Instant::now());
        response = next;
    }
}

fn operation_time_left(deadline: Instant) -> Result<Duration, &'static str> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(HOST_OPERATION_TIMEOUT);
    }
    Ok(remaining)
}

fn request_before(
    base: &str,
    secret: &str,
    payload: serde_json::Value,
    deadline: Instant,
) -> Result<serde_json::Value, String> {
    operation_time_left(deadline)?;
    let response = request_once(base, secret, payload, Some(deadline));
    operation_time_left(deadline)?;
    response
}

fn request_once(
    base: &str,
    secret: &str,
    mut payload: serde_json::Value,
    operation_deadline: Option<Instant>,
) -> Result<serde_json::Value, String> {
    payload["timestamp"] = serde_json::json!(SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| "HOST_CLOCK")?.as_millis() as u64);
    payload["nonce"] = serde_json::json!(super::identity::random_secret()?);
    let body = serde_json::to_string(&payload).map_err(|_| "HOST_REQUEST")?;
    let signed = format!("aics-desktop-host:v1\n{body}");
    let signature = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes()), signed.as_bytes());
    let proof: String = signature.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    let host = base.strip_prefix("http://127.0.0.1:").ok_or("HOST_ORIGIN")?;
    let address = format!("127.0.0.1:{host}").to_socket_addrs().map_err(|_| "HOST_ADDRESS")?.next().ok_or("HOST_ADDRESS")?;
    let timeout = match payload["action"].as_str() {
        Some("prepare-candidate" | "portable-activate") => Duration::from_secs(225),
        Some("shutdown") => Duration::from_secs(30),
        _ => Duration::from_secs(3),
    };
    let cap_timeout = |timeout| match operation_deadline {
        Some(deadline) => operation_time_left(deadline).map(|remaining| remaining.min(timeout)),
        None => Ok(timeout),
    };
    let mut stream = TcpStream::connect_timeout(&address, cap_timeout(Duration::from_secs(2))?)
        .map_err(|_| "HOST_UNAVAILABLE")?;
    let request = format!("POST /api/desktop-host HTTP/1.1\r\nHost: 127.0.0.1:{host}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nX-AICS-Host-Proof: {proof}\r\nConnection: close\r\n\r\n{body}", body.len());
    let mut pending = request.as_bytes();
    while !pending.is_empty() {
        stream.set_write_timeout(Some(cap_timeout(Duration::from_secs(3))?))
            .map_err(|_| "HOST_TIMEOUT")?;
        match stream.write(pending) {
            Ok(0) => return Err("HOST_WRITE".into()),
            Ok(written) => pending = &pending[written..],
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(_) => return Err("HOST_WRITE".into()),
        }
    }
    let mut bytes = Vec::new();
    let deadline = Instant::now() + cap_timeout(timeout)?;
    let mut buffer = [0; 4096];
    while bytes.len() < 32 * 1024 {
        let remaining = deadline.checked_duration_since(Instant::now()).filter(|time| !time.is_zero()).ok_or("HOST_READ")?;
        stream.set_read_timeout(Some(remaining)).map_err(|_| "HOST_TIMEOUT")?;
        let capacity = buffer.len().min(32 * 1024 - bytes.len());
        let read = stream.read(&mut buffer[..capacity]).map_err(|_| "HOST_READ")?;
        if read == 0 { break; }
        bytes.extend_from_slice(&buffer[..read]);
    }
    let response = String::from_utf8(bytes).map_err(|_| "HOST_RESPONSE")?;
    let (header, body) = response.split_once("\r\n\r\n").ok_or("HOST_RESPONSE")?;
    if !header.starts_with("HTTP/1.1 200 ") {
        if matches!(payload["action"].as_str(), Some("prepare-candidate" | "portable-activate" | "portable-import" | "portable-export" | "artwork-export" | "studio-video-save" | "operation-status" | "operation-cancel")) {
            if let Ok(error) = serde_json::from_str::<serde_json::Value>(body) {
                if let (Some(code), Some(message)) = (error["code"].as_str(), error["error"].as_str()) {
                    return Err(format!("{code}: {message}"));
                }
            }
        }
        return Err("HOST_REFUSED".into());
    }
    serde_json::from_str(body).map_err(|_| "HOST_RESPONSE".into())
}

pub struct OwnerSnapshot { file: std::path::PathBuf, bytes: Vec<u8> }
fn owner_file(config_root: &std::path::Path) -> Option<(std::path::PathBuf, String)> {
    let pointer = ["workspace-active.json", "workspace-candidate.json"].iter()
        .find_map(|name| std::fs::read(config_root.join(name)).ok())?;
    let pointer: serde_json::Value = serde_json::from_slice(&pointer).ok()?;
    let id = pointer["workspaceId"].as_str()?;
    if id.is_empty() || id.len() > 128 || !id.as_bytes()[0].is_ascii_alphanumeric()
        || !id.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte)) { return None; }
    let directory = config_root.join("workspaces").join(id);
    let file = directory.join(".workspace-owner.json");
    for path in [config_root.to_path_buf(), config_root.join("workspaces"), directory, file.clone()] {
        let metadata = std::fs::symlink_metadata(path).ok()?;
        #[cfg(windows)]
        { use std::os::windows::fs::MetadataExt; if metadata.file_attributes() & 0x400 != 0 { return None; } }
        if metadata.file_type().is_symlink() { return None; }
    }
    Some((file, id.to_string()))
}
pub fn owner_snapshot(config_root: &std::path::Path, pid: u32) -> Option<OwnerSnapshot> {
    let (file, id) = owner_file(config_root)?;
    let bytes = std::fs::read(&file).ok()?;
    let owner: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    if owner["workspaceId"] != id || owner["pid"].as_u64()? != u64::from(pid)
        || owner["nonce"].as_str()?.is_empty() || !owner["startedAt"].is_number() { return None; }
    Some(OwnerSnapshot { file, bytes })
}

/// An OS-confirmed exited owner can survive forced host/job teardown. Hold the
/// exact record against replacement while checking the process and unlinking it.
#[cfg(windows)]
pub fn recover_exited_owner(config_root: &std::path::Path) -> Result<bool, String> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::{
        Foundation::{CloseHandle, ERROR_INVALID_PARAMETER, FILETIME, GENERIC_READ, STILL_ACTIVE},
        Storage::FileSystem::{SetFileInformationByHandle, FileDispositionInfo, FILE_DISPOSITION_INFO, FILE_SHARE_READ, DELETE},
        System::Threading::{OpenProcess, GetExitCodeProcess, GetProcessTimes, PROCESS_QUERY_LIMITED_INFORMATION},
    };
    let Some((path, id)) = owner_file(config_root) else { return Ok(false); };
    let failure = |error| format!("WORKSPACE_OWNER_RECOVERY: {error}");
    // No write/delete sharing: an active record cannot be replaced between the
    // identity read and the handle-specific delete. The database is untouched.
    let mut file = std::fs::OpenOptions::new().access_mode(GENERIC_READ | DELETE)
        .share_mode(FILE_SHARE_READ).open(&path).map_err(failure)?;
    let mut bytes = Vec::new();
    std::io::Read::by_ref(&mut file).take(4097).read_to_end(&mut bytes).map_err(failure)?;
    if bytes.len() > 4096 { return Err("WORKSPACE_OWNER_RECOVERY: invalid owner size".into()); }
    let owner: serde_json::Value = serde_json::from_slice(&bytes).map_err(|error| format!("WORKSPACE_OWNER_RECOVERY: {error}"))?;
    let pid = owner["pid"].as_u64().filter(|pid| *pid > 0 && *pid <= u64::from(u32::MAX)).ok_or("WORKSPACE_OWNER_RECOVERY: invalid PID")? as u32;
    let started_at = owner["startedAt"].as_u64().filter(|time| *time > 0).ok_or("WORKSPACE_OWNER_RECOVERY: invalid owner identity")?;
    if owner["workspaceId"] != id || !owner["nonce"].as_str().is_some_and(|nonce| !nonce.is_empty()) {
        return Err("WORKSPACE_OWNER_RECOVERY: invalid owner identity".into());
    }
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    let exited = if process.is_null() {
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() != Some(ERROR_INVALID_PARAMETER as i32) { return Err(failure(error)); }
        true
    } else {
        let mut code = 0;
        let ok = unsafe { GetExitCodeProcess(process, &mut code) };
        let error = std::io::Error::last_os_error();
        let mut created = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let mut exit_ft = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let mut kernel_ft = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let mut user_ft = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let times_ok = unsafe { GetProcessTimes(process, &mut created, &mut exit_ft, &mut kernel_ft, &mut user_ft) };
        unsafe { CloseHandle(process); }
        if ok == 0 { return Err(failure(error)); }
        if code != STILL_ACTIVE as u32 {
            true
        } else if times_ok != 0 {
            // Detect Windows PID reuse: if the live process holding this PID was
            // created strictly after the owner record's startedAt (with 5s clock tolerance),
            // the original owner has already exited.
            let ticks = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
            const UNIX_EPOCH_TICKS: u64 = 116_444_736_000_000_000;
            let created_ms = ticks.saturating_sub(UNIX_EPOCH_TICKS) / 10_000;
            created_ms > started_at.saturating_add(5_000)
        } else {
            false
        }
    };
    if !exited { return Ok(false); }
    let disposition = FILE_DISPOSITION_INFO { DeleteFile: 1 };
    if unsafe { SetFileInformationByHandle(file.as_raw_handle() as _, FileDispositionInfo,
        &disposition as *const _ as _, std::mem::size_of_val(&disposition) as u32) } == 0 {
        return Err(failure(std::io::Error::last_os_error()));
    }
    Ok(true)
}
pub fn release_exited_owner(snapshot: Option<OwnerSnapshot>, child: &mut std::process::Child) {
    // A retained OS child handle, not a PID probe or a heartbeat timeout, proves
    // this exact managed owner exited. Unknown locks remain for explicit repair.
    if !matches!(child.try_wait(), Ok(Some(_))) { return; }
    let Some(snapshot) = snapshot else { return; };
    #[cfg(windows)]
    {
        use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
        use windows_sys::Win32::{
            Foundation::GENERIC_READ,
            Storage::FileSystem::{SetFileInformationByHandle, FileDispositionInfo, FILE_DISPOSITION_INFO, FILE_SHARE_READ, DELETE},
        };
        let Ok(mut file) = std::fs::OpenOptions::new()
            .access_mode(GENERIC_READ | DELETE)
            .share_mode(FILE_SHARE_READ)
            .open(&snapshot.file)
        else { return; };
        let mut bytes = Vec::new();
        if std::io::Read::by_ref(&mut file).take(snapshot.bytes.len() as u64 + 1).read_to_end(&mut bytes).is_ok()
            && bytes == snapshot.bytes
        {
            let disposition = FILE_DISPOSITION_INFO { DeleteFile: 1 };
            let _ = unsafe {
                SetFileInformationByHandle(
                    file.as_raw_handle() as _,
                    FileDispositionInfo,
                    &disposition as *const _ as _,
                    std::mem::size_of_val(&disposition) as u32,
                )
            };
        }
    }
    #[cfg(not(windows))]
    if std::fs::read(&snapshot.file).ok().as_ref() == Some(&snapshot.bytes) {
        let _ = std::fs::remove_file(snapshot.file);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn stall_deadline_moves_only_when_progress_or_state_changes() {
        let start = Instant::now();
        let mut deadlines = OperationDeadlines::new(start);
        let original = json!({"state":"running","progress":{"completed":0}});
        let advancing = json!({"state":"running","progress":{"completed":1}});
        let cancelling = json!({"state":"cancelling","progress":{"completed":1}});

        let after_one_minute = start + Duration::from_secs(60);
        deadlines.observe(&original, &original, after_one_minute);
        assert_eq!(deadlines.next(), start + HOST_OPERATION_STALL);

        deadlines.observe(&original, &advancing, after_one_minute);
        assert_eq!(deadlines.next(), after_one_minute + HOST_OPERATION_STALL);

        let after_two_minutes = start + Duration::from_secs(120);
        deadlines.observe(&advancing, &cancelling, after_two_minutes);
        assert_eq!(deadlines.next(), after_two_minutes + HOST_OPERATION_STALL);
    }

    #[test]
    fn continuous_progress_does_not_extend_the_overall_deadline() {
        let start = Instant::now();
        let mut deadlines = OperationDeadlines::new(start);
        let overall = start + HOST_OPERATION_LIMIT;
        let mut previous = json!({"state":"running","progress":0});
        for minute in (4..30).step_by(4) {
            let now = start + Duration::from_secs(minute * 60);
            assert!(now < deadlines.next());
            let current = json!({"state":"running","progress":minute});
            deadlines.observe(&previous, &current, now);
            previous = current;
        }
        assert_eq!(deadlines.next(), overall);
        assert_eq!(operation_time_left(start), Err(HOST_OPERATION_TIMEOUT));
    }
}
