//! Making sure the sidecar never outlives the app.
//!
//! The app spawns `ashlr verse` as a child. Three exit paths have to leave a
//! clean machine behind:
//!
//!   1. **Quit** (⌘Q, the app menu, the tray) → `RunEvent::Exit` reaps the
//!      child through [`terminate_tree`], which gives the sidecar time to
//!      settle its native workers.
//!   2. **A signal** (`pkill`, Ctrl-C, a crash handler upstream) → the event
//!      loop gets the same graceful exit request from [`install_signal_handlers`].
//!   3. **A hard kill or panic** (SIGKILL, a crash) → nothing of ours runs at
//!      all. The next launch repairs it: [`reclaim_orphan`] reads the ownership
//!      record left at spawn time, and if the app that wrote it is gone while
//!      its sidecar is still alive, that sidecar is ours and orphaned, so it is
//!      killed before the port is probed.
//!
//! Without (3) a crash left `ashlr verse` holding 127.0.0.1:7777 forever, and
//! every relaunch landed on the "port is already in use" screen — technically
//! honest, practically a broken app.
//!
//! ## Why the record is safe to act on
//!
//! A pid alone is not proof: pids are recycled. Before killing anything,
//! [`reclaim_orphan`] requires all four of:
//!
//!   * the record names the port we are about to bind,
//!   * the desktop process that wrote it is **dead**,
//!   * the recorded sidecar pid is **alive**, and
//!   * that pid's argv still starts with **our own** sidecar path.
//!
//! On Windows the last check is stronger: the record stores the process start
//! time and image path read through an open process handle, and the kill
//! re-opens a handle and repeats that comparison before `TerminateJobObject`
//! or `TerminateProcess`. A pid whose start time or image path does not match,
//! or whose handle cannot be opened, is not killed. `tasklist`, `taskkill` and
//! `powershell` are taken from `SystemRoot\\System32`, never from `PATH`.
//!
//! The decision itself is the pure [`should_reclaim`], so all of it is
//! testable without spawning anything.
//!
//! The warm path acts on the child handle and snapshots its descendant
//! identities before the parent can exit.
//!
//! Nothing here reads, logs, or stores a token: the record holds two pids and a
//! port number, and argv is only ever compared against a path we already know.

#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use std::path::PathBuf;
#[cfg(unix)]
use std::{
    io::Read,
    os::{fd::AsRawFd, unix::net::UnixStream},
    sync::atomic::{AtomicI32, Ordering},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};

/// Ownership record written next to the first-run marker in `~/.ashlr`.
const RECORD_FILE: &str = ".desktop-sidecar.json";

#[cfg(unix)]
static SIGNAL_FD: AtomicI32 = AtomicI32::new(-1);

/// What the running app recorded about the sidecar it owns.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SidecarRecord {
    /// Pid of the desktop app that spawned the sidecar.
    #[serde(rename = "desktopPid")]
    pub desktop_pid: i32,
    /// Pid of the sidecar itself.
    #[serde(rename = "sidecarPid")]
    pub sidecar_pid: i32,
    /// Port the sidecar was told to bind.
    pub port: u16,
    /// Absolute path of the sidecar binary, used to rule out pid recycling.
    #[serde(rename = "sidecarPath")]
    pub sidecar_path: String,
    /// Process creation time (Windows FILETIME) read through a process handle.
    /// Absent on unix, where argv is the recycling check. Missing on an old
    /// Windows record means the record is not bound and must not be killed.
    #[serde(default, rename = "startedAt", skip_serializing_if = "Option::is_none")]
    pub started_at: Option<u64>,
}

/// Facts about the world that [`should_reclaim`] needs, gathered separately so
/// the decision can be unit-tested.
#[derive(Clone, Copy, Debug)]
pub struct LivenessFacts {
    pub desktop_alive: bool,
    pub sidecar_alive: bool,
    /// The recorded sidecar pid's argv starts with the recorded sidecar path.
    pub path_matches: bool,
}

/// Is the recorded sidecar an orphan of ours that we may kill?
///
/// Every condition is required. In particular a *live* desktop pid means
/// another copy of the app is running and owns that sidecar — reclaiming it
/// would kill a working window out from under the user.
pub fn should_reclaim(record: &SidecarRecord, port: u16, facts: LivenessFacts) -> bool {
    record.port == port
        && record.sidecar_pid > 1
        && record.desktop_pid > 1
        && !facts.desktop_alive
        && facts.sidecar_alive
        && facts.path_matches
}

/// `~/.ashlr/.desktop-sidecar.json`.
pub fn record_path() -> PathBuf {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".ashlr").join(RECORD_FILE)
}

/// Strip the arguments we spawned the sidecar with off its argv line, leaving
/// the binary path.
///
/// Derived from the live process rather than guessed, because the bundle path
/// (`…/Ashlr.app/Contents/MacOS/ashlr`) and the dev path
/// (`…/binaries/ashlr-aarch64-apple-darwin`) differ, and either may contain
/// spaces if the app was renamed. Knowing the exact argument list makes this a
/// suffix strip rather than a parse.
pub fn binary_path_from_argv(argv: &str, args: &[&str]) -> Option<String> {
    let argv = argv.trim();
    if argv.is_empty() {
        return None;
    }
    let path = if args.is_empty() {
        argv
    } else {
        argv.strip_suffix(&format!(" {}", args.join(" ")))?
    };
    let path = path.trim_end();
    if path.is_empty() {
        None
    } else {
        Some(path.to_string())
    }
}

/// Unix reads the binary path from argv. Windows reads the image path and the
/// creation time through a process handle, so a recycled pid cannot match.
#[cfg(not(windows))]
fn read_sidecar_identity(pid: i32, args: &[&str]) -> (Option<String>, Option<u64>) {
    let path = process_argv(pid)
        .as_deref()
        .and_then(|argv| binary_path_from_argv(argv, args));
    (path, None)
}

#[cfg(windows)]
fn read_sidecar_identity(pid: i32, _args: &[&str]) -> (Option<String>, Option<u64>) {
    match winproc::query(pid) {
        Some(bound) => (Some(bound.image), Some(bound.started)),
        None => (None, None),
    }
}

/// Persist the ownership record.
///
/// `args` is the argument list the sidecar was spawned with; it is used to
/// recover the binary path from the live process's argv. If that path cannot be
/// read, no record is written — the app then behaves exactly as it did before
/// this module existed, rather than recording something it cannot verify later.
pub fn record(sidecar_pid: u32, port: u16, args: &[&str]) {
    let (sidecar_path, started_at) = read_sidecar_identity(sidecar_pid as i32, args);
    let Some(sidecar_path) = sidecar_path else {
        eprintln!(
            "[ashlr-desktop] could not read the sidecar's own path — no crash-recovery record written"
        );
        return;
    };

    let record = SidecarRecord {
        desktop_pid: std::process::id() as i32,
        sidecar_pid: sidecar_pid as i32,
        port,
        sidecar_path,
        started_at,
    };
    let path = record_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    match serde_json::to_vec(&record) {
        Ok(bytes) => {
            if let Err(e) = std::fs::write(&path, bytes) {
                eprintln!("[ashlr-desktop] could not write the sidecar ownership record: {e}");
            }
        }
        Err(e) => eprintln!("[ashlr-desktop] could not encode the sidecar ownership record: {e}"),
    }
}

/// Forget the sidecar's ownership record.
///
/// Called after a clean reap so the next launch has nothing to reclaim.
pub fn clear() {
    let path = record_path();
    if path.exists() {
        let _ = std::fs::remove_file(&path);
    }
}

/// Read the record, if one is there and parses.
pub fn load() -> Option<SidecarRecord> {
    let bytes = std::fs::read(record_path()).ok()?;
    serde_json::from_slice(&bytes).ok()
}

// ── process inspection ───────────────────────────────────────────────────────

/// Is `pid` a live process?
///
/// A **zombie** counts as dead. `kill(pid, 0)` succeeds for a process that has
/// exited but whose parent has not reaped it, and treating that as alive is the
/// difference between recovering from a crash and refusing to: the crashed app
/// would look alive forever, so its orphaned sidecar would never be reclaimed.
#[cfg(unix)]
pub fn process_is_alive(pid: i32) -> bool {
    if pid <= 1 {
        return false;
    }
    // `kill(pid, 0)` performs the permission and existence check without
    // sending anything. EPERM still means the process exists.
    let rc = unsafe { libc::kill(pid, 0) };
    let exists = rc == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
    exists && !process_is_zombie(pid)
}

/// Has `pid` exited without being reaped?
///
/// Unknown state is reported as *not* a zombie, so an unreadable process is
/// treated as alive and nothing gets killed on a guess.
#[cfg(unix)]
fn process_is_zombie(pid: i32) -> bool {
    let Ok(out) = std::process::Command::new("/bin/ps")
        .args(["-p", &pid.to_string(), "-o", "state="])
        .output()
    else {
        return false;
    };
    String::from_utf8_lossy(&out.stdout)
        .trim()
        .starts_with('Z')
}

/// Absolute `SystemRoot\\System32\\<name>` for tasklist, taskkill and powershell.
/// A relative root, a `..` segment, or any other tool name is refused so the
/// lookup cannot fall through to `PATH`.
pub fn system32_executable(system_root: &str, name: &str) -> Option<String> {
    if !matches!(name, "tasklist.exe" | "taskkill.exe" | "powershell.exe") {
        return None;
    }
    let root = system_root.trim().trim_end_matches(['\\', '/']);
    if root.is_empty() || root.contains("..") || !windows_root_is_absolute(root) {
        return None;
    }
    Some(format!("{root}\\System32\\{name}"))
}

fn windows_root_is_absolute(root: &str) -> bool {
    let bytes = root.as_bytes();
    let drive = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/');
    drive || root.starts_with("\\\\")
}

#[cfg(windows)]
fn windows_system_tool(name: &str) -> Option<String> {
    system32_executable(&std::env::var("SystemRoot").unwrap_or_default(), name)
}

/// A console helper run without flashing a console window over the app.
/// `program` is an absolute System32 path.
#[cfg(windows)]
fn hidden_command(program: &str) -> std::process::Command {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut command = std::process::Command::new(program);
    command.creation_flags(CREATE_NO_WINDOW);
    command
}

/// Windows: `tasklist` filtered to the pid. Windows has no zombies, and an
/// unreadable or unparseable answer is reported as *alive* so nothing is
/// killed on a guess.
#[cfg(windows)]
pub fn process_is_alive(pid: i32) -> bool {
    if pid <= 1 {
        return false;
    }
    let Some(program) = windows_system_tool("tasklist.exe") else {
        return true;
    };
    let Ok(out) = hidden_command(&program)
        .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
        .output()
    else {
        return true;
    };
    if !out.status.success() {
        return true;
    }
    match tasklist_pid_state(&String::from_utf8_lossy(&out.stdout), pid) {
        TasklistPidState::Present => true,
        TasklistPidState::Absent => false,
        TasklistPidState::Unknown => true,
    }
}

/// What a `tasklist /NH /FO CSV` body says about one pid.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TasklistPidState {
    Present,
    Absent,
    /// The body could not be parsed, or was empty. Callers must not kill.
    Unknown,
}

/// PURE: does `tasklist /NH /FO CSV` output list `pid`?
pub fn tasklist_has_pid(output: &str, pid: i32) -> bool {
    tasklist_pid_state(output, pid) == TasklistPidState::Present
}

/// PURE: parse tasklist CSV. A quoted field may contain commas (`"258,872 K"`,
/// `"Phantom, Inc.exe"`). An unbalanced quote is [`TasklistPidState::Unknown`].
pub fn tasklist_pid_state(output: &str, pid: i32) -> TasklistPidState {
    if pid <= 1 {
        return TasklistPidState::Absent;
    }
    let mut saw_row = false;
    let mut saw_info = false;
    for raw in output.lines() {
        let line = raw.trim_end_matches('\r').trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("INFO:") {
            saw_info = true;
            continue;
        }
        let Some(fields) = parse_csv_record(line) else {
            return TasklistPidState::Unknown;
        };
        if fields.len() < 2 {
            return TasklistPidState::Unknown;
        }
        saw_row = true;
        if fields[1].trim() == pid.to_string() {
            return TasklistPidState::Present;
        }
    }
    if saw_row || saw_info {
        TasklistPidState::Absent
    } else {
        TasklistPidState::Unknown
    }
}

/// One CSV record. Quotes escape as `""`. `None` when a quote is never closed.
pub fn parse_csv_record(line: &str) -> Option<Vec<String>> {
    let mut fields = Vec::new();
    let mut current = String::new();
    let mut chars = line.chars().peekable();
    let mut in_quotes = false;
    while let Some(ch) = chars.next() {
        if in_quotes {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    current.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                current.push(ch);
            }
        } else if ch == '"' {
            in_quotes = true;
        } else if ch == ',' {
            fields.push(std::mem::take(&mut current));
        } else {
            current.push(ch);
        }
    }
    if in_quotes {
        return None;
    }
    fields.push(current);
    Some(fields)
}

/// Case-insensitive image-path compare. Empty paths never match.
pub fn windows_images_equal(recorded: &str, observed: &str) -> bool {
    let recorded = recorded.trim();
    let observed = observed.trim();
    !recorded.is_empty() && recorded.eq_ignore_ascii_case(observed)
}

/// The handle read matches the record. A missing start time does not match:
/// an unbound record must not authorize a kill.
pub fn bound_identity_matches(
    recorded_started: Option<u64>,
    recorded_image: &str,
    observed_started: u64,
    observed_image: &str,
) -> bool {
    recorded_started == Some(observed_started)
        && windows_images_equal(recorded_image, observed_image)
}

#[cfg(not(any(unix, windows)))]
pub fn process_is_alive(_pid: i32) -> bool {
    false
}

/// Full argv of `pid`, or `None` if it cannot be read.
#[cfg(unix)]
fn process_argv(pid: i32) -> Option<String> {
    // `-ww` disables the width truncation macOS `ps` otherwise applies: the
    // sidecar path inside an app bundle is long, and a truncated argv would
    // silently fail the pid-recycling check.
    let out = std::process::Command::new("/bin/ps")
        .args(["-ww", "-p", &pid.to_string(), "-o", "args="])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

/// Windows: the process's command line from CIM, with a quoted program path
/// unquoted so it compares like a unix argv line (`C:\…\ashlr.exe verse …`).
#[cfg(windows)]
fn process_argv(pid: i32) -> Option<String> {
    if pid <= 0 {
        return None;
    }
    let script = format!("(Get-CimInstance Win32_Process -Filter 'ProcessId={pid}').CommandLine");
    let program = windows_system_tool("powershell.exe")?;
    let out = hidden_command(&program)
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    normalize_windows_command_line(&String::from_utf8_lossy(&out.stdout))
}

/// PURE: `"C:\Program Files\Phantom\ashlr.exe" verse --port 7777` →
/// `C:\Program Files\Phantom\ashlr.exe verse --port 7777`. An unquoted line is
/// returned trimmed; an empty one is `None`.
pub fn normalize_windows_command_line(line: &str) -> Option<String> {
    let line = line.trim();
    if line.is_empty() {
        return None;
    }
    let Some(rest) = line.strip_prefix('"') else {
        return Some(line.to_string());
    };
    let (program, args) = rest.split_once('"')?;
    let args = args.trim_start();
    Some(if args.is_empty() { program.to_string() } else { format!("{program} {args}") })
}

#[cfg(not(any(unix, windows)))]
fn process_argv(_pid: i32) -> Option<String> {
    None
}

/// Does `pid`'s argv start with `expected_path`?
///
/// Compared as a prefix because argv carries the sidecar's own flags after the
/// binary path. This is the pid-recycling guard, so a pid whose argv cannot be
/// read at all is treated as *not* matching.
pub fn argv_starts_with(pid: i32, expected_path: &str) -> bool {
    if expected_path.is_empty() {
        return false;
    }
    match process_argv(pid) {
        Some(argv) => argv == expected_path || argv.starts_with(&format!("{expected_path} ")),
        None => false,
    }
}

/// Direct children of `pid`.
#[cfg(unix)]
fn child_pids(pid: i32) -> Vec<i32> {
    let Ok(out) = std::process::Command::new("/usr/bin/pgrep")
        .args(["-P", &pid.to_string()])
        .output()
    else {
        return Vec::new();
    };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| line.trim().parse::<i32>().ok())
        .filter(|child| *child > 1)
        .collect()
}

#[cfg(not(unix))]
fn child_pids(_pid: i32) -> Vec<i32> {
    Vec::new()
}

/// How deep the descendant walk goes. The sidecar's worker layer is one level;
/// a bound keeps a pathological `pgrep` result from looping.
const MAX_TREE_DEPTH: usize = 4;

/// Every descendant of `pid`, deepest last, NOT including `pid` itself.
///
/// This must be called while `pid` is still ALIVE. Once the parent dies the
/// kernel reparents its children to pid 1, so `pgrep -P <pid>` returns nothing
/// and the tree is unreachable through it.
///
/// It also makes the name honest: the previous version read one level of
/// `pgrep -P` while the docs claimed it killed "the tree".
#[cfg(unix)]
pub fn descendant_pids(pid: i32) -> Vec<i32> {
    let mut found: Vec<i32> = Vec::new();
    let mut frontier = vec![pid];
    for _ in 0..MAX_TREE_DEPTH {
        let mut next = Vec::new();
        for parent in frontier.drain(..) {
            for child in child_pids(parent) {
                if child == pid || found.contains(&child) {
                    continue;
                }
                found.push(child);
                next.push(child);
            }
        }
        if next.is_empty() {
            break;
        }
        frontier = next;
    }
    found
}

#[cfg(not(unix))]
pub fn descendant_pids(_pid: i32) -> Vec<i32> {
    Vec::new()
}

/// SIGKILL `pid` and everything under it.
///
/// The descendants matter: the Bun-compiled sidecar runs its read-projection
/// and background workers as separate processes, and killing only the parent
/// leaves those holding file locks in `~/.ashlr`.
///
/// Children are enumerated FIRST and killed before the parent, so the walk
/// happens while the parent is still alive. Callers must not pre-kill the
/// parent — see [`terminate_tree`] for the exit paths, which need a graceful
/// stage anyway.
pub fn kill_tree(pid: i32) {
    if pid <= 1 {
        return;
    }
    #[cfg(unix)]
    {
        kill_pids(&descendant_pids(pid), libc::SIGKILL);
        unsafe {
            libc::kill(pid, libc::SIGKILL);
        }
    }
    #[cfg(windows)]
    taskkill_tree(pid);
}

/// Windows: end the process through a handle. A job object takes the tree when
/// the process can be assigned; otherwise `TerminateProcess` kills that handle
/// and no other pid. `taskkill` is not used: it addresses a pid, which can be
/// recycled between the lookup and the kill. The System32 path for taskkill
/// stays in [`system32_executable`] so a later caller cannot reach it via PATH.
#[cfg(windows)]
fn taskkill_tree(pid: i32) {
    winproc::kill_by_handle(pid);
}

#[cfg(unix)]
fn kill_pids(pids: &[i32], signal: libc::c_int) {
    for pid in pids {
        if *pid > 1 {
            unsafe {
                libc::kill(*pid, signal);
            }
        }
    }
}

#[cfg(unix)]
const TERMINATE_GRACE: Duration = Duration::from_secs(8);
#[cfg(unix)]
const WORKER_GRACE: Duration = Duration::from_secs(2);
#[cfg(unix)]
const TERMINATE_POLL: Duration = Duration::from_millis(50);

/// Stop `pid` and its descendants, giving them a chance to shut down cleanly.
///
/// Only signal the owner first. Interrupting metadata workers directly can
/// preempt their teardown/registration and leave quota ownership uncertain.
pub fn terminate_tree(pid: i32) {
    if pid <= 1 {
        return;
    }
    #[cfg(unix)]
    {
        use crate::sidecar_supervisor::read_process_table;

        let table = read_process_table();
        let mut descendants = Vec::new();
        let mut frontier = vec![pid];
        for _ in 0..MAX_TREE_DEPTH {
            let next: Vec<_> = table
                .iter()
                .filter(|row| row.pid > 1 && row.pid != pid && frontier.contains(&row.ppid))
                .collect();
            if next.is_empty() {
                break;
            }
            frontier = next.iter().map(|row| row.pid).collect();
            descendants.extend(next);
        }
        kill_pids(&[pid], libc::SIGTERM);
        let deadline = Instant::now() + TERMINATE_GRACE;
        while process_is_alive(pid) && Instant::now() < deadline {
            std::thread::sleep(TERMINATE_POLL);
        }

        // A worker may now be reparented. Verify its start time and argv,
        // rather than trusting a pid that could have been recycled.
        let remaining = || {
            read_process_table()
                .into_iter()
                .filter(|now| {
                    descendants.iter().any(|old| {
                        now.pid == old.pid && now.started == old.started && now.args == old.args
                    })
                })
                .map(|row| row.pid)
                .collect::<Vec<_>>()
        };
        let alive = remaining();
        if !alive.is_empty() {
            kill_pids(&alive, libc::SIGTERM);
            let deadline = Instant::now() + WORKER_GRACE;
            while alive.iter().any(|pid| process_is_alive(*pid)) && Instant::now() < deadline {
                std::thread::sleep(TERMINATE_POLL);
            }
            kill_pids(&remaining(), libc::SIGKILL);
        }
        if let Some(owner) = table.iter().find(|row| row.pid == pid) {
            if crate::sidecar_supervisor::still_same_process(owner) {
                kill_pids(&[pid], libc::SIGKILL);
            }
        }
    }
    // Windows: no SIGTERM equivalent reaches a windowless console child, so the
    // quit path ends the tree at once. KNOWN GAP: the sidecar's SIGINT/SIGTERM
    // close handlers do not run, so the quota-refresh lease release described
    // above is skipped, exactly as with SIGKILL. A graceful Windows stop needs a
    // channel the sidecar listens on (e.g. close-on-stdin-EOF); until then this
    // still beats the previous no-op, which left the whole tree running.
    #[cfg(windows)]
    taskkill_tree(pid);
}

// ── crash repair ─────────────────────────────────────────────────────────────

/// Outcome of a reclaim attempt, so the caller can log honestly.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reclaim {
    /// No record on disk, or it did not name this port.
    NothingRecorded,
    /// A record exists but another live app owns that sidecar.
    OwnedByLiveApp,
    /// The record is stale (its sidecar is gone); it was deleted.
    StaleRecordCleared,
    /// An orphaned sidecar was found and killed.
    Killed(i32),
}

#[cfg(not(windows))]
fn sidecar_identity_matches(record: &SidecarRecord, sidecar_alive: bool) -> bool {
    sidecar_alive && argv_starts_with(record.sidecar_pid, &record.sidecar_path)
}

#[cfg(windows)]
fn sidecar_identity_matches(record: &SidecarRecord, _sidecar_alive: bool) -> bool {
    let Some(bound) = winproc::query(record.sidecar_pid) else {
        return false;
    };
    bound_identity_matches(record.started_at, &record.sidecar_path, bound.started, &bound.image)
}

#[cfg(not(windows))]
fn kill_recorded_sidecar(record: &SidecarRecord) -> bool {
    kill_tree(record.sidecar_pid);
    true
}

#[cfg(windows)]
fn kill_recorded_sidecar(record: &SidecarRecord) -> bool {
    let Some(started) = record.started_at else {
        return false;
    };
    winproc::kill_if_bound(record.sidecar_pid, started, &record.sidecar_path)
}

/// Kill a sidecar left behind by a previous crash of this app, if there is one.
///
/// Called before the port probe on every launch. See the module docs for why
/// this cannot kill a stranger's process.
pub fn reclaim_orphan(port: u16) -> Reclaim {
    let Some(record) = load() else {
        return Reclaim::NothingRecorded;
    };
    if record.port != port {
        return Reclaim::NothingRecorded;
    }

    let desktop_alive = process_is_alive(record.desktop_pid);
    let sidecar_alive = process_is_alive(record.sidecar_pid);
    let path_matches = sidecar_identity_matches(&record, sidecar_alive);

    let facts = LivenessFacts {
        desktop_alive,
        sidecar_alive,
        path_matches,
    };

    if should_reclaim(&record, port, facts) {
        if !kill_recorded_sidecar(&record) {
            clear();
            return Reclaim::StaleRecordCleared;
        }
        clear();
        return Reclaim::Killed(record.sidecar_pid);
    }
    if desktop_alive {
        return Reclaim::OwnedByLiveApp;
    }
    // The owner is gone and the pid is not our sidecar any more (exited, or
    // recycled into something else). The record is worthless; drop it.
    clear();
    Reclaim::StaleRecordCleared
}

// ── signals ──────────────────────────────────────────────────────────────────

#[cfg(unix)]
extern "C" fn terminate_handler(signum: libc::c_int) {
    let fd = SIGNAL_FD.swap(-1, Ordering::SeqCst);
    if fd >= 0 {
        let byte = signum as u8;
        unsafe {
            libc::write(fd, std::ptr::from_ref(&byte).cast(), 1);
        }
    }
}

/// Forward the first signal to the normal exit path, outside signal context.
#[cfg(unix)]
pub fn install_signal_handlers(request_exit: impl FnOnce(i32) + Send + 'static) -> std::io::Result<()> {
    let (mut reader, writer) = UnixStream::pair()?;
    let fd = writer.as_raw_fd();
    std::thread::Builder::new()
        .name("desktop-signal".into())
        .spawn(move || {
            let _writer = writer;
            let mut signal = [0];
            if reader.read_exact(&mut signal).is_ok() {
                request_exit(128 + i32::from(signal[0]));
            }
        })?;
    SIGNAL_FD.store(fd, Ordering::SeqCst);
    unsafe {
        for signum in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            libc::signal(signum, terminate_handler as *const () as libc::sighandler_t);
        }
    }
    Ok(())
}

#[cfg(not(unix))]
pub fn install_signal_handlers(_request_exit: impl FnOnce(i32) + Send + 'static) -> std::io::Result<()> {
    Ok(())
}

/// Windows process handles. Identity (creation time, image path) and the kill
/// both go through the handle, never through a pid looked up again by name.
#[cfg(windows)]
mod winproc {
    use std::ffi::c_void;

    #[repr(C)]
    struct FileTime {
        lo: u32,
        hi: u32,
    }

    impl FileTime {
        fn as_u64(self) -> u64 {
            (u64::from(self.hi) << 32) | u64::from(self.lo)
        }
    }

    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const PROCESS_TERMINATE: u32 = 0x0001;
    const PROCESS_SET_QUOTA: u32 = 0x0100;
    const STILL_ACTIVE: u32 = 259;

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn GetProcessTimes(
            handle: *mut c_void,
            created: *mut FileTime,
            exited: *mut FileTime,
            kernel: *mut FileTime,
            user: *mut FileTime,
        ) -> i32;
        fn QueryFullProcessImageNameW(handle: *mut c_void, flags: u32, buf: *mut u16, size: *mut u32) -> i32;
        fn TerminateProcess(handle: *mut c_void, code: u32) -> i32;
        fn GetExitCodeProcess(handle: *mut c_void, code: *mut u32) -> i32;
        fn CreateJobObjectW(attrs: *mut c_void, name: *const u16) -> *mut c_void;
        fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
        fn TerminateJobObject(job: *mut c_void, code: u32) -> i32;
    }

    pub struct Binding {
        pub started: u64,
        pub image: String,
    }

    pub fn query(pid: i32) -> Option<Binding> {
        if pid <= 1 {
            return None;
        }
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid as u32) };
        if handle.is_null() {
            return None;
        }
        let binding = unsafe { read_binding(handle) };
        unsafe { CloseHandle(handle); }
        binding
    }

    /// Kill the live child we just spawned. The handle, not the pid, is what
    /// `TerminateProcess` and the job object address.
    pub fn kill_by_handle(pid: i32) {
        if pid <= 1 {
            return;
        }
        let access = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SET_QUOTA;
        let handle = unsafe { OpenProcess(access, 0, pid as u32) };
        if handle.is_null() {
            return;
        }
        unsafe {
            terminate(handle);
            CloseHandle(handle);
        }
    }

    /// Re-read the handle and kill only when the start time and image still match.
    pub fn kill_if_bound(pid: i32, started: u64, image: &str) -> bool {
        if pid <= 1 {
            return false;
        }
        let access = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SET_QUOTA;
        let handle = unsafe { OpenProcess(access, 0, pid as u32) };
        if handle.is_null() {
            return false;
        }
        let killed = unsafe {
            let matches = read_binding(handle)
                .map(|bound| super::bound_identity_matches(Some(started), image, bound.started, &bound.image))
                .unwrap_or(false);
            let killed = matches && terminate(handle);
            CloseHandle(handle);
            killed
        };
        killed
    }

    unsafe fn read_binding(handle: *mut c_void) -> Option<Binding> {
        let mut created = FileTime { lo: 0, hi: 0 };
        let mut exited = FileTime { lo: 0, hi: 0 };
        let mut kernel = FileTime { lo: 0, hi: 0 };
        let mut user = FileTime { lo: 0, hi: 0 };
        if GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) == 0 {
            return None;
        }
        let mut buf = vec![0u16; 32_768];
        let mut len = buf.len() as u32;
        if QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) == 0 {
            return None;
        }
        let image = String::from_utf16_lossy(&buf[..len as usize]);
        if image.is_empty() {
            return None;
        }
        Some(Binding { started: created.as_u64(), image })
    }

    unsafe fn terminate(handle: *mut c_void) -> bool {
        let mut code = 0u32;
        if GetExitCodeProcess(handle, &mut code) == 0 || code != STILL_ACTIVE {
            return false;
        }
        let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
        if !job.is_null() {
            if AssignProcessToJobObject(job, handle) != 0 {
                let ok = TerminateJobObject(job, 1) != 0;
                CloseHandle(job);
                return ok;
            }
            CloseHandle(job);
        }
        TerminateProcess(handle, 1) != 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_command_line_is_unquoted_like_an_argv_line() {
        let args = ["verse", "--port", "7777", "--no-open", "--json"];
        let line = "\"C:\\Program Files\\Phantom\\ashlr.exe\" verse --port 7777 --no-open --json\r\n";
        let argv = normalize_windows_command_line(line).unwrap();
        assert_eq!(argv, "C:\\Program Files\\Phantom\\ashlr.exe verse --port 7777 --no-open --json");
        assert_eq!(binary_path_from_argv(&argv, &args).as_deref(), Some("C:\\Program Files\\Phantom\\ashlr.exe"));
        assert_eq!(normalize_windows_command_line("C:\\x\\ashlr.exe verse").as_deref(), Some("C:\\x\\ashlr.exe verse"));
        assert_eq!(normalize_windows_command_line("\"C:\\x\\ashlr.exe\"").as_deref(), Some("C:\\x\\ashlr.exe"));
        assert_eq!(normalize_windows_command_line("  \r\n"), None);
    }

    #[test]
    fn tasklist_output_matches_only_the_exact_pid() {
        let row = "\"ashlr.exe\",\"35632\",\"Console\",\"7\",\"258,872 K\"\r\n";
        assert!(tasklist_has_pid(row, 35632));
        assert!(!tasklist_has_pid(row, 3563));
        assert!(!tasklist_has_pid("INFO: No tasks are running which match the specified criteria.\r\n", 35632));
        assert_eq!(
            tasklist_pid_state("INFO: No tasks are running which match the specified criteria.\r\n", 35632),
            TasklistPidState::Absent
        );
        // A comma inside a quoted image name or the memory field must not shift the pid column.
        let quoted = "\"Phantom, Inc.exe\",\"35632\",\"Console\",\"1\",\"258,872 K\"\r\n";
        assert_eq!(tasklist_pid_state(quoted, 35632), TasklistPidState::Present);
        assert!(!tasklist_has_pid(quoted, 3563));
        assert_eq!(tasklist_pid_state("", 35632), TasklistPidState::Unknown);
        assert_eq!(tasklist_pid_state("\"unterminated", 35632), TasklistPidState::Unknown);
        assert!(parse_csv_record("\"a,b\",\"35632\"").unwrap() == vec!["a,b".to_string(), "35632".to_string()]);
    }

    #[test]
    fn system_tools_resolve_only_from_an_absolute_system32() {
        assert_eq!(
            system32_executable(r"C:\Windows", "tasklist.exe").as_deref(),
            Some(r"C:\Windows\System32\tasklist.exe")
        );
        assert_eq!(
            system32_executable(r"C:\Windows\\", "taskkill.exe").as_deref(),
            Some(r"C:\Windows\System32\taskkill.exe")
        );
        assert_eq!(
            system32_executable(r"C:\Windows", "powershell.exe").as_deref(),
            Some(r"C:\Windows\System32\powershell.exe")
        );
        assert!(system32_executable("Windows", "tasklist.exe").is_none());
        assert!(system32_executable(r"C:\Windows\..\Windows", "taskkill.exe").is_none());
        assert!(system32_executable(r"C:\Windows", "tasklist").is_none());
        assert!(system32_executable(r"C:\Windows", r"..\taskkill.exe").is_none());
    }

    #[test]
    fn a_kill_requires_the_recorded_start_time_and_image() {
        let image = r"C:\Program Files\Phantom\ashlr.exe";
        assert!(bound_identity_matches(Some(100), image, 100, image));
        assert!(bound_identity_matches(Some(100), image, 100, r"c:\program files\phantom\ashlr.exe"));
        assert!(!bound_identity_matches(None, image, 100, image), "an unbound record is not a kill");
        assert!(!bound_identity_matches(Some(100), image, 101, image), "a recycled pid has a new start time");
        assert!(!bound_identity_matches(Some(100), image, 100, r"C:\Windows\System32\notepad.exe"));
        assert!(!bound_identity_matches(Some(100), "", 100, ""));
    }

    fn sample() -> SidecarRecord {
        SidecarRecord {
            desktop_pid: 4242,
            sidecar_pid: 4243,
            port: 7777,
            sidecar_path: "/Applications/Ashlr.app/Contents/MacOS/ashlr".to_string(),
            started_at: None,
        }
    }

    const ORPHANED: LivenessFacts = LivenessFacts {
        desktop_alive: false,
        sidecar_alive: true,
        path_matches: true,
    };

    #[test]
    fn an_orphan_of_ours_is_reclaimed() {
        assert!(should_reclaim(&sample(), 7777, ORPHANED));
    }

    #[test]
    fn a_sidecar_owned_by_a_live_app_is_never_touched() {
        // A second copy of the app is running. Killing its sidecar would take
        // down a working window.
        let facts = LivenessFacts {
            desktop_alive: true,
            ..ORPHANED
        };
        assert!(!should_reclaim(&sample(), 7777, facts));
    }

    #[test]
    fn a_recycled_pid_is_never_killed() {
        // The owner is gone and the pid is alive, but it now belongs to some
        // other program — argv does not match our sidecar path.
        let facts = LivenessFacts {
            path_matches: false,
            ..ORPHANED
        };
        assert!(
            !should_reclaim(&sample(), 7777, facts),
            "pid recycling must not be able to make us kill a stranger"
        );
    }

    #[test]
    fn a_dead_sidecar_is_not_killed_again() {
        let facts = LivenessFacts {
            sidecar_alive: false,
            path_matches: false,
            ..ORPHANED
        };
        assert!(!should_reclaim(&sample(), 7777, facts));
    }

    #[test]
    fn a_record_for_another_port_is_ignored() {
        assert!(!should_reclaim(&sample(), 7788, ORPHANED));
    }

    #[test]
    fn pid_1_and_below_are_never_candidates() {
        for pid in [-1, 0, 1] {
            let record = SidecarRecord {
                sidecar_pid: pid,
                ..sample()
            };
            assert!(!should_reclaim(&record, 7777, ORPHANED), "sidecar pid {pid}");
            let record = SidecarRecord {
                desktop_pid: pid,
                ..sample()
            };
            assert!(!should_reclaim(&record, 7777, ORPHANED), "desktop pid {pid}");
        }
    }

    #[test]
    fn the_record_round_trips_and_carries_no_secrets() {
        let json = serde_json::to_string(&sample()).expect("encode");
        // Two pids, a port and a path — and nothing else. A token could not be
        // in here even if the spawn path regressed.
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&json)
                .expect("value")
                .as_object()
                .expect("object")
                .len(),
            4
        );
        assert!(!json.contains("oken"), "record shape gained a token field");
        assert_eq!(
            serde_json::from_str::<SidecarRecord>(&json).expect("decode"),
            sample()
        );
    }

    #[test]
    fn a_corrupt_record_is_not_a_crash() {
        assert!(serde_json::from_str::<SidecarRecord>("not json").is_err());
        assert!(serde_json::from_str::<SidecarRecord>("{}").is_err());
    }

    #[test]
    fn the_record_lives_beside_the_first_run_marker() {
        let path = record_path();
        assert!(path.ends_with(".ashlr/.desktop-sidecar.json"), "{path:?}");
    }

    #[cfg(unix)]
    #[test]
    fn liveness_agrees_with_the_process_we_are_running_in() {
        assert!(process_is_alive(std::process::id() as i32));
        assert!(!process_is_alive(0));
        assert!(!process_is_alive(1), "pid 1 is excluded by policy, not by liveness");
    }

    #[cfg(unix)]
    #[test]
    fn a_process_that_does_not_exist_is_not_a_zombie() {
        // Unknown state must read as "not a zombie", so liveness never turns a
        // missing process into a kill decision on its own.
        assert!(!process_is_zombie(0));
    }

    #[cfg(unix)]
    #[test]
    fn argv_matching_is_a_path_prefix_not_a_substring() {
        let me = std::process::id() as i32;
        // Our own argv[0] is the test binary; a prefix of it must not match,
        // or a shorter sibling path could impersonate the sidecar.
        assert!(!argv_starts_with(me, "/bin"));
        assert!(!argv_starts_with(me, ""));
        // A pid that cannot be read never matches.
        assert!(!argv_starts_with(0, "/bin/sh"));
    }

    #[test]
    fn the_binary_path_is_recovered_even_when_it_contains_spaces() {
        let args = ["verse", "--port", "7777", "--no-open", "--json"];
        assert_eq!(
            binary_path_from_argv(
                "/Applications/Ashlr Verse.app/Contents/MacOS/ashlr verse --port 7777 --no-open --json",
                &args
            )
            .as_deref(),
            Some("/Applications/Ashlr Verse.app/Contents/MacOS/ashlr")
        );
    }

    #[test]
    fn an_argv_that_is_not_the_command_we_spawned_yields_nothing() {
        let args = ["verse", "--port", "7777", "--no-open", "--json"];
        // A different command means we are not looking at our sidecar, so
        // recording a path from it would be a lie.
        assert_eq!(binary_path_from_argv("/bin/sh -c something", &args), None);
        assert_eq!(binary_path_from_argv("", &args), None);
        // Nothing but the arguments: there is no path left to record.
        assert_eq!(
            binary_path_from_argv("verse --port 7777 --no-open --json", &args),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn killing_pid_one_or_less_is_a_no_op() {
        // Guards the caller: a zeroed/absent record must never turn into
        // `kill(0, SIGKILL)`, which signals our entire process group.
        kill_tree(0);
        kill_tree(-1);
        kill_tree(1);
        terminate_tree(0);
        terminate_tree(-1);
        terminate_tree(1);
    }

    #[cfg(unix)]
    #[test]
    fn terminate_tree_leaves_native_workers_to_their_owner_during_grace() {
        let mut parent = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                "trap 'sleep 0.2; kill -0 \"$child\" 2>/dev/null && echo settled; kill \"$child\" 2>/dev/null; wait \"$child\"; exit 0' TERM; sleep 30 & child=$!; echo ready; wait",
            ])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .expect("spawn collector fixture");
        use std::io::BufRead;
        let mut output = std::io::BufReader::new(parent.stdout.take().unwrap());
        let mut line = String::new();
        output.read_line(&mut line).unwrap();
        assert_eq!(line.trim(), "ready");
        terminate_tree(parent.id() as i32);
        let _ = parent.wait();
        line.clear();
        output.read_line(&mut line).unwrap();
        assert_eq!(line.trim(), "settled");
    }

    #[cfg(unix)]
    #[test]
    fn terminate_tree_reaps_the_workers_the_parent_spawned() {
        // The regression this pins: `reap_sidecar` used to SIGKILL the parent
        // and only THEN ask `pgrep -P <pid>` for its children, by which point
        // the kernel had reparented them to pid 1 and the answer was empty. The
        // sidecar's workers survived every ordinary quit.
        //
        // `sh -c 'sleep 30 & sleep 30'` is the same shape: a parent holding one
        // backgrounded child while it runs another in the foreground.
        let mut parent = std::process::Command::new("/bin/sh")
            .args(["-c", "sleep 30 & sleep 30"])
            .spawn()
            .expect("spawn test tree");
        let pid = parent.id() as i32;

        // Give `sh` a moment to fork before the tree is enumerated.
        let mut children = Vec::new();
        for _ in 0..40 {
            children = descendant_pids(pid);
            if !children.is_empty() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        assert!(
            !children.is_empty(),
            "the walk must see the children WHILE the parent is alive",
        );

        terminate_tree(pid);
        let _ = parent.wait();

        for child in children {
            assert!(
                !process_is_alive(child),
                "descendant {child} survived terminate_tree",
            );
        }
    }
}
