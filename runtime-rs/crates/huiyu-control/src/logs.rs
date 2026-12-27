//! Redacted, rotation-aware tails of the three control-owned logs.
use huiyu_core::file_identity::{self, Identity, Version};
use std::sync::{Arc, Mutex};
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::Path,
};
use tokio_util::sync::CancellationToken;

type Stamp = (Identity, Version);
struct Tail {
    stamp: Stamp,
    lines: Vec<Arc<String>>,
}
#[derive(Default)]
struct Cache {
    // Fixed runtime paths only; no handles or unredacted log contents survive a read.
    tails: [Option<Tail>; 3],
}
fn stamp(file: &File) -> std::io::Result<Stamp> {
    Ok((file_identity::opened(file)?, Version::of(file)?))
}
fn current(file: &File, path: &Path, expected: &Stamp) -> bool {
    stamp(file).ok().as_ref() == Some(expected)
        && File::open(path).and_then(|file| stamp(&file)).ok().as_ref() == Some(expected)
}
fn read_tail(
    redact: &impl Fn(&str) -> String,
    path: &Path,
    previous: Option<Tail>,
) -> std::io::Result<(Vec<Arc<String>>, Option<Tail>)> {
    // Reopen on every poll, including hits: deletion, replacement and denied
    // read access must never be hidden by a remembered tail.
    let mut file = File::open(path)?;
    let before = stamp(&file).ok();
    if let Some(previous) = previous
        && before.as_ref() == Some(&previous.stamp)
        && current(&file, path, &previous.stamp)
    {
        return Ok((previous.lines.clone(), Some(previous)));
    }
    let length = file.metadata()?.len();
    file.seek(SeekFrom::Start(length.saturating_sub(64 * 1024)))?;
    let mut bytes = Vec::new();
    (&mut file).take(64 * 1024).read_to_end(&mut bytes)?;
    let text = String::from_utf8_lossy(&bytes);
    let mut lines: Vec<_> = text
        .lines()
        .rev()
        .filter(|line| !line.is_empty())
        .take(30)
        .map(|line| Arc::new(redact(line)))
        .collect();
    lines.reverse();
    // Reuse the existing identity/version authority, including change time.
    // Unstable reads or unsupported identity APIs keep the ordinary fresh-read path.
    let next = before
        .filter(|before| current(&file, path, before))
        .map(|stamp| Tail {
            stamp,
            lines: lines.clone(),
        });
    Ok((lines, next))
}

#[derive(Default)]
pub struct LogTails(Mutex<Cache>);
impl LogTails {
    pub fn read(
        &self,
        root: &Path,
        cancel: &CancellationToken,
        redact: impl Fn(&str) -> String,
    ) -> Vec<Arc<String>> {
        let mut lines = Vec::new();
        for (index, name) in ["gateway.log", "tunnel.log", "control.log"]
            .iter()
            .enumerate()
        {
            // A blocking read cannot be interrupted, but dropped requests and
            // shutdown must not continue on to the remaining log files.
            if cancel.is_cancelled() {
                break;
            }
            let path = root.join("logs").join(name);
            // Taking first also clears the slot on any open/metadata/read failure.
            let previous = self.0.lock().unwrap().tails[index].take();
            if let Ok((tail, next)) = read_tail(&redact, &path, previous) {
                lines.extend(tail);
                // Concurrent readers may publish out of order; every later
                // reuse still reopens the path and validates the full stamp.
                self.0.lock().unwrap().tails[index] = next;
            }
        }
        lines
    }
}

use std::borrow::Cow;
pub fn redact<'a>(message: &str, secrets: impl IntoIterator<Item = &'a str>) -> String {
    let mut value = Cow::Borrowed(message);
    for secret in secrets {
        if !secret.is_empty() && value.contains(secret) {
            value = Cow::Owned(value.replace(secret, "[redacted]"));
        }
    }
    static SENSITIVE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
                r#"(?i)https://[^\s]+trycloudflare\.com[^\s]*|https?://[^\s/@]+:[^\s/@]+@|bearer\s+[^\s,;"']+|\b(?:token|aics_token|api[-_]?key|password|secret|authorization)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;&]+)|\b[a-f0-9]{32,}\b"#,
            )
            .unwrap()
    });
    match SENSITIVE.replace_all(&value, "[redacted]") {
        Cow::Owned(redacted) => redacted,
        Cow::Borrowed(_) => value.into_owned(),
    }
}

#[cfg(test)]
mod bench_tests {
    use super::*;
    use crate::voice_budget::InferenceMemorySnapshot;
    use crate::vram_scheduler::{VramDemand, VramResidentState, plan_reclamation};
    use huiyu_core::{host_memory::HostMemorySnapshot, runtime_ports::VoiceCoexistKind};
    use std::hint::black_box;
    use std::time::Instant;

    #[test]
    #[ignore = "Manual 1:1 Rust vs Blood huiyu-control pure-logic microbenchmark"]
    fn rust_huiyu_control_bench() {
        const GIB: u64 = 1 << 30;
        let host = Some(HostMemorySnapshot {
            total_phys: 32 * GIB,
            avail_phys: 16 * GIB,
            avail_commit: 20 * GIB,
        });
        let snap_low = InferenceMemorySnapshot {
            total_vram: Some(16 * GIB),
            free_vram: Some(2560 * (1 << 20)),
            host,
        };
        let snap_ok = InferenceMemorySnapshot {
            total_vram: Some(16 * GIB),
            free_vram: Some(4608 * (1 << 20)),
            host,
        };
        let residents = VramResidentState {
            upscaler_resident: true,
            standby_worker_resident: true,
            interrogate_gpu_resident: true,
            voice_resident: Some(VoiceCoexistKind::Irodori),
            llama_active: false,
            comfy_active: false,
        };
        let demand = VramDemand {
            required_free_bytes: 4 * GIB,
            allow_voice_coexist: true,
            native_only: true,
            is_foreground: true,
        };

        let mut samples = Vec::with_capacity(21);
        for _ in 0..21 {
            let t0 = Instant::now();
            let mut acc = 0usize;
            for _ in 0..50_000 {
                let p1 = plan_reclamation(black_box(snap_low), black_box(residents), black_box(demand));
                let p2 = plan_reclamation(black_box(snap_ok), black_box(residents), black_box(demand));
                acc = acc.wrapping_add(p1.evict.len() + p2.evict.len());
            }
            black_box(acc);
            samples.push(t0.elapsed().as_nanos() as f64 / 50_000.0);
        }
        samples.sort_by(|a, b| a.total_cmp(b));
        println!("rust_vram_plan_reclamation: median={:.2} ns/iter", samples[10]);

        let lines = [
            "2026-12-27T10:00:01Z INFO gateway request method=GET path=/api/catalog/character?id=nene status=200 elapsed=165us",
            "2026-12-27T10:00:02Z INFO tunnel active https://bright-meadow-42.trycloudflare.com/ws?room=1 connected",
            "2026-12-27T10:00:03Z WARN proxy upstream http://operator:topsecret99@127.0.0.1:7890/v1/models timeout=30s",
            "2026-12-27T10:00:04Z INFO auth header Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def, user=local",
            "2026-12-27T10:00:05Z DEBUG config aics_token=\"secret-token-value\" api_key=sk-live-12345&mode=fast",
            "2026-12-27T10:00:06Z INFO sha256 verified 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef ok",
            "2026-12-27T10:00:07Z INFO anima drawing finished 832x1216 steps=8 seed=1698394529 vram_free=4608MiB",
            "2026-12-27T10:00:08Z INFO voice worker resident kind=irodori rtf=0.137 first_chunk=46.1ms",
        ];
        let secrets = ["explicit-secret-1", "another-secret-2"];
        // Verify exact redaction parity with Blood test expectations
        assert_eq!(
            redact("Authorization: Bearer eyJhbGciOi.payload.sig, next=1", [] as [&str; 0]),
            "[redacted] eyJhbGciOi.payload.sig, next=1"
        );
        assert_eq!(
            redact("header Bearer eyJhbGciOi.payload.sig, next=1", [] as [&str; 0]),
            "header [redacted], next=1"
        );
        assert_eq!(
            redact("req aics_token=\"my secret val\" api-key=abc123&ok=1", [] as [&str; 0]),
            "req [redacted] [redacted]&ok=1"
        );
        assert_eq!(
            redact("digest 0123456789abcdef0123456789abcdef done", [] as [&str; 0]),
            "digest [redacted] done"
        );
        assert_eq!(
            redact("short hex 0123456789abcdef0123456789abcde ok", [] as [&str; 0]),
            "short hex 0123456789abcdef0123456789abcde ok"
        );

        samples.clear();
        for _ in 0..21 {
            let t0 = Instant::now();
            let mut acc = 0usize;
            for _ in 0..2_000 {
                for line in &lines {
                    let out = redact(black_box(line), secrets);
                    acc = acc.wrapping_add(out.len());
                }
            }
            black_box(acc);
            samples.push(t0.elapsed().as_nanos() as f64 / 2_000.0);
        }
        samples.sort_by(|a, b| a.total_cmp(b));
        println!("rust_redact_log_batch     : median={:.1} ns/iter", samples[10]);

        let raw = r#"{"id":"550e8400-e29b-41d4-a716-446655440000","kind":"anima-setup","label":"anima-setup","status":"running","stageIndex":1,"stages":["check","download","verify"],"message":"downloading","startedAt":1735260000000,"finishedAt":0,"error":"","customField":"preserve-me"}"#;
        samples.clear();
        for _ in 0..21 {
            let t0 = Instant::now();
            let mut acc = 0usize;
            for _ in 0..5_000 {
                let mut op: serde_json::Value = serde_json::from_str(black_box(raw)).unwrap();
                op["status"] = serde_json::json!("failed");
                op["finishedAt"] = serde_json::json!(1735260099000u64);
                op["interrupted"] = serde_json::json!(true);
                op["error"] = serde_json::json!("运行时已中断，已完成文件保留；请确认原安装器已退出，再重新检查清单后重试。");
                op["message"] = op["error"].clone();
                let out = serde_json::to_string(&op).unwrap();
                acc = acc.wrapping_add(out.len());
            }
            black_box(acc);
            samples.push(t0.elapsed().as_nanos() as f64 / 5_000.0);
        }
        samples.sort_by(|a, b| a.total_cmp(b));
        println!("rust_op_interrupt_json    : median={:.1} ns/iter", samples[10]);
    }
}
