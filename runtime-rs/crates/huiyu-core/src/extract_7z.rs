use crate::file_paths;
use sevenz_rust2::{ArchiveReader, Password};
use std::{
    collections::{HashSet, VecDeque},
    fs::{self, File},
    io::{self, BufWriter, Write},
    path::{Component, Path, PathBuf},
    sync::{
        Condvar, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::Instant,
};

const MAX_QUEUE_BYTES: usize = 64 * 1024 * 1024;
const MAX_QUEUE_JOBS: usize = 256;
const WHOLE_FILE_THRESHOLD: u64 = 4 * 1024 * 1024;
const STREAM_CHUNK_BYTES: usize = 512 * 1024;
const STREAM_CHANNEL_DEPTH: usize = 4;
const STREAM_BUDGET_BYTES: usize = STREAM_CHUNK_BYTES * STREAM_CHANNEL_DEPTH;

pub fn cli(args: &[String]) -> io::Result<Option<()>> {
    if args.get(1).map(String::as_str) != Some("extract-7z") {
        return Ok(None);
    }
    if args.len() != 4 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "用法: huiyu-runtime extract-7z <archive> <destination>",
        ));
    }
    extract(Path::new(&args[2]), Path::new(&args[3]))?;
    Ok(Some(()))
}

fn check_no_reparse_if_present(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            let mut blocked = meta.file_type().is_symlink();
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
                if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                    blocked = true;
                }
            }
            if blocked {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "禁止通过符号链接或重解析点解压文件",
                ));
            }
            Ok(())
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

fn ensure_clean_ancestors(root: &Path, target: &Path) -> io::Result<()> {
    let Ok(relative) = target.strip_prefix(root) else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "压缩包路径越出目标目录",
        ));
    };
    let mut cursor = root.to_path_buf();
    for component in relative.components() {
        cursor.push(component.as_os_str());
        check_no_reparse_if_present(&cursor)?;
    }
    Ok(())
}

fn ensure_clean_destination_ancestors(destination: &Path) -> io::Result<()> {
    let abs = file_paths::absolute(destination)?;
    let mut cursor = PathBuf::new();
    for part in abs.components() {
        cursor.push(part.as_os_str());
        #[cfg(windows)]
        if matches!(
            part,
            Component::Prefix(prefix)
                if matches!(
                    prefix.kind(),
                    std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)
                )
        ) {
            continue;
        }
        check_no_reparse_if_present(&cursor)?;
    }
    Ok(())
}

fn safe_relative(name: &str) -> io::Result<PathBuf> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.contains(':')
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || trimmed.bytes().any(|b| b == 0 || b < 0x20)
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("压缩包包含非法路径：{name}"),
        ));
    }
    let normalized = trimmed.replace('\\', "/");
    let mut out = PathBuf::new();
    for segment in normalized.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("压缩包包含上级目录跳转：{name}"),
            ));
        }
        out.push(segment);
    }
    if out.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("压缩包路径无效：{name}"),
        ));
    }
    Ok(out)
}

fn ensure_clean_dir(
    root: &Path,
    dir: &Path,
    verified_dirs: &mut HashSet<PathBuf>,
) -> io::Result<()> {
    if verified_dirs.contains(dir) {
        return Ok(());
    }
    ensure_clean_ancestors(root, dir)?;
    fs::create_dir_all(dir)?;
    ensure_clean_ancestors(root, dir)?;
    verified_dirs.insert(dir.to_path_buf());
    Ok(())
}

enum WriteJob {
    Whole {
        target: PathBuf,
        data: Vec<u8>,
        budget: usize,
    },
    Stream {
        target: PathBuf,
        rx: mpsc::Receiver<Vec<u8>>,
        expected_size: u64,
        budget: usize,
    },
}

struct QueueState {
    jobs: VecDeque<WriteJob>,
    queued_bytes: usize,
    active_workers: usize,
    closed: bool,
    error: Option<io::Error>,
}

struct WriteQueue {
    state: Mutex<QueueState>,
    not_empty: Condvar,
    not_full: Condvar,
    drained: Condvar,
    failed: AtomicBool,
}

impl WriteQueue {
    fn new() -> Self {
        Self {
            state: Mutex::new(QueueState {
                jobs: VecDeque::new(),
                queued_bytes: 0,
                active_workers: 0,
                closed: false,
                error: None,
            }),
            not_empty: Condvar::new(),
            not_full: Condvar::new(),
            drained: Condvar::new(),
            failed: AtomicBool::new(false),
        }
    }

    fn is_failed(&self) -> bool {
        self.failed.load(Ordering::Acquire)
    }

    fn record_error(&self, err: io::Error) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.error.is_none() {
            state.error = Some(err);
        }
        self.failed.store(true, Ordering::Release);
        // Drop pending queued jobs so any streaming Receiver is closed immediately
        // and the decoder thread never blocks on a full sync_channel.
        state.jobs.clear();
        state.queued_bytes = 0;
        self.not_empty.notify_all();
        self.not_full.notify_all();
        self.drained.notify_all();
    }

    fn take_error(&self) -> Option<io::Error> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.error.take()
    }

    fn push(&self, job: WriteJob, budget: usize) -> io::Result<()> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while !state.closed
            && state.error.is_none()
            && (state.jobs.len() >= MAX_QUEUE_JOBS
                || (state.queued_bytes > 0 && state.queued_bytes + budget > MAX_QUEUE_BYTES))
        {
            state = self.not_full.wait(state).unwrap_or_else(|e| e.into_inner());
        }
        if let Some(err) = state.error.take() {
            return Err(err);
        }
        if state.closed || self.is_failed() {
            return Err(io::Error::other("解压写入队列已中止"));
        }
        state.jobs.push_back(job);
        state.queued_bytes += budget;
        self.not_empty.notify_one();
        Ok(())
    }

    fn pop(&self) -> Option<WriteJob> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if state.error.is_some() || self.is_failed() {
                return None;
            }
            if let Some(job) = state.jobs.pop_front() {
                state.active_workers += 1;
                return Some(job);
            }
            if state.closed {
                return None;
            }
            state = self.not_empty.wait(state).unwrap_or_else(|e| e.into_inner());
        }
    }

    fn finish_job(&self, budget: usize) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.queued_bytes = state.queued_bytes.saturating_sub(budget);
        state.active_workers = state.active_workers.saturating_sub(1);
        self.not_full.notify_all();
        if state.jobs.is_empty() && state.active_workers == 0 {
            self.drained.notify_all();
        }
    }

    fn drain(&self) -> io::Result<()> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while state.error.is_none() && (!state.jobs.is_empty() || state.active_workers > 0) {
            state = self.drained.wait(state).unwrap_or_else(|e| e.into_inner());
        }
        if let Some(err) = state.error.take() {
            return Err(err);
        }
        Ok(())
    }

    fn close(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.closed = true;
        self.not_empty.notify_all();
        self.not_full.notify_all();
        self.drained.notify_all();
    }
}

fn run_writer_worker(queue: &WriteQueue) {
    while let Some(job) = queue.pop() {
        let (budget, result) = match job {
            WriteJob::Whole {
                target,
                data,
                budget,
            } => {
                let res = (|| -> io::Result<()> {
                    let mut out = File::create(&target)?;
                    out.write_all(&data)?;
                    Ok(())
                })();
                drop(data);
                (budget, res)
            }
            WriteJob::Stream {
                target,
                rx,
                expected_size,
                budget,
            } => {
                let res = (|| -> io::Result<()> {
                    let out = File::create(&target)?;
                    let cap = (expected_size as usize).clamp(8 * 1024, STREAM_CHUNK_BYTES);
                    let mut writer = BufWriter::with_capacity(cap, out);
                    for chunk in rx {
                        writer.write_all(&chunk)?;
                    }
                    writer.flush()?;
                    Ok(())
                })();
                (budget, res)
            }
        };
        queue.finish_job(budget);
        if let Err(err) = result {
            queue.record_error(err);
            return;
        }
    }
}

fn target_key(path: &Path) -> String {
    let text = path.to_string_lossy();
    if cfg!(windows) {
        text.to_ascii_lowercase()
    } else {
        text.into_owned()
    }
}

fn dispatch_file_entry(
    entry: &sevenz_rust2::ArchiveEntry,
    reader: &mut dyn io::Read,
    target: PathBuf,
    queue: &WriteQueue,
) -> io::Result<()> {
    if entry.size <= WHOLE_FILE_THRESHOLD {
        let threshold = WHOLE_FILE_THRESHOLD as usize;
        let initial_cap = (entry.size as usize).min(threshold);
        let mut data = Vec::with_capacity(initial_cap);
        let mut buf = [0u8; 64 * 1024];
        loop {
            if queue.is_failed() {
                return Err(queue
                    .take_error()
                    .unwrap_or_else(|| io::Error::other("解压写入失败")));
            }
            let n = reader.read(&mut buf)?;
            if n == 0 {
                let budget = data.len();
                return queue.push(
                    WriteJob::Whole {
                        target,
                        data,
                        budget,
                    },
                    budget,
                );
            }
            if data.len() + n > threshold {
                // Undeclared or larger-than-4MiB stream: transition cleanly into bounded chunk streaming.
                let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(STREAM_CHANNEL_DEPTH);
                queue.push(
                    WriteJob::Stream {
                        target,
                        rx,
                        expected_size: entry.size.max((data.len() + n) as u64),
                        budget: STREAM_BUDGET_BYTES,
                    },
                    STREAM_BUDGET_BYTES,
                )?;
                if !data.is_empty() && tx.send(data).is_err() {
                    return Err(queue
                        .take_error()
                        .unwrap_or_else(|| io::Error::other("解压写入线程已退出")));
                }
                if tx.send(buf[..n].to_vec()).is_err() {
                    return Err(queue
                        .take_error()
                        .unwrap_or_else(|| io::Error::other("解压写入线程已退出")));
                }
                return stream_remaining_chunks(reader, tx, queue);
            }
            data.extend_from_slice(&buf[..n]);
        }
    }

    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(STREAM_CHANNEL_DEPTH);
    queue.push(
        WriteJob::Stream {
            target,
            rx,
            expected_size: entry.size,
            budget: STREAM_BUDGET_BYTES,
        },
        STREAM_BUDGET_BYTES,
    )?;
    stream_remaining_chunks(reader, tx, queue)
}

fn stream_remaining_chunks(
    reader: &mut dyn io::Read,
    tx: mpsc::SyncSender<Vec<u8>>,
    queue: &WriteQueue,
) -> io::Result<()> {
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
    loop {
        if queue.is_failed() {
            drop(tx);
            return Err(queue
                .take_error()
                .unwrap_or_else(|| io::Error::other("解压写入失败")));
        }
        let mut filled = 0usize;
        while filled < STREAM_CHUNK_BYTES {
            let n = reader.read(&mut buf[filled..])?;
            if n == 0 {
                break;
            }
            filled += n;
        }
        if filled == 0 {
            break;
        }
        let chunk = buf[..filled].to_vec();
        if tx.send(chunk).is_err() {
            return Err(queue
                .take_error()
                .unwrap_or_else(|| io::Error::other("解压写入线程已退出")));
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn process_entry(
    entry: &sevenz_rust2::ArchiveEntry,
    reader: &mut dyn io::Read,
    root: &Path,
    total: u64,
    done: &mut u64,
    last_report: &mut Instant,
    verified_dirs: &mut HashSet<PathBuf>,
    seen_targets: &mut HashSet<String>,
    queue: &WriteQueue,
) -> std::result::Result<bool, sevenz_rust2::Error> {
    if queue.is_failed() {
        let msg = queue
            .take_error()
            .map(|e| e.to_string())
            .unwrap_or_else(|| "解压写入失败".into());
        return Err(sevenz_rust2::Error::Other(msg.into()));
    }
    *done += 1;
    if entry.is_anti_item {
        return Ok(true);
    }
    let rel =
        safe_relative(entry.name()).map_err(|e| sevenz_rust2::Error::Other(e.to_string().into()))?;
    if rel.as_os_str().is_empty() {
        return Ok(true);
    }
    let target = root.join(&rel);
    if entry.is_directory {
        ensure_clean_dir(root, &target, verified_dirs)
            .map_err(|e| sevenz_rust2::Error::Other(e.to_string().into()))?;
    } else {
        if let Some(parent) = target.parent() {
            ensure_clean_dir(root, parent, verified_dirs)
                .map_err(|e| sevenz_rust2::Error::Other(e.to_string().into()))?;
        }
        let key = target_key(&target);
        if !seen_targets.insert(key) {
            // Drain in-flight writes before overwriting a duplicate path so workers never race.
            queue
                .drain()
                .map_err(|e| sevenz_rust2::Error::Other(e.to_string().into()))?;
        }
        check_no_reparse_if_present(&target)
            .map_err(|e| sevenz_rust2::Error::Other(e.to_string().into()))?;
        dispatch_file_entry(entry, reader, target, queue)
            .map_err(|e| sevenz_rust2::Error::Other(e.to_string().into()))?;
    }
    if last_report.elapsed().as_millis() >= 200 || *done == total {
        *last_report = Instant::now();
        eprintln!(
            "HUIYU:ENV|{done}|{total}|正在解压（{done}/{total}）：{}",
            rel.display()
        );
    }
    Ok(true)
}

fn extract(archive: &Path, destination: &Path) -> io::Result<()> {
    if !archive.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "待解压的 .7z 文件不存在",
        ));
    }
    ensure_clean_destination_ancestors(destination)?;
    fs::create_dir_all(destination)?;
    check_no_reparse_if_present(destination)?;
    let root = file_paths::absolute(destination)?;
    let mut reader = ArchiveReader::open(archive, Password::empty())
        .map_err(|e| io::Error::other(format!("无法打开 .7z 运行包：{e}")))?;
    let total = reader.archive().files.len() as u64;
    let mut done = 0u64;
    let mut last_report = Instant::now();
    let mut verified_dirs = HashSet::new();
    verified_dirs.insert(root.clone());
    let mut seen_targets = HashSet::new();

    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(2, 8);
    let queue = WriteQueue::new();

    let decode_res = std::thread::scope(|scope| {
        for _ in 0..workers {
            let queue_ref = &queue;
            scope.spawn(move || run_writer_worker(queue_ref));
        }
        let res = reader.for_each_entries(|entry, entry_reader| {
            process_entry(
                entry,
                entry_reader,
                &root,
                total,
                &mut done,
                &mut last_report,
                &mut verified_dirs,
                &mut seen_targets,
                &queue,
            )
        });
        queue.close();
        res
    });

    if let Some(writer_err) = queue.take_error() {
        return Err(io::Error::new(
            writer_err.kind(),
            format!("解压 .7z 运行包写入失败：{writer_err}"),
        ));
    }
    decode_res.map_err(|e| io::Error::other(format!("解压 .7z 运行包失败：{e}")))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_relative_rejects_traversal_and_control_bytes() {
        for bad in [
            "",
            "   ",
            "../evil.dll",
            "a/../../evil.dll",
            "a\\..\\evil.dll",
            "/abs/file",
            "\\abs\\file",
            "C:evil.dll",
            "C:\\evil.dll",
            "ok\0bad.dll",
            "ok\nbad.dll",
        ] {
            assert!(safe_relative(bad).is_err(), "expected rejection for {bad:?}");
        }
        assert_eq!(safe_relative("sub/dir/./file.dll").unwrap(), PathBuf::from("sub/dir/file.dll"));
    }

    #[test]
    fn ensure_clean_ancestors_rejects_dangling_symlink() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("dest");
        fs::create_dir_all(&root).unwrap();
        let outside = dir.path().join("outside-nonexistent.dll");
        let link = root.join("payload.dll");
        #[cfg(windows)]
        let created = std::os::windows::fs::symlink_file(&outside, &link);
        #[cfg(unix)]
        let created = std::os::unix::fs::symlink(&outside, &link);
        if created.is_err() {
            // Unprivileged Windows without Developer Mode cannot create file symlinks; skip gracefully.
            return;
        }
        assert!(!link.exists(), "fixture must be a dangling symlink");
        let err = ensure_clean_ancestors(&root, &link).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
    }

    fn build_7z_archive(path: &Path, entries: &[(&str, &[u8])]) {
        let mut writer = sevenz_rust2::ArchiveWriter::create(path).unwrap();
        for &(name, bytes) in entries {
            let entry = sevenz_rust2::ArchiveEntry::new_file(name);
            writer
                .push_archive_entry(entry, Some(std::io::Cursor::new(bytes)))
                .unwrap();
        }
        writer.finish().unwrap();
    }

    #[test]
    fn extract_handles_multi_file_and_large_streaming_file() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("bundle.7z");
        let dest = dir.path().join("out");

        // > 4 MiB payload exercises the bounded streaming sync_channel path.
        let large_bytes: Vec<u8> = (0..(5 * 1024 * 1024 + 137))
            .map(|i| ((i * 31 + 7) & 0xff) as u8)
            .collect();
        let small_files: Vec<(String, Vec<u8>)> = (0..24)
            .map(|i| {
                (
                    format!("nested/dir_{}/file_{i}.bin", i % 4),
                    format!("small-payload-{i}-").repeat(64).into_bytes(),
                )
            })
            .collect();

        let mut specs: Vec<(&str, &[u8])> = small_files
            .iter()
            .map(|(n, b)| (n.as_str(), b.as_slice()))
            .collect();
        specs.push(("weights/large.bin", &large_bytes));
        build_7z_archive(&archive, &specs);

        extract(&archive, &dest).expect("7z extraction should succeed");

        for (name, bytes) in &small_files {
            assert_eq!(fs::read(dest.join(name)).unwrap(), *bytes);
        }
        assert_eq!(fs::read(dest.join("weights/large.bin")).unwrap(), large_bytes);
    }

    #[test]
    fn extract_propagates_writer_error_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("fail.7z");
        let dest = dir.path().join("out");
        fs::create_dir_all(&dest).unwrap();

        let large_bytes = vec![0xABu8; 5 * 1024 * 1024];
        build_7z_archive(
            &archive,
            &[
                ("ok_first.txt", b"hello"),
                ("blocked.bin", &large_bytes),
                ("never_or_after.txt", b"tail"),
            ],
        );
        // Pre-create a directory at the exact target file path so File::create fails in a writer thread.
        fs::create_dir_all(dest.join("blocked.bin")).unwrap();

        let err = extract(&archive, &dest).expect_err("writer failure must propagate");
        assert!(
            !err.to_string().is_empty(),
            "error message should describe writer failure"
        );
    }
}
