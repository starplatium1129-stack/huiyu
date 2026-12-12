//! Exclusive model placement with a two-tier LRU. The backend is an injectable
//! policy port, not a driver. Run acquisitions on the backend's owning worker
//! when physical transitions may block; never re-enter this controller from
//! a backend callback.
use std::{
    collections::{BTreeMap, btree_map::Entry as MapEntry},
    sync::{Arc, Mutex},
};
use tokio_util::sync::CancellationToken;

const GIB: u64 = 1024 * 1024 * 1024;

#[derive(Debug, Clone, Copy, Eq, PartialEq, Default)]
pub struct ResidentBytes {
    pub vram: u64,
    pub host: u64,
}
impl ResidentBytes {
    fn empty(self) -> bool {
        self.vram == 0 && self.host == 0
    }
    fn within(self, reservation: ModelFootprint) -> bool {
        self.vram <= reservation.vram
            && self.host <= reservation.host
            && !(self.vram > 0 && self.host > 0)
    }
}

/// Upper bounds supplied before admission, including load/demotion overhead.
/// A backend may report a smaller steady-state allocation after an operation.
#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub struct ModelFootprint {
    pub vram: u64,
    pub host: u64,
}

/// The state initially belongs entirely to the controller. Successful transitions
/// publish a single placement, and on failure must leave the old placement
/// intact. Physical implementations must honor their reserved peak footprint.
pub trait ModelResidencyBackend: Send {
    type Error;
    fn load_to_vram(&mut self, model: &str) -> Result<(), Self::Error>;
    fn demote_to_host_ram(&mut self, model: &str) -> Result<(), Self::Error>;
    fn evict(&mut self, model: &str) -> Result<(), Self::Error>;
    fn resident_bytes(&self, model: &str) -> ResidentBytes;
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub struct ResidencyBudget {
    vram: u64,
    host: u64,
}
impl ResidencyBudget {
    /// Below 24 GiB, host residency is always off. On 24–32 GiB it remains
    /// off by default. On 32 GiB or more it uses the explicit host allocation.
    pub fn for_system(vram: u64, host_allowance: u64, system_ram: u64) -> Self {
        Self {
            vram,
            host: if system_ram >= 32 * GIB {
                host_allowance.min(system_ram.saturating_sub(8 * GIB))
            } else {
                0
            },
        }
    }
    pub fn vram_limit(self) -> u64 {
        self.vram
    }
    pub fn host_limit(self) -> u64 {
        self.host
    }
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum ResidencyError<E> {
    #[error("model request was cancelled")]
    Cancelled,
    #[error("model requires more VRAM than the configured budget")]
    Oversize,
    #[error("no unpinned model can release sufficient residency")]
    NoRoom,
    #[error("backend did not respect its residency transition contract")]
    Contract,
    #[error("model residency transition failed")]
    Backend(E),
    #[error("model rollback failed; the ledger retains observed occupancy")]
    Rollback(E),
}

#[derive(Clone, Debug)]
struct Resident {
    size: ResidentBytes,
    footprint: ModelFootprint,
    touched: u64,
    pins: usize,
}
struct Inner<B> {
    backend: B,
    entries: BTreeMap<String, Resident>,
    clock: u64,
    budget: ResidencyBudget,
}

pub struct ModelResidency<B>(Arc<Mutex<Inner<B>>>);
impl<B> Clone for ModelResidency<B> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

/// Keep a live model pinned while a task owns it. Dropping the lease is both
/// the normal release and the cancelled-task cleanup path.
pub struct ModelLease<B> {
    registry: ModelResidency<B>,
    id: String,
}
impl<B> ModelLease<B> {
    pub fn model_id(&self) -> &str {
        &self.id
    }
}
impl<B> Drop for ModelLease<B> {
    fn drop(&mut self) {
        let mut inner = self
            .registry
            .0
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if let Some(entry) = inner.entries.get_mut(&self.id) {
            entry.pins = entry.pins.saturating_sub(1);
        }
    }
}

impl<B: ModelResidencyBackend> ModelResidency<B> {
    pub fn new(backend: B, budget: ResidencyBudget) -> Self {
        Self(Arc::new(Mutex::new(Inner {
            backend,
            entries: BTreeMap::new(),
            clock: 0,
            budget,
        })))
    }

    pub fn usage(&self) -> ResidentBytes {
        self.0
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .usage()
    }
    pub fn resident_bytes(&self, model: &str) -> ResidentBytes {
        self.0
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .entries
            .get(model)
            .map(|entry| entry.size)
            .unwrap_or_default()
    }

    pub fn acquire(
        &self,
        model: &str,
        footprint: ModelFootprint,
        cancel: &CancellationToken,
    ) -> Result<ModelLease<B>, ResidencyError<B::Error>> {
        let mut locked = self.0.lock().unwrap_or_else(|poison| poison.into_inner());
        locked.acquire(model, footprint, cancel)?;
        Ok(ModelLease {
            registry: self.clone(),
            id: model.to_owned(),
        })
    }
}
impl<B: ModelResidencyBackend> Inner<B> {
    fn usage(&self) -> ResidentBytes {
        self.entries
            .values()
            .fold(ResidentBytes::default(), |acc, item| ResidentBytes {
                vram: acc.vram.saturating_add(item.size.vram),
                host: acc.host.saturating_add(item.size.host),
            })
    }
    fn check(cancel: &CancellationToken) -> Result<(), ResidencyError<B::Error>> {
        if cancel.is_cancelled() {
            Err(ResidencyError::Cancelled)
        } else {
            Ok(())
        }
    }
    fn refresh(&mut self, model: &str, footprint: ModelFootprint) -> ResidentBytes {
        let size = self.backend.resident_bytes(model);
        if size.empty() {
            self.entries.remove(model);
        } else {
            match self.entries.entry(model.to_owned()) {
                MapEntry::Occupied(mut entry) => {
                    entry.get_mut().size = size;
                    entry.get_mut().footprint = footprint;
                }
                MapEntry::Vacant(entry) => {
                    entry.insert(Resident {
                        size,
                        footprint,
                        touched: self.clock,
                        pins: 0,
                    });
                }
            }
        }
        size
    }
    fn evict(
        &mut self,
        model: &str,
        footprint: ModelFootprint,
    ) -> Result<(), ResidencyError<B::Error>> {
        let outcome = self.backend.evict(model);
        let size = self.refresh(model, footprint);
        outcome.map_err(ResidencyError::Backend)?;
        if !size.empty() {
            return Err(ResidencyError::Contract);
        }
        Ok(())
    }

    fn remove_from_vram(
        &mut self,
        model: &str,
        item: &Resident,
        protected: &str,
        cancel: &CancellationToken,
    ) -> Result<(), ResidencyError<B::Error>> {
        let needed = item.footprint.host;
        // Keep the hottest host model, even when calling demotion on an older
        // VRAM model. Older host allocations can be recycled under pressure.
        if needed > 0 && needed <= self.budget.host {
            while self.usage().host > self.budget.host - needed {
                Self::check(cancel)?;
                let victim = self
                    .entries
                    .iter()
                    .filter(|(id, row)| {
                        *id != model
                            && *id != protected
                            && row.pins == 0
                            && row.size.host > 0
                            && row.size.vram == 0
                            && row.touched < item.touched
                    })
                    .min_by_key(|(_, row)| row.touched)
                    .map(|(id, row)| (id.clone(), row.footprint));
                let Some((victim, footprint)) = victim else {
                    break;
                };
                self.evict(&victim, footprint)?;
            }
            if self.usage().host <= self.budget.host - needed {
                Self::check(cancel)?;
                let outcome = self.backend.demote_to_host_ram(model);
                let size = self.refresh(model, item.footprint);
                outcome.map_err(ResidencyError::Backend)?;
                if size.vram == 0 && size.host > 0 && size.within(item.footprint) {
                    return Ok(());
                }
                // A failed implementation cannot leave undocumented occupancy.
                self.evict(model, item.footprint)?;
                return Err(ResidencyError::Contract);
            }
        }
        Self::check(cancel)?;
        self.evict(model, item.footprint)
    }

    fn rollback_load(
        &mut self,
        model: &str,
        footprint: ModelFootprint,
        previous: Option<&Resident>,
    ) -> Result<(), ResidencyError<B::Error>> {
        let to_host = previous.is_some_and(|before| before.size.host > 0 && before.size.vram == 0);
        let result = if to_host {
            self.backend.demote_to_host_ram(model)
        } else {
            self.backend.evict(model)
        };
        let restored_footprint = previous.map_or(footprint, |before| before.footprint);
        let observed = self.refresh(model, restored_footprint);
        result.map_err(ResidencyError::Rollback)?;
        if let Some(before) = previous
            && let Some(restored) = self.entries.get_mut(model)
        {
            restored.touched = before.touched;
        }
        if to_host
            && (observed.vram != 0 || observed.host == 0 || !observed.within(restored_footprint))
            || !to_host && !observed.empty()
        {
            return Err(ResidencyError::Contract);
        }
        Ok(())
    }

    fn pin(&mut self, model: &str) {
        self.clock = self.clock.saturating_add(1);
        let entry = self
            .entries
            .get_mut(model)
            .expect("an admitted model has a residency entry");
        entry.pins += 1;
        entry.touched = self.clock;
    }
    fn acquire(
        &mut self,
        model: &str,
        footprint: ModelFootprint,
        cancel: &CancellationToken,
    ) -> Result<(), ResidencyError<B::Error>> {
        Self::check(cancel)?;
        if footprint.vram == 0 || footprint.vram > self.budget.vram {
            return Err(ResidencyError::Oversize);
        }
        let before = self.entries.get(model).cloned();
        if let Some(item) = &before
            && item.size.vram > 0
        {
            if !item.size.within(footprint)
                || self.usage().vram > self.budget.vram
                || self.usage().host > self.budget.host
            {
                return Err(ResidencyError::Contract);
            }
            self.pin(model);
            return Ok(());
        }

        while self.usage().vram > self.budget.vram - footprint.vram {
            Self::check(cancel)?;
            let candidate = self
                .entries
                .iter()
                .filter(|(id, row)| *id != model && row.pins == 0 && row.size.vram > 0)
                .min_by_key(|(_, row)| row.touched)
                .map(|(id, row)| (id.clone(), row.clone()));
            let Some((id, candidate)) = candidate else {
                return Err(ResidencyError::NoRoom);
            };
            // Completed evictions remain honestly accounted even if the new
            // request later cancels. Only its own placement is rolled back.
            self.remove_from_vram(&id, &candidate, model, cancel)?;
        }
        Self::check(cancel)?;
        let result = self.backend.load_to_vram(model);
        let observed = self.refresh(model, footprint);
        if let Err(error) = result {
            if observed != before.as_ref().map(|entry| entry.size).unwrap_or_default() {
                self.rollback_load(model, footprint, before.as_ref())?;
            } else if let Some(before) = before {
                self.entries.insert(model.to_owned(), before);
            }
            return Err(ResidencyError::Backend(error));
        }
        if cancel.is_cancelled() {
            self.rollback_load(model, footprint, before.as_ref())?;
            return Err(ResidencyError::Cancelled);
        }
        if observed.vram == 0
            || !observed.within(footprint)
            || self.usage().vram > self.budget.vram
            || self.usage().host > self.budget.host
        {
            self.rollback_load(model, footprint, before.as_ref())?;
            return Err(ResidencyError::Contract);
        }
        self.pin(model);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        Barrier,
        atomic::{AtomicUsize, Ordering},
    };

    #[derive(Default)]
    struct Mock {
        entries: BTreeMap<String, ResidentBytes>,
        transitions: Arc<Mutex<Vec<String>>>,
        cancel_after_load: Option<(String, CancellationToken)>,
        active: Arc<AtomicUsize>,
    }
    impl ModelResidencyBackend for Mock {
        type Error = &'static str;
        fn load_to_vram(&mut self, model: &str) -> Result<(), Self::Error> {
            assert_eq!(
                self.active.fetch_add(1, Ordering::SeqCst),
                0,
                "loads must be exclusive"
            );
            self.transitions
                .lock()
                .unwrap()
                .push(format!("load:{model}"));
            self.entries
                .insert(model.into(), ResidentBytes { vram: 6, host: 0 });
            if let Some((_, stop)) = self
                .cancel_after_load
                .as_ref()
                .filter(|(target, _)| target == model)
            {
                stop.cancel();
                self.cancel_after_load = None;
            }
            self.active.fetch_sub(1, Ordering::SeqCst);
            Ok(())
        }
        fn demote_to_host_ram(&mut self, model: &str) -> Result<(), Self::Error> {
            self.transitions
                .lock()
                .unwrap()
                .push(format!("host:{model}"));
            self.entries
                .insert(model.into(), ResidentBytes { vram: 0, host: 5 });
            Ok(())
        }
        fn evict(&mut self, model: &str) -> Result<(), Self::Error> {
            self.transitions
                .lock()
                .unwrap()
                .push(format!("evict:{model}"));
            self.entries.remove(model);
            Ok(())
        }
        fn resident_bytes(&self, model: &str) -> ResidentBytes {
            self.entries.get(model).copied().unwrap_or_default()
        }
    }
    const MODEL: ModelFootprint = ModelFootprint { vram: 6, host: 5 };
    fn mock(vram: u64, host: u64, ram: u64) -> (ModelResidency<Mock>, Arc<Mutex<Vec<String>>>) {
        let mock = Mock::default();
        let events = mock.transitions.clone();
        (
            ModelResidency::new(mock, ResidencyBudget::for_system(vram, host, ram * GIB)),
            events,
        )
    }

    #[test]
    fn concurrent_pressure_uses_lru_and_never_evicts_pinned_models() {
        let (m, log) = mock(12, 64, 16);
        let cancel = CancellationToken::new();
        drop(m.acquire("old", MODEL, &cancel).unwrap());
        let pinned = m.acquire("pinned", MODEL, &cancel).unwrap();
        assert_eq!(pinned.model_id(), "pinned");
        let wave = Arc::new(Barrier::new(3));
        std::thread::scope(|scope| {
            for model in ["next-a", "next-b"] {
                let copy = m.clone();
                let wave = wave.clone();
                scope.spawn(move || {
                    wave.wait();
                    match copy.acquire(model, MODEL, &CancellationToken::new()) {
                        Ok(lease) => drop(lease),
                        Err(ResidencyError::NoRoom) => (),
                        Err(error) => panic!("unexpected admission error: {error}"),
                    }
                });
            }
            wave.wait();
        });
        assert_eq!(m.resident_bytes("pinned").vram, 6);
        assert_eq!(m.resident_bytes("old").vram, 0);
        assert_eq!(
            &log.lock().unwrap()[..3],
            ["load:old", "load:pinned", "evict:old"]
        );
        assert!(m.usage().vram <= 12);
    }

    #[test]
    fn full_host_tier_keeps_the_hotter_model_and_respects_ram_floor() {
        assert_eq!(ResidencyBudget::for_system(6, 5, 23 * GIB).host_limit(), 0);
        assert_eq!(ResidencyBudget::for_system(6, 5, 24 * GIB).host_limit(), 0);
        assert_eq!(ResidencyBudget::for_system(6, 5, 32 * GIB).host_limit(), 5);
        let (m, events) = mock(6, 5, 32);
        let cancel = CancellationToken::new();
        for id in ["old", "newer", "current"] {
            drop(m.acquire(id, MODEL, &cancel).unwrap());
        }
        assert_eq!(m.resident_bytes("old"), ResidentBytes::default());
        assert_eq!(m.resident_bytes("newer").host, 5);
        assert_eq!(m.usage(), ResidentBytes { vram: 6, host: 5 });
        assert_eq!(
            &*events.lock().unwrap(),
            &[
                "load:old",
                "host:old",
                "load:newer",
                "evict:old",
                "host:newer",
                "load:current"
            ]
        );
    }

    #[test]
    fn cancelled_promotion_protects_its_original_host_reservation() {
        let (m, _) = mock(6, 5, 32);
        let initial = CancellationToken::new();
        drop(m.acquire("old", MODEL, &initial).unwrap());
        drop(m.acquire("current", MODEL, &initial).unwrap());
        assert_eq!(m.resident_bytes("old").host, 5);
        let cancel = CancellationToken::new();
        m.0.lock().unwrap().backend.cancel_after_load = Some(("old".into(), cancel.clone()));
        assert!(matches!(
            m.acquire("old", MODEL, &cancel),
            Err(ResidencyError::Cancelled)
        ));
        assert_eq!(m.resident_bytes("old"), ResidentBytes { vram: 0, host: 5 });
        assert_eq!(m.usage(), ResidentBytes { vram: 0, host: 5 });
        assert!(m.acquire("later", MODEL, &CancellationToken::new()).is_ok());
    }

    #[test]
    fn cancellation_rolls_back_a_new_load_and_leaves_no_pin_or_capacity_leak() {
        let cancelled = CancellationToken::new();
        let mock = Mock {
            cancel_after_load: Some(("cancel-target".into(), cancelled.clone())),
            ..Mock::default()
        };
        let m = ModelResidency::new(mock, ResidencyBudget::for_system(6, 5, 32 * GIB));
        assert!(matches!(
            m.acquire("cancel-target", MODEL, &cancelled),
            Err(ResidencyError::Cancelled)
        ));
        assert_eq!(m.usage(), ResidentBytes::default());
        let next = m
            .acquire("foreground", MODEL, &CancellationToken::new())
            .unwrap();
        assert_eq!(m.usage(), ResidentBytes { vram: 6, host: 0 });
        assert!(matches!(
            m.acquire("other", MODEL, &CancellationToken::new()),
            Err(ResidencyError::NoRoom)
        ));
        drop(next);
        assert!(m.acquire("other", MODEL, &CancellationToken::new()).is_ok());
    }
}
