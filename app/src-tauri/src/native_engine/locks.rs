//! Workspace lock manager: no two agents (sessions, subagents, or another RANDOM process on the same disk)
//! mutate the same file at the same time, and nobody overwrites a file that changed since they last read it.
//!
//! Two layers:
//! - **Exclusive write leases** per file. In-process they live in a map; across processes each lease is a
//!   lock file `<workspace>/.random/locks/<key>.lock` created with `create_new` (atomic on local disks and NFSv3+),
//!   holding the owner, pid and expiry. Expired leases, or leases whose process is gone, are taken over.
//!   Several files are always locked in sorted order, all or nothing, so two agents can't deadlock.
//! - **Read versions** (optimistic concurrency): the engine remembers the content hash each session saw when it
//!   read or wrote a file; a later write by that session is refused when the file's hash differs now.

use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeSet, HashMap};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::store::now_ms;

pub const DEFAULT_LEASE_MS: u64 = 120_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LeaseInfo {
    pub path: String,
    pub owner: String,
    pub pid: u32,
    pub acquired_at: u64,
    pub expires_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LockConflict {
    pub path: String,
    pub holder: String,
}

impl std::fmt::Display for LockConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} is being changed by another agent ({}). Wait for it to finish, then read the file again.",
            self.path, self.holder
        )
    }
}

pub fn content_hash(bytes: &[u8]) -> u64 {
    let mut h = DefaultHasher::new();
    bytes.hash(&mut h);
    h.finish()
}

fn key_for(path: &Path) -> String {
    let mut h = DefaultHasher::new();
    path.to_string_lossy().hash(&mut h);
    format!("{:016x}", h.finish())
}

fn process_alive(pid: u32) -> bool {
    if pid == std::process::id() {
        return true;
    }
    #[cfg(unix)]
    {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(true)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        true
    }
}

#[derive(Default)]
struct Inner {
    /// canonical path -> lease
    leases: HashMap<PathBuf, LeaseInfo>,
    /// (session, canonical path) -> content hash the session last saw
    seen: HashMap<(String, PathBuf), u64>,
}

#[derive(Default, Clone)]
pub struct LockManager {
    inner: Arc<Mutex<Inner>>,
}

/// Releases its leases when dropped.
pub struct LockGuard {
    mgr: LockManager,
    owner: String,
    paths: Vec<(PathBuf, PathBuf)>, // (canonical file, lock file)
}

impl Drop for LockGuard {
    fn drop(&mut self) {
        let mut inner = self.mgr.inner.lock().unwrap();
        for (file, lockfile) in &self.paths {
            if inner
                .leases
                .get(file)
                .is_some_and(|l| l.owner == self.owner)
            {
                inner.leases.remove(file);
                let _ = std::fs::remove_file(lockfile);
            }
        }
    }
}

fn canonical_target(path: &Path) -> PathBuf {
    if let Ok(c) = std::fs::canonicalize(path) {
        return c;
    }
    // New file: canonicalize the parent so two spellings of one path share a lease.
    match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) => std::fs::canonicalize(parent)
            .map(|p| p.join(name))
            .unwrap_or_else(|_| path.to_path_buf()),
        _ => path.to_path_buf(),
    }
}

impl LockManager {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock_dir(workspace: &Path) -> PathBuf {
        workspace.join(".random").join("locks")
    }

    /// Try once to take every lease (sorted, all or nothing). Same owner re-entering is allowed.
    fn try_acquire(
        &self,
        workspace: &Path,
        files: &[PathBuf],
        owner: &str,
        lease_ms: u64,
    ) -> Result<LockGuard, LockConflict> {
        let sorted: BTreeSet<PathBuf> = files.iter().map(|f| canonical_target(f)).collect();
        let dir = Self::lock_dir(workspace);
        let _ = std::fs::create_dir_all(&dir);
        let now = now_ms();
        let mut inner = self.inner.lock().unwrap();
        let mut taken: Vec<(PathBuf, PathBuf)> = Vec::new();
        let rollback = |inner: &mut Inner, taken: &[(PathBuf, PathBuf)]| {
            for (file, lockfile) in taken {
                inner.leases.remove(file);
                let _ = std::fs::remove_file(lockfile);
            }
        };
        for file in sorted {
            let lockfile = dir.join(format!("{}.lock", key_for(&file)));
            if let Some(l) = inner.leases.get(&file)
                && l.expires_at > now
            {
                if l.owner == owner {
                    continue; // re-entrant: the outer guard keeps it
                }
                let conflict = LockConflict {
                    path: file.to_string_lossy().into_owned(),
                    holder: l.owner.clone(),
                };
                rollback(&mut inner, &taken);
                return Err(conflict);
            }
            let info = LeaseInfo {
                path: file.to_string_lossy().into_owned(),
                owner: owner.into(),
                pid: std::process::id(),
                acquired_at: now,
                expires_at: now + lease_ms,
            };
            let body = serde_json::to_string(&info).unwrap_or_default();
            let created = match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&lockfile)
            {
                Ok(mut f) => {
                    use std::io::Write;
                    let _ = f.write_all(body.as_bytes());
                    true
                }
                Err(_) => {
                    // Someone (maybe another process) holds it: take over only if stale.
                    let stale = std::fs::read_to_string(&lockfile)
                        .ok()
                        .and_then(|raw| serde_json::from_str::<LeaseInfo>(&raw).ok())
                        .map(|l| l.expires_at <= now || !process_alive(l.pid) || l.owner == owner)
                        .unwrap_or(true);
                    if stale {
                        std::fs::write(&lockfile, body.as_bytes()).is_ok()
                    } else {
                        let holder = std::fs::read_to_string(&lockfile)
                            .ok()
                            .and_then(|raw| serde_json::from_str::<LeaseInfo>(&raw).ok())
                            .map(|l| format!("{} in process {}", l.owner, l.pid))
                            .unwrap_or_else(|| "another process".into());
                        rollback(&mut inner, &taken);
                        return Err(LockConflict {
                            path: file.to_string_lossy().into_owned(),
                            holder,
                        });
                    }
                }
            };
            if !created {
                rollback(&mut inner, &taken);
                return Err(LockConflict {
                    path: file.to_string_lossy().into_owned(),
                    holder: "the lock folder could not be written".into(),
                });
            }
            inner.leases.insert(file.clone(), info);
            taken.push((file, lockfile));
        }
        Ok(LockGuard {
            mgr: self.clone(),
            owner: owner.into(),
            paths: taken,
        })
    }

    /// Take exclusive write leases on `files`, waiting up to `wait` for other owners to finish.
    pub async fn acquire(
        &self,
        workspace: &Path,
        files: &[PathBuf],
        owner: &str,
        wait: Duration,
    ) -> Result<LockGuard, LockConflict> {
        let deadline = std::time::Instant::now() + wait;
        let mut backoff = Duration::from_millis(25);
        loop {
            match self.try_acquire(workspace, files, owner, DEFAULT_LEASE_MS) {
                Ok(g) => return Ok(g),
                Err(c) if std::time::Instant::now() >= deadline => return Err(c),
                Err(_) => {
                    tokio::time::sleep(backoff).await;
                    backoff = (backoff * 2).min(Duration::from_millis(400));
                }
            }
        }
    }

    pub fn leases(&self) -> Vec<LeaseInfo> {
        let now = now_ms();
        self.inner
            .lock()
            .unwrap()
            .leases
            .values()
            .filter(|l| l.expires_at > now)
            .cloned()
            .collect()
    }

    /// Remember what a session saw (after a read, or after its own write).
    pub fn note_seen(&self, session: &str, file: &Path, bytes: &[u8]) {
        self.inner.lock().unwrap().seen.insert(
            (session.into(), canonical_target(file)),
            content_hash(bytes),
        );
    }

    /// Refuse a write when the file exists and differs from what this session last saw (or it never read it).
    pub fn check_fresh(&self, session: &str, file: &Path) -> Result<(), String> {
        let Ok(current) = std::fs::read(file) else {
            return Ok(()); // new file
        };
        let key = (session.to_string(), canonical_target(file));
        let seen = self.inner.lock().unwrap().seen.get(&key).copied();
        match seen {
            None => Err(format!(
                "Read {} before overwriting it, so nothing someone else wrote is lost.",
                file.display()
            )),
            Some(h) if h != content_hash(&current) => Err(format!(
                "{} changed since you last read it (another agent or the person edited it). Read it again, then make your change.",
                file.display()
            )),
            Some(_) => Ok(()),
        }
    }

    /// Forget a session's read versions (session removed).
    pub fn forget_session(&self, session: &str) {
        self.inner
            .lock()
            .unwrap()
            .seen
            .retain(|(s, _), _| s != session);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ws(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("random-locks-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[tokio::test]
    async fn second_owner_waits_then_conflicts_and_gets_it_after_release() {
        let w = ws("conflict");
        let f = w.join("a.rs");
        std::fs::write(&f, "x").unwrap();
        let m = LockManager::new();
        let g = m
            .acquire(
                &w,
                std::slice::from_ref(&f),
                "agent-1",
                Duration::from_millis(10),
            )
            .await
            .unwrap();
        let err = m
            .acquire(
                &w,
                std::slice::from_ref(&f),
                "agent-2",
                Duration::from_millis(60),
            )
            .await
            .err()
            .unwrap();
        assert!(err.holder.contains("agent-1"));
        // Re-entrant for the same owner.
        assert!(
            m.acquire(
                &w,
                std::slice::from_ref(&f),
                "agent-1",
                Duration::from_millis(10)
            )
            .await
            .is_ok()
        );
        drop(g);
        assert!(
            m.acquire(
                &w,
                std::slice::from_ref(&f),
                "agent-2",
                Duration::from_millis(10)
            )
            .await
            .is_ok()
        );
        let _ = std::fs::remove_dir_all(&w);
    }

    #[tokio::test]
    async fn twenty_agents_racing_for_one_file_never_overlap() {
        let w = ws("race");
        let f = w.join("shared.ts");
        std::fs::write(&f, "0").unwrap();
        let m = LockManager::new();
        let inside = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let max_inside = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let mut handles = Vec::new();
        for i in 0..20 {
            let (m, w, f, inside, max_inside) = (
                m.clone(),
                w.clone(),
                f.clone(),
                inside.clone(),
                max_inside.clone(),
            );
            handles.push(tokio::spawn(async move {
                let _g = m
                    .acquire(
                        &w,
                        std::slice::from_ref(&f),
                        &format!("agent-{i}"),
                        Duration::from_secs(10),
                    )
                    .await
                    .unwrap();
                let now = inside.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                max_inside.fetch_max(now, std::sync::atomic::Ordering::SeqCst);
                let n: u32 = std::fs::read_to_string(&f).unwrap().trim().parse().unwrap();
                tokio::time::sleep(Duration::from_millis(2)).await;
                std::fs::write(&f, (n + 1).to_string()).unwrap();
                inside.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
            }));
        }
        for h in handles {
            h.await.unwrap();
        }
        assert_eq!(max_inside.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "20");
        let _ = std::fs::remove_dir_all(&w);
    }

    #[tokio::test]
    async fn multi_file_locks_are_all_or_nothing() {
        let w = ws("multi");
        let (a, b) = (w.join("a"), w.join("b"));
        std::fs::write(&a, "").unwrap();
        std::fs::write(&b, "").unwrap();
        let m = LockManager::new();
        let _gb = m
            .acquire(
                &w,
                std::slice::from_ref(&b),
                "agent-2",
                Duration::from_millis(5),
            )
            .await
            .unwrap();
        assert!(
            m.acquire(
                &w,
                &[a.clone(), b.clone()],
                "agent-1",
                Duration::from_millis(30)
            )
            .await
            .is_err()
        );
        // `a` was released again when the batch failed.
        assert!(
            m.acquire(
                &w,
                std::slice::from_ref(&a),
                "agent-3",
                Duration::from_millis(5)
            )
            .await
            .is_ok()
        );
        let _ = std::fs::remove_dir_all(&w);
    }

    #[tokio::test]
    async fn another_process_lock_file_blocks_until_stale() {
        let w = ws("xproc");
        let f = w.join("x.py");
        std::fs::write(&f, "").unwrap();
        let canon = canonical_target(&f);
        let dir = w.join(".random").join("locks");
        std::fs::create_dir_all(&dir).unwrap();
        let lockfile = dir.join(format!("{}.lock", key_for(&canon)));
        let live = LeaseInfo {
            path: canon.to_string_lossy().into(),
            owner: "other-app".into(),
            pid: std::process::id(), // alive
            acquired_at: now_ms(),
            expires_at: now_ms() + 60_000,
        };
        std::fs::write(&lockfile, serde_json::to_string(&live).unwrap()).unwrap();
        let m = LockManager::new();
        let err = m
            .acquire(
                &w,
                std::slice::from_ref(&f),
                "agent-1",
                Duration::from_millis(30),
            )
            .await
            .err()
            .unwrap();
        assert!(err.holder.contains("other-app"));
        let stale = LeaseInfo {
            expires_at: now_ms().saturating_sub(1),
            ..live
        };
        std::fs::write(&lockfile, serde_json::to_string(&stale).unwrap()).unwrap();
        assert!(
            m.acquire(
                &w,
                std::slice::from_ref(&f),
                "agent-1",
                Duration::from_millis(30)
            )
            .await
            .is_ok()
        );
        let _ = std::fs::remove_dir_all(&w);
    }

    #[test]
    fn stale_reads_are_refused() {
        let w = ws("fresh");
        let f = w.join("main.go");
        std::fs::write(&f, "package main").unwrap();
        let m = LockManager::new();
        assert!(m.check_fresh("s1", &f).is_err(), "never read");
        m.note_seen("s1", &f, b"package main");
        assert!(m.check_fresh("s1", &f).is_ok());
        std::fs::write(&f, "package main // edited by someone else").unwrap();
        let e = m.check_fresh("s1", &f).unwrap_err();
        assert!(e.contains("changed since you last read it"));
        assert!(
            m.check_fresh("s1", &w.join("new.go")).is_ok(),
            "new files are fine"
        );
        let _ = std::fs::remove_dir_all(&w);
    }
}
