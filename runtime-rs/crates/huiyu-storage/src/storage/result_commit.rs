use super::verified_media::{Identity, verify};
use super::*;
use tasks::outputs::commit::{self, Output};
use tokio::sync::OwnedSemaphorePermit;
mod file;
mod queue;
pub(super) use super::verified_media::Verified;
pub(super) use queue::{Admission, Queue};

pub(super) fn is_write(command: &Value) -> bool {
    matches!(
        command["kind"].as_str(),
        Some(
            "task.result.prepare"
                | "task.result.chunk"
                | "task.result.commit"
                | "task.input.prepare"
                | "task.input.chunk"
                | "task.input.commit"
                | "uploadChunk"
                | "uploadMediaChunk"
                | "commitSave"
                | "commitMedia"
                | "appendArtwork"
                | "restoreArtwork"
                | "restoreArtworks"
                | "migration.media"
                | "migration.recordChunk"
                | "migration.verify"
        )
    )
}

pub(super) fn is_commit(command: &Value) -> bool {
    matches!(
        command["kind"].as_str(),
        Some(
            "task.result.commit"
                | "task.input.commit"
                | "commitSave"
                | "commitMedia"
                | "appendArtwork"
        )
    )
}

enum Publication {
    Task(Output),
    Artwork(saves::commit::Publication),
}
enum Prepared {
    Complete(Value),
    Verify(Publication),
}
impl Publication {
    fn key(&self) -> &str {
        match self {
            Self::Task(output) => &output.key,
            Self::Artwork(output) => &output.key,
        }
    }
    fn media(&self) -> &Value {
        match self {
            Self::Task(output) => &output.media,
            Self::Artwork(output) => &output.media,
        }
    }
    fn check(&self, c: &mut Context) -> Result<()> {
        match self {
            Self::Task(output) => output.check(c).map(|_| ()),
            Self::Artwork(output) => output.check(c),
        }
    }
    fn commit(
        &self,
        c: &mut Context,
        check_file: impl Fn(&Context) -> Result<()>,
    ) -> Result<Value> {
        match self {
            Self::Task(output) => output.commit(c, check_file),
            Self::Artwork(output) => output.commit(c, check_file),
        }
    }
}

struct Pending {
    id: String,
    output: Publication,
    identity: Identity,
    reply: oneshot::Sender<Result<Value>>,
    // No SQL receipt can overtake an earlier admitted publication, even if the
    // later final-object proof (or cache hit) is ready first.
    ready: Option<Result<Verified>>,
    _permit: OwnedSemaphorePermit,
}
impl Pending {
    fn key(&self) -> &str {
        self.output.key()
    }
    fn hash(&self) -> &str {
        self.output.media()["sha256"].as_str().unwrap()
    }
}

pub(super) fn start(
    c: &mut Context,
    command: Value,
    principal: String,
    reply: oneshot::Sender<Result<Value>>,
    permit: Option<OwnedSemaphorePermit>,
    sender: &mpsc::WeakSender<Work>,
    source: Option<TaskMediaSource>,
) {
    let Some(permit) = permit else {
        let _ = reply.send(Err(unavailable()));
        return;
    };
    if source.is_some()
        && !matches!(
            command["kind"].as_str(),
            Some("task.result.commit" | "task.input.commit")
        )
    {
        let _ = reply.send(Err(invalid("Invalid internal task media command")));
        return;
    }
    queue::enqueue(c, command, principal, reply, permit, sender, source);
}

fn prepare(c: &mut Context, principal: &str, command: &Arc<Value>) -> Result<Prepared> {
    if matches!(
        command["kind"].as_str(),
        Some("task.result.commit" | "task.input.commit")
    ) {
        commit::prepare(c, principal, command).map(|prepared| match prepared {
            commit::Prepared::Complete(value) => Prepared::Complete(value),
            commit::Prepared::Verify(output) => Prepared::Verify(Publication::Task(output)),
        })
    } else {
        saves::commit::prepare(c, principal, command).map(|prepared| match prepared {
            saves::commit::Prepared::Complete(value) => Prepared::Complete(value),
            saves::commit::Prepared::Verify(output) => {
                Prepared::Verify(Publication::Artwork(output))
            }
        })
    }
}

fn verify_or_copy(
    c: &mut Context,
    pending: &Pending,
    sender: &mpsc::WeakSender<Work>,
    source: Option<TaskMediaSource>,
) -> Result<Option<Verified>> {
    let path = file::source(pending)?;
    // Only the last committed object may lend a proof, never an in-flight
    // copy or a receipt belonging to another operation.
    if c.media_verified
        .as_ref()
        .is_some_and(|v| v.matches(&path, pending.output.media()))
        && let Some(verified) = c.media_verified.take()
        && verified.check(&c.root).is_ok()
    {
        return Ok(Some(verified));
    }
    spawn(pending, path, sender, source)?;
    Ok(None)
}

fn spawn(
    pending: &Pending,
    path: PathBuf,
    sender: &mpsc::WeakSender<Work>,
    source: Option<TaskMediaSource>,
) -> Result<()> {
    let sender = sender.upgrade().ok_or_else(unavailable)?;
    let id = pending.id.clone();
    let identity = pending.identity.clone();
    let media = pending.output.media().clone();

    std::thread::Builder::new()
        .name("workspace-result-verify".into())
        .spawn(move || {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                if let Some(source) = source {
                    file::copy(&identity, &path, &media, source)?;
                } else {
                    // A lost/failed chunk sync can still leave the full byte
                    // length visible, including an old publication whose SQL
                    // commit did not finish. Sync before authorizing a receipt.
                    media::sync_checked(&identity.root, &path, || identity.cancelled())?;
                }
                verify(&identity, &path, &media)
            }))
            .unwrap_or_else(|_| Err(unavailable()));
            // The sender keeps the actor/owner alive until the blocking read has
            // exited and its completion can be consumed, including during Close.
            let _ = sender.blocking_send(Work::ResultVerified(id, result));
        })?;
    Ok(())
}

pub(super) fn finish(
    c: &mut Context,
    id: String,
    verified: Result<Verified>,
    sender: &mpsc::WeakSender<Work>,
) {
    let Some(at) = c.result_commits.active.iter().position(|job| job.id == id) else {
        return;
    };
    // Only this actor mutates the queue, publishes links or commits SQLite.
    // Reinsert at the original FIFO position before the next actor message.
    let mut pending = c.result_commits.active.remove(at).unwrap();
    c.cancel = pending.identity.cancel.clone();
    pending.ready = publish_staged(c, &pending, verified, sender).transpose();
    c.result_commits.active.insert(at, pending);
    queue::pump(c, sender);
}

fn publish_staged(
    c: &mut Context,
    pending: &Pending,
    verified: Result<Verified>,
    sender: &mpsc::WeakSender<Work>,
) -> Result<Option<Verified>> {
    let verified = verified?;
    let destination = media::object_path(&c.root, pending.hash())?;
    if verified.path == destination {
        // Check the final proof and operation at the FIFO head, immediately
        // before commit, rather than during the possible wait behind another job.
        return Ok(Some(verified));
    }
    pending.identity.check(c)?;
    pending.output.check(c)?;
    verified.check(&c.root)?;
    std::fs::create_dir_all(destination.parent().unwrap())?;
    pending.identity.check(c)?;
    verified.check(&c.root)?;
    let created = match std::fs::hard_link(&verified.path, &destination) {
        Ok(()) => true,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => false,
        Err(error) => return Err(error.into()),
    };
    schema::sync_dir(destination.parent().unwrap())?;
    if created {
        // Persist the new entry before removing its staging link. The durable
        // preparation/lease survives a crash between this point and SQL commit.
        media::cleanup(c, pending.key(), pending.output.media());
    }
    // A hard link changes link count and ChangeTime; rehash the final file
    // off-actor even after an AlreadyExists race, exactly as on the serial path.
    spawn(pending, destination, sender, None)?;
    Ok(None)
}

fn give_receipt(c: &mut Context, mut pending: Pending) {
    c.cancel = pending.identity.cancel.clone();
    let result = (|| {
        pending.identity.check(c)?;
        pending.output.check(c)?;
        let verified = pending.ready.take().unwrap()?;
        verified.check(&c.root)?;
        let value = pending.output.commit(c, |c| {
            pending.identity.check(c)?;
            verified.check(&c.root)
        })?;
        // Existing-object retries may remove a staging hard link at commit.
        // Keep the durable receipt, never cache a stale proof.
        if verified.check(&c.root).is_ok() {
            if let Some(reader) = &c.read_verification {
                verified.remember_for_reads(reader);
            }
            if value.get("artwork").is_some() {
                let mime = pending.output.media()["mime"].as_str().unwrap_or("");
                thumbnail::ladder::prewarm(
                    c.derivatives.clone(),
                    c.root.clone(),
                    verified.hash().to_owned(),
                    verified.stamp(),
                    mime,
                );
            }
            c.media_verified = Some(verified);
        }
        Ok(value)
    })();
    let _ = pending.reply.send(result);
}
