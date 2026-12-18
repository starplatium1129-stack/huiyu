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
