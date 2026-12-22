//! Up to two idle Codex processes. A fresh process has never seen a prompt. Once used,
//! only the same verified task and thread can acquire it, and only exclusively.
use super::{json, mpsc, Arc, AtomicBool, Duration, Ordering, Run, Server, Wire};
use std::sync::Mutex;
use std::time::Instant;

const MAX_IDLE: usize = 2;

const IDLE: Duration = Duration::from_secs(10 * 60);

struct Binding {
    task: String,
    thread: String,
    cwd: String,
    model: String,
    access: String,
    memory: bool,
    cancelled: Arc<AtomicBool>,
}

impl Binding {
    fn accepts(&self, task: &str, req: &Run) -> bool {
        !self.cancelled.load(Ordering::Acquire)
            && !req.computer
            && req.access != "full"
            && task == self.task
            && req.thread.as_ref() == Some(&self.thread)
            && req.cwd == self.cwd
            && req.model == self.model
            && req.access == self.access
            && req.memory == self.memory
    }
}

struct Idle {
    parked: Instant,
    binding: Option<Binding>,
    request: mpsc::Sender<mpsc::SyncSender<Wire>>,
}

#[derive(Default)]
struct Pool {
    idle: Vec<Idle>,
    generation: u64,
}

impl Pool {
    fn prune(&mut self) {
        self.idle.retain(|entry| {
            entry.parked.elapsed() < IDLE
                && !entry
                    .binding
                    .as_ref()
                    .is_some_and(|b| b.cancelled.load(Ordering::Acquire))
        });
    }

    fn insert(&mut self, entry: Idle, generation: u64) {
        // An inspect may have invalidated this launch while it was running.
        if self.generation != generation {
            return;
        }
        self.prune();
        self.idle
            .retain(|old| match (&old.binding, &entry.binding) {
                (Some(a), Some(b)) => a.task != b.task || a.cwd != b.cwd,
                (None, None) => false,
                _ => true,
            });
        if self.idle.len() == MAX_IDLE {
            self.idle.remove(0);
        }
        self.idle.push(entry);
    }

    fn select(&mut self, target: Option<(&str, &Run)>) -> Option<Idle> {
        self.prune();
        if let Some((task, req)) = target {
            // Do not keep an older view of this same task after a scope
            // change. An unrelated task must not consume this session.
            self.idle.retain(|entry| {
                entry
                    .binding
                    .as_ref()
                    .is_none_or(|b| b.task != task || b.cwd != req.cwd || b.accepts(task, req))
            });
            if let Some(index) = self
                .idle
                .iter()
                .position(|entry| entry.binding.as_ref().is_some_and(|b| b.accepts(task, req)))
            {
                return Some(self.idle.remove(index));
            }
        }
        let fresh = self.idle.iter().position(|entry| entry.binding.is_none())?;
        Some(self.idle.remove(fresh))
    }
}

#[derive(Default)]
pub struct Prepared(Mutex<Pool>);

impl Prepared {
    pub(super) fn generation(&self) -> u64 {
        self.0.lock().map_or(0, |pool| pool.generation)
    }

    fn offer(&self, wire: Wire, binding: Option<Binding>, generation: u64) {
        // Keep ownership outside the mutex. Replacing a slot closes its
        // channel and reaps the old child without blocking the next launch.
        let (tx, rx) = mpsc::channel::<mpsc::SyncSender<Wire>>();
        if std::thread::Builder::new()
            .name("herness-ready".into())
            .spawn(move || {
                if let Ok(request) = rx.recv_timeout(IDLE) {
                    let _ = request.send(wire);
                }
            })
            .is_ok()
        {
            if let Ok(mut pool) = self.0.lock() {
                pool.insert(
                    Idle {
                        binding,
                        request: tx,
                        parked: Instant::now(),
                    },
                    generation,
                );
            }
        }
    }

    pub(super) fn prime(&self, wire: Wire, generation: u64) {
        self.offer(wire, None, generation);
    }

    pub(super) fn take(&self, target: Option<(&str, &Run)>) -> Option<(Wire, bool)> {
        let idle = self.0.lock().ok()?.select(target)?;
        let (tx, rx) = mpsc::sync_channel(1);
        idle.request.send(tx).ok()?;
        let mut wire = rx.recv_timeout(Duration::from_millis(100)).ok()?;
        wire.child
            .try_wait()
            .is_ok_and(|s| s.is_none())
            .then_some((wire, idle.binding.is_some()))
    }

    pub(super) fn clear(&self) -> u64 {
        self.0.lock().map_or(0, |mut pool| {
            pool.idle.clear();
            pool.generation = pool.generation.wrapping_add(1);
            pool.generation
        })
    }

    pub(super) fn park(
        &self,
        server: &mut Server<'_>,
        task: &str,
        req: &Run,
        thread: &str,
        cancel: Arc<AtomicBool>,
        generation: u64,
    ) {
        // Do not extend the lifetime of a terminal or a delegated agent.
        // On unsupported hosts, discard the process and keep the answer.
        if req.computer
            || req.access == "full"
            || !server.reusable
            || cancel.load(Ordering::Acquire)
            || !server.early_events.is_empty()
        {
            return;
        }
        let Ok(terminals) = server.call_for(
            "thread/backgroundTerminals/list",
            json!({"threadId":thread,"limit":1}),
            Duration::from_millis(350),
        ) else {
            return;
        };
        if !server.reusable
            || terminals["data"] != json!([])
            || !terminals["nextCursor"].is_null()
            || cancel.load(Ordering::Acquire)
        {
            return;
        }
        let binding = Binding {
            task: task.into(),
            thread: thread.into(),
            cwd: req.cwd.clone(),
            model: req.model.clone(),
            access: req.access.clone(),
            memory: req.memory,
            cancelled: cancel,
        };
        if let Some(wire) = server.wire.take() {
            self.offer(wire, Some(binding), generation);
        }
    }
}

impl Server<'_> {
    pub(super) fn still_loaded(&mut self, thread: &str) -> bool {
        self.call_for("thread/loaded/list", json!({}), Duration::from_secs(1))
            .is_ok_and(|r| r["data"] == json!([thread]) && r["nextCursor"].is_null())
            && self.reusable
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn prepared_task(task: &str) -> (Idle, Run) {
        let req: Run = serde_json::from_value(json!({
            "cwd":"project","thread":task,"model":"light","access":"read",
            "effort":"low","memory":false,"prompt":"next"
        }))
        .unwrap();
        let entry = Idle {
            parked: Instant::now(),
            request: mpsc::channel().0,
            binding: Some(Binding {
                task: task.into(),
                thread: task.into(),
                cwd: req.cwd.clone(),
                model: req.model.clone(),
                access: req.access.clone(),
                memory: req.memory,
                cancelled: Arc::new(AtomicBool::new(false)),
            }),
        };
        (entry, req)
    }

    #[test]
    fn switching_between_two_tasks_keeps_both_and_evicts_the_oldest() {
        let mut pool = Pool::default();
        let (a, first) = prepared_task("A");
        let (b, second) = prepared_task("B");
        let (c, third) = prepared_task("C");
        pool.insert(a, 0);
        assert!(pool.select(Some(("B", &second))).is_none());
        pool.insert(b, 0);
        let a = pool.select(Some(("A", &first))).unwrap();
        assert!(pool.select(Some(("A", &first))).is_none());
        pool.insert(a, 0);
        pool.insert(c, 0);
        assert_eq!(pool.idle.len(), 2);
        assert!(pool.select(Some(("B", &second))).is_none());
        assert!(pool.select(Some(("A", &first))).is_some());
        assert!(pool.select(Some(("C", &third))).is_some());
    }

    #[test]
    fn inspect_expires_both_slots_and_rejects_late_returns() {
        let ready = Prepared::default();
        let old = ready.generation();
        {
            let mut pool = ready.0.lock().unwrap();
            pool.insert(prepared_task("A").0, old);
            pool.insert(prepared_task("B").0, old);
        }
        let current = ready.clear();
        let mut pool = ready.0.lock().unwrap();
        pool.insert(prepared_task("C").0, old);
        assert!(pool.idle.is_empty());
        let (mut idle, req) = prepared_task("A");
        idle.parked -= IDLE;
        pool.insert(idle, current);
        assert!(pool.select(Some(("A", &req))).is_none());
    }

    #[test]
    fn changed_scope_discards_only_its_own_stale_process() {
        let mut pool = Pool::default();
        let (a, mut first) = prepared_task("A");
        let (b, second) = prepared_task("B");
        pool.insert(a, 0);
        pool.insert(b, 0);
        first.model = "other".into();
        assert!(pool.select(Some(("A", &first))).is_none());
        first.model = "light".into();
        assert!(pool.select(Some(("A", &first))).is_none());
        assert!(pool.select(Some(("B", &second))).is_some());
    }

    #[test]
    fn only_unchanged_task_scope_can_reuse_a_completed_session() {
        let binding = Binding {
            task: "A".into(),
            thread: "T".into(),
            cwd: "project".into(),
            model: "light".into(),
            access: "project".into(),
            memory: true,
            cancelled: Arc::new(AtomicBool::new(false)),
        };
        let request = json!({"cwd":"project","thread":"T","model":"light","access":"project",
            "effort":"high","memory":true,"prompt":"next"});
        let req = serde_json::from_value(request.clone()).unwrap();
        assert!(binding.accepts("A", &req));
        assert!(!binding.accepts("B", &req));
        for (k, v) in [
            ("cwd", json!("other")),
            ("thread", json!("other")),
            ("thread", json!(null)),
            ("model", json!("other")),
            ("access", json!("read")),
            ("access", json!("full")),
            ("memory", json!(false)),
            ("computer", json!(true)),
        ] {
            let mut other = request.clone();
            other[k] = v;
            assert!(
                !binding.accepts("A", &serde_json::from_value(other).unwrap()),
                "{k}"
            );
        }
        binding.cancelled.store(true, Ordering::Release);
        assert!(!binding.accepts("A", &req));
    }
}
