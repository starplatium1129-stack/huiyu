use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use huiyu_desktop_protocol::catalog::{SLICE_ACTION, SLICE_BATCH_ACTION};
use huiyu_desktop_protocol::gateway::{
    self as protocol, HOST_PATH, HOST_PROOF_HEADER, HOST_RESPONSE_PROOF_HEADER,
};
use ring::digest;

const MAX_HOST_RESPONSE_BYTES: usize = 128 * 1024;

pub struct HostCallReply {
    pub payload: serde_json::Value,
    pub verified_by_header: bool,
}

fn is_safe_readonly_action(action: Option<&str>) -> bool {
    matches!(
        action,
        Some(SLICE_ACTION | SLICE_BATCH_ACTION | "session" | "operation-status")
    )
}

fn action_timeout(action: Option<&str>) -> Duration {
    match action {
        Some("prepare-candidate" | "portable-activate") => Duration::from_secs(225),
        Some(protocol::SHUTDOWN) => Duration::from_secs(30),
        _ => Duration::from_secs(3),
    }
}

fn extract_response_proof_header(header_block: &str) -> Result<Option<&str>, &'static str> {
    let mut found = None;
    for line in header_block.split("\r\n").skip(1) {
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case(HOST_RESPONSE_PROOF_HEADER) {
                if found.is_some() {
                    return Err("HOST_IDENTITY_UNAVAILABLE");
                }
                found = Some(value.trim());
            }
        }
    }
    Ok(found)
}

fn is_retryable_keepalive_eof(err: &reqwest::Error) -> bool {
    if err.is_timeout() || err.is_connect() || err.is_body() || err.is_decode() {
        return false;
    }
    let mut source = std::error::Error::source(err);
    while let Some(cause) = source {
        if let Some(io_err) = cause.downcast_ref::<std::io::Error>() {
            if matches!(
                io_err.kind(),
                std::io::ErrorKind::UnexpectedEof
                    | std::io::ErrorKind::ConnectionReset
                    | std::io::ErrorKind::ConnectionAborted
                    | std::io::ErrorKind::BrokenPipe
            ) {
                return true;
            }
        }
        let msg = cause.to_string();
        if msg.contains("connection closed before message completed")
            || msg.contains("channel closed")
            || msg.contains("unexpected end of file")
        {
            return true;
        }
        source = cause.source();
    }
    false
}

fn format_refused_error(action: Option<&str>, body: &[u8]) -> String {
    if matches!(
        action,
        Some(
            "prepare-candidate"
                | "portable-activate"
                | "portable-import"
                | "portable-export"
                | "artwork-export"
                | "studio-video-save"
                | "operation-status"
                | "operation-cancel"
        )
    ) {
        if let Ok(error) = serde_json::from_slice::<serde_json::Value>(body) {
            if let (Some(code), Some(message)) = (error["code"].as_str(), error["error"].as_str()) {
                return format!("{code}: {message}");
            }
        }
    }
    "HOST_REFUSED".into()
}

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

pub fn request(base: &str, secret: &str, payload: serde_json::Value) -> Result<serde_json::Value, String> {
    request_verified(base, secret, payload).map(|reply| reply.payload)
}

pub fn request_verified(base: &str, secret: &str, mut payload: serde_json::Value) -> Result<HostCallReply, String> {
    if !matches!(payload["action"].as_str(), Some("activate" | "enable-bundled")) {
        return request_once(base, secret, payload, None);
    }
    let mut deadlines = OperationDeadlines::new(Instant::now());
    let mut response = request_before(base, secret, payload.clone(), deadlines.next())?;
    let mut verified_all = response.verified_by_header;
    let Some(id) = response.payload["job"]["operationId"].as_str().map(str::to_owned) else {
        return Ok(response);
    };
    // The server owns the copy and verification job even if polling times out.
    loop {
        let job = &response.payload["job"];
        match job["state"].as_str() {
            Some("succeeded") => {
                payload["action"] = serde_json::json!("session");
                let mut final_reply = request_before(base, secret, payload, deadlines.overall)?;
                final_reply.verified_by_header &= verified_all;
                return Ok(final_reply);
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
        verified_all &= next.verified_by_header;
        if next.payload["job"]["operationId"] != id {
            return Err("HOST_OPERATION_IDENTITY".into());
        }
        deadlines.observe(job, &next.payload["job"], Instant::now());
        response = next;
    }
}

pub async fn request_async(
    client: &reqwest::Client,
    base: &str,
    secret: &str,
    payload: serde_json::Value,
) -> Result<HostCallReply, String> {
    let action = payload["action"].as_str().map(str::to_owned);
    let can_retry = is_safe_readonly_action(action.as_deref());
    let timeout = action_timeout(action.as_deref());
    let url = format!("{base}{HOST_PATH}");
    let max_attempts = if can_retry { 2 } else { 1 };

    for attempt in 0..max_attempts {
        let mut attempt_payload = payload.clone();
        let nonce = super::identity::random_secret()?;
        attempt_payload["timestamp"] = serde_json::json!(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|_| "HOST_CLOCK")?
                .as_millis() as u64
        );
        attempt_payload["nonce"] = serde_json::json!(&nonce);
        let body = serde_json::to_string(&attempt_payload).map_err(|_| "HOST_REQUEST")?;
        let proof = protocol::sign_host_body(secret, body.as_bytes());

        let send_result = client
            .post(&url)
            .timeout(timeout)
            .header("content-type", "application/json")
            .header(HOST_PROOF_HEADER, proof)
            .body(body)
            .send()
            .await;

        let mut response = match send_result {
            Ok(resp) => resp,
            Err(err) => {
                if can_retry && attempt + 1 < max_attempts && is_retryable_keepalive_eof(&err) {
                    continue;
                }
                if err.is_connect() {
                    return Err("HOST_UNAVAILABLE".into());
                }
                if err.is_timeout() {
                    return Err("HOST_TIMEOUT".into());
                }
                return Err("HOST_READ".into());
            }
        };

        let status = response.status();
        let mut proof_headers = response.headers().get_all(HOST_RESPONSE_PROOF_HEADER).iter();
        let header_proof = match (proof_headers.next(), proof_headers.next()) {
            (Some(_), Some(_)) => return Err("HOST_IDENTITY_UNAVAILABLE".into()),
            (Some(val), None) => Some(
                val.to_str()
                    .map_err(|_| "HOST_IDENTITY_UNAVAILABLE".to_string())?
                    .trim()
                    .to_owned(),
            ),
            (None, _) => None,
        };

        let mut body_bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "HOST_READ")? {
            if body_bytes.len().saturating_add(chunk.len()) > MAX_HOST_RESPONSE_BYTES {
                return Err("HOST_RESPONSE".into());
            }
            body_bytes.extend_from_slice(&chunk);
        }

        if status != reqwest::StatusCode::OK {
            return Err(format_refused_error(action.as_deref(), &body_bytes));
        }

        let verified_by_header = match header_proof.as_deref() {
            Some(proof_str) => {
                if !protocol::verify_host_response(secret, &nonce, &body_bytes, proof_str) {
                    return Err("HOST_IDENTITY_UNAVAILABLE".into());
                }
                true
            }
            None => false,
        };

        let parsed = serde_json::from_slice(&body_bytes).map_err(|_| "HOST_RESPONSE")?;
        return Ok(HostCallReply {
            payload: parsed,
            verified_by_header,
        });
    }

    Err("HOST_READ".into())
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
) -> Result<HostCallReply, String> {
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
) -> Result<HostCallReply, String> {
    let nonce = super::identity::random_secret()?;
    payload["timestamp"] = serde_json::json!(SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| "HOST_CLOCK")?.as_millis() as u64);
    payload["nonce"] = serde_json::json!(&nonce);
    let body = serde_json::to_string(&payload).map_err(|_| "HOST_REQUEST")?;
    let proof = protocol::sign_host_body(secret, body.as_bytes());
    let host = base.strip_prefix("http://127.0.0.1:").ok_or("HOST_ORIGIN")?;
    let port: u16 = host.parse().map_err(|_| "HOST_ADDRESS")?;
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let timeout = action_timeout(payload["action"].as_str());
    let cap_timeout = |timeout| match operation_deadline {
        Some(deadline) => operation_time_left(deadline).map(|remaining| remaining.min(timeout)),
        None => Ok(timeout),
    };
    let mut stream = TcpStream::connect_timeout(&address, cap_timeout(Duration::from_secs(2))?)
        .map_err(|_| "HOST_UNAVAILABLE")?;
    let _ = stream.set_nodelay(true);
    let request = format!("POST {HOST_PATH} HTTP/1.1\r\nHost: 127.0.0.1:{host}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{HOST_PROOF_HEADER}: {proof}\r\nConnection: close\r\n\r\n{body}", body.len());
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
    while bytes.len() < MAX_HOST_RESPONSE_BYTES {
        let remaining = deadline.checked_duration_since(Instant::now()).filter(|time| !time.is_zero()).ok_or("HOST_READ")?;
        stream.set_read_timeout(Some(remaining)).map_err(|_| "HOST_TIMEOUT")?;
        let capacity = buffer.len().min(MAX_HOST_RESPONSE_BYTES - bytes.len());
        let read = stream.read(&mut buffer[..capacity]).map_err(|_| "HOST_READ")?;
        if read == 0 { break; }
        bytes.extend_from_slice(&buffer[..read]);
    }
    let split = bytes
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or("HOST_RESPONSE")?;
    let header = std::str::from_utf8(&bytes[..split]).map_err(|_| "HOST_RESPONSE")?;
    let body_bytes = &bytes[split + 4..];
    if !header.starts_with("HTTP/1.1 200 ") {
        return Err(format_refused_error(payload["action"].as_str(), body_bytes));
    }
    let verified_by_header = match extract_response_proof_header(header)? {
        Some(proof_str) => {
            if !protocol::verify_host_response(secret, &nonce, body_bytes, proof_str) {
                return Err("HOST_IDENTITY_UNAVAILABLE".into());
            }
            true
        }
        None => false,
    };
    let parsed = serde_json::from_slice(body_bytes).map_err(|_| "HOST_RESPONSE")?;
    Ok(HostCallReply {
        payload: parsed,
        verified_by_header,
    })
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
    let disposition = FILE_DISPOSITION_INFO { DeleteFile: true };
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
            let disposition = FILE_DISPOSITION_INFO { DeleteFile: true };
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

    #[test]
    fn response_proof_header_extraction_handles_case_missing_and_duplicates() {
        let h_ok = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nx-aics-host-response-proof: abcdef\r\n";
        assert_eq!(extract_response_proof_header(h_ok), Ok(Some("abcdef")));

        let h_missing = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n";
        assert_eq!(extract_response_proof_header(h_missing), Ok(None));

        let h_dup = "HTTP/1.1 200 OK\r\nX-AICS-Host-Response-Proof: aaa\r\nx-aics-host-response-proof: bbb\r\n";
        assert!(extract_response_proof_header(h_dup).is_err());
    }

    #[test]
    fn readonly_retry_allowlist_excludes_mutating_actions() {
        assert!(is_safe_readonly_action(Some(SLICE_ACTION)));
        assert!(is_safe_readonly_action(Some(SLICE_BATCH_ACTION)));
        assert!(is_safe_readonly_action(Some("session")));
        assert!(is_safe_readonly_action(Some("operation-status")));

        assert!(!is_safe_readonly_action(Some("shutdown")));
        assert!(!is_safe_readonly_action(Some("activate")));
        assert!(!is_safe_readonly_action(Some("prepare-candidate")));
        assert!(!is_safe_readonly_action(Some("portable-export")));
        assert!(!is_safe_readonly_action(Some("operation-cancel")));
        assert!(!is_safe_readonly_action(None));
    }
}
