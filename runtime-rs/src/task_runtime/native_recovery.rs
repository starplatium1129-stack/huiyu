//! Recovery is observation, not re-execution. A local queue marker and the
//! original owner bind us to one task. Only a scoped completion receipt or a
//! confirmed process exit can release an outstanding submission.
use super::providers::ProviderRoute;
use super::*;
use crate::execution::Observation;

impl TaskRuntime {
    pub(super) fn local_image(&self, task: &TaskRecord) -> bool {
        task.provider == "native"
            && matches!(ProviderRoute::from(task.kind), ProviderRoute::Image(_))
            && self.images.is_local_native()
            && !self.images.is_remote()
    }

    // The old provider hash stays intact for submission, remote endpoints and
    // compatibility. Only observation may tolerate these local tuning changes.
    pub(super) fn native_proof(&self, task: &TaskRecord) -> Option<String> {
        if !self.local_image(task) || task.native_queue_epoch().is_none() {
            return None;
        }
        let mut identity = self.provider_identity(task.kind);
        let settings = identity.get_mut("native")?.as_object_mut()?;
        for key in ["adapterMemoryPolicy", "memoryPolicy", "acceleration"] {
            settings.remove(key);
        }
        Some(crate::storage::json_fingerprint(&json!([
            "native-image-v1", self.native_installation.as_ref()?, identity,
            task.workspace_id, task.principal_id, task.task_id, task.kind,
            task.provider_fingerprint, task.request_key, task.request_fingerprint,
            task.input, task.metadata.get("context"),
        ])))
    }

    fn legacy_policy_matches(&self, task: &TaskRecord) -> bool {
        // Existing ledgers stored no separate installation stamp. Recreate the
        // exact old hashes, never loosely compare paths or accept arbitrary drift.
        let mut identity = self.provider_identity(task.kind);
        if !identity["native"].is_object() {
            return false;
        }
        for adapter in ["resident", "offload"] {
            identity["native"]["adapterMemoryPolicy"] = adapter.into();
            for memory in ["auto", "resident", "offload"] {
                identity["native"]["memoryPolicy"] = memory.into();
                if self.fingerprint.hash(&identity) == task.provider_fingerprint {
                    return true;
                }
            }
        }
        false
    }

    pub(super) fn can_observe(&self, task: &TaskRecord) -> bool {
        let exact = task.provider_fingerprint == self.binding_for(task.kind);
        if !self.local_image(task) {
            return exact;
        }
        if task.native_queue_epoch().is_none() {
            // No relaxation for pre-queue records or remote jobs.
            return exact && !task.metadata.contains_key("nativeTaskProof")
                && task.checkpoint.as_ref().is_none_or(|v| v.get("remoteFamily").is_none());
        };
        if task.checkpoint.is_some() && gateway(task).is_none() {
            return false;
        }
        if !exact && (task.submission_intent_at.is_none() || gateway(task).is_none()) {
            return false;
        }
        if let Some(proof) = task.metadata.get("nativeTaskProof") {
            return self.native_proof(task).is_some_and(|current| proof == &current);
        }
        exact || self.legacy_policy_matches(task)
    }

    pub(super) async fn check_queued_image(
        &self,
        storage: &Storage,
        task: &TaskRecord,
    ) -> Result<Observation> {
        let input = Value::Object(task.input.as_ref().clone());
        let valid = task.unsubmitted_native()
            && self.valid_recipe(task, &input)
            && media::has_inputs(storage, task, &crate::images::input_names(&input))
                .await
                .unwrap_or(false);
        let mut observation = unknown(task, "TASK_RESUME_UNSAFE");
        if valid {
            observation.unknown = false;
            observation.error_code = Some("TASK_AWAITING_RESUME".into());
            observation.metadata = json!({"nativeManualResume":true});
        }
        Ok(observation)
    }

    fn valid_recipe(&self, task: &TaskRecord, input: &Value) -> bool {
        let ProviderRoute::Image(family) = ProviderRoute::from(task.kind) else {
            return false;
        };
        if input["inferenceEngine"] != "native" || input["family"] != family {
            return false;
        }
        if task.checkpoint.is_some() && gateway(task).is_none() {
            return false;
        }
        if let Some(proof) = task.metadata.get("nativeTaskProof") {
            if self.native_proof(task).is_none_or(|current| proof != &current) {
                return false;
            }
        } else if gateway(task).is_none() {
            // Before nativeTaskProof, only the second, frozen copy in the
            // gateway checkpoint can corroborate an old prepared recipe.
            return false;
        }
        if task.kind.is_manga() {
            return input["initImage"].is_string()
                && ((input["operation"] == "lineart") == (task.kind == TaskKind::Lineart));
        }
        input["modelId"].as_str().is_some_and(|s| !s.is_empty())
            && input["seed"].is_number() && input["width"].is_number() && input["height"].is_number()
    }

    pub(super) async fn native_interrupted(
        &self,
        storage: &Storage,
        task: &TaskRecord,
        mut interrupted: Observation,
    ) -> Result<Observation> {
        let mut pending = unknown(task, "NATIVE_EXIT_UNCONFIRMED");
        let (Some(job), Some(owner)) = (gateway(task), self.native_proof(task)) else {
            return Ok(pending);
        };
        // A commit can be durable even when the gateway crashed between
        // removing its temporary result and publishing the terminal status.
        let expected = task.manga_result_count().unwrap_or(1) as usize;
        let complete =
            task.result_state == ResultState::Available && task.result_refs.len() == expected;
        let interrupted_copy = task.result_refs.len() < expected
            && task.native_queue_epoch() != Some(storage.runtime_epoch())
            && finished_cpu_manga(task, job, &owner);
        if complete || interrupted_copy {
            for (index, item) in task.result_refs.iter().enumerate() {
                let saved = storage.task_result_reference(&task.task_id, index as u64, &task.principal_id).await?;
                if saved.workspace_id != task.workspace_id || saved.principal_id != task.principal_id
                    || saved.reference.as_ref() != Some(item)
                    || item.alias != format!("task-{}-{index}", task.task_id)
                {
                    return Ok(pending);
                }
                let media = storage.media(&item.alias).await?;
                if media.sha256 != item.sha256 || media.total_bytes != item.bytes || media.mime != item.mime {
                    return Ok(pending);
                }
            }
            if task.kind.is_manga() {
                return manga::recover(storage, &task.principal_id, task).await;
            }
            interrupted.status = "succeeded".into();
            interrupted.error_code = None;
            return Ok(interrupted);
        }
        if task.native_queue_epoch() == Some(storage.runtime_epoch()) {
            return Ok(pending);
        }
        let current = boot_marker();
        let matches = |value: &&Value| value["job"] == job && value["owner"] == owner
            && value["epoch"].as_str() == task.native_queue_epoch();
        let worker = task.metadata.get("nativeWorker").filter(matches);
        let prior = task.metadata.get("nativeRestartProbe").filter(matches);
        // The standalone upscaler can own a second process group.
        let single_group = !task.input.get("mossUpscaleScale").is_some_and(Value::is_number)
            && !["hiresOnly", "hiresFix"].iter().any(|key| {
            task.input.get(*key) == Some(&Value::Bool(true))
        });
        let exited = (single_group && worker.is_some_and(worker_exited))
            || worker.into_iter().chain(prior).any(|v| rebooted(&v["boot"], &current));
        if !exited {
            // Older gateways did not record their PID. Capture the current
            // boot once; neither elapsed wall time nor JOB_NOT_FOUND is proof.
            if !current.is_null() && prior.is_none() {
                pending.metadata = json!({"nativeRestartProbe":{
                    "owner":owner,"job":job,"epoch":task.native_queue_epoch(),"boot":current
                }});
            }
            return Ok(pending);
        }
        if task.kind.is_manga() {
            return manga::recover(storage, &task.principal_id, task).await;
        }
        Ok(interrupted)
    }
}

// The in-process CPU renderer has no worker PID. Its collect hook records
// completion before the first media write. A restored workspace can retain
// that receipt and only part of the page/line pair, without the temporary files.
fn finished_cpu_manga(task: &TaskRecord, job: &str, owner: &str) -> bool {
    if task.kind != TaskKind::Manga
        || !matches!(task.status, TaskStatus::Running | TaskStatus::Cancelling)
        || task.submission_intent_at.is_none()
        || task.submission_observed_at.is_none()
        || task.upstream_id.as_deref() != Some(job)
        || task.metadata.get("nativeTaskProof").and_then(Value::as_str) != Some(owner)
        || task.metadata.contains_key("nativeWorker")
        || !(task.result_state == ResultState::Collecting
            || task.result_state == ResultState::Available && !task.result_refs.is_empty())
    {
        return false;
    }
    let Some(receipt) = task
        .checkpoint
        .as_deref()
        .and_then(|cp| cp.get("mangaResultMetadata"))
    else {
        return false;
    };
    let runtime = &receipt["nativeRuntime"];
    receipt["id"] == job
        && receipt["family"] == "manga-screen"
        && receipt["autoLines"] == false
        && receipt["rewrite"].is_null()
        && task
            .input
            .iter()
            .all(|(key, value)| receipt.get(key) == Some(value))
        && runtime["processor"] == "manga-screen"
        && runtime["runner"] == "rust"
        && runtime["device"] == "cpu"
        && runtime["rewrite"].is_null()
        && runtime["generationVerified"] == true
        && runtime["sourceRevision"].is_string()
        && runtime["sourceRevision"] == receipt["processorRevision"]
}

pub(super) fn gateway(task: &TaskRecord) -> Option<&str> {
    let checkpoint = task.checkpoint.as_deref()?;
    let id = checkpoint["gatewayJobId"].as_str()?;
    (id.len() == 32 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && (checkpoint["provider"] == "native"
            || task.kind.is_manga() && checkpoint["mangaResultMetadata"].is_object()
                && checkpoint.get("provider").is_none())
        && checkpoint.get("remoteFamily").is_none()
        && checkpoint["effectiveInput"].as_object() == Some(task.input.as_ref())
        && task.upstream_id.as_deref().is_none_or(|upstream| upstream == id)
        && task.metadata.get("gatewayJobId").is_none_or(|upstream| upstream == id))
        .then_some(id)
}

fn unknown(task: &TaskRecord, code: &str) -> Observation {
    Observation {
        status: crate::generation::RecoveryTask::from(task).status.into(),
        settled: false,
        unknown: true,
        error_code: Some(code.into()),
        metadata: json!({}),
        outputs: vec![],
    }
}

// A Windows job object's kill-on-close policy is not a queryable receipt
// after the old gateway exits. Do not substitute one PID for the whole tree.
#[cfg(not(unix))]
fn worker_exited(_: &Value) -> bool {
    false
}

#[cfg(unix)]
fn worker_exited(worker: &Value) -> bool {
    let (Some(pid), Some(gateway)) = (worker["pid"].as_u64(), worker["gatewayPid"].as_u64()) else {
        return false;
    };
    if pid <= 1 || crate::processes::liveness(pid) != "dead"
        || crate::processes::liveness(gateway) != "dead"
    {
        return false;
    }
    // OwnedProcess starts a dedicated group. A surviving descendant must
    // keep the fence even if the original process has already exited.
    pid <= i32::MAX as u64 && unsafe { libc::kill(-(pid as i32), 0) } == -1
        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

pub(super) fn boot_marker() -> Value {
    #[cfg(target_os = "linux")]
    if let Some(id) = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()
        .and_then(|text| uuid::Uuid::parse_str(text.trim()).ok())
    {
        return json!(id.to_string());
    }
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        unsafe extern "system" { fn GetTickCount64() -> u64; }
        return json!(unsafe { GetTickCount64() });
    }
    #[cfg(not(windows))]
    Value::Null
}

fn rebooted(previous: &Value, current: &Value) -> bool {
    match (previous.as_str(), current.as_str()) {
        (Some(before), Some(after)) => before != after && uuid::Uuid::parse_str(before).is_ok(),
        // Windows uptime is monotonic. Only a decrease proves a reboot.
        _ => previous.as_u64().zip(current.as_u64()).is_some_and(|(before, after)| after < before),
    }
}
