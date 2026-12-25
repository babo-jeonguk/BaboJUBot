//! Programs that carry this run's marker, ended with the tree also after they left it (a new session, `systemd-run`).
//! Matching, safe signaling and unverified programs: docs/providers.md › Linux and macOS New-Session Cleanup.

use crate::leftover::{OsFailure, StopFailure};

const MARKER_NAME: &[u8] = b"BABOJUBOT_PROCESS_LEASE";

pub fn is_marker_entry(entry: &[u8], marker: &str) -> bool {
    let Some(equals) = entry.iter().position(|&byte| byte == b'=') else {
        return false;
    };
    let (name, value) = (&entry[..equals], &entry[equals + 1..]);
    let Some(number) = name.strip_prefix(MARKER_NAME) else {
        return false;
    };
    let named = match number {
        [] => true,
        [b'_', digits @ ..] => !digits.is_empty() && digits.iter().all(u8::is_ascii_digit),
        _ => false,
    };
    named && value == marker.as_bytes()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reading {
    Carries,
    Clear,
    Gone,
    Unreadable,
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn environ_reading(
    read: impl Fn() -> std::io::Result<Vec<u8>>,
    marker: &str,
    stat: impl Fn() -> std::io::Result<String>,
) -> std::io::Result<Reading> {
    match read() {
        // The state brackets a second read: without it, an exec between a read and a later look passes for an
        // empty environment.
        Ok(environment) if environment.is_empty() => {
            let before = stat();
            match read() {
                Ok(environment) if environment.is_empty() => Ok(empty_environ(before, stat())),
                second => environ_outcome(second, marker),
            }
        }
        first => environ_outcome(first, marker),
    }
}

/// Not for an empty read: that one is judged with the state around it (`environ_reading`).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn environ_outcome(read: std::io::Result<Vec<u8>>, marker: &str) -> std::io::Result<Reading> {
    match read {
        Ok(environment) => Ok(
            if environment
                .split(|&byte| byte == 0)
                .any(|entry| is_marker_entry(entry, marker))
            {
                Reading::Carries
            } else {
                Reading::Clear
            },
        ),
        Err(error) if matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ESRCH)) => {
            Ok(Reading::Gone)
        }
        Err(error) if matches!(error.raw_os_error(), Some(libc::EACCES | libc::EPERM)) => {
            Ok(Reading::Unreadable)
        }
        Err(error) => Err(error),
    }
}

/// With SIP on, macOS withholds a code-signing restricted process's environment (XNU, as psutil quotes), and the empty
/// answer looks like an environment that really is empty. So no environment entry is Clear only when the restriction
/// checks before and after a second read both say not restricted.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn procargs_reading(
    read: impl Fn() -> std::io::Result<Vec<u8>>,
    marker: &str,
    restricted: impl Fn() -> bool,
) -> Reading {
    match procargs_entries(read(), marker) {
        Some(reading) => reading,
        // Checked around a second read: an exec swaps the image, and with it the restriction, while the start stays.
        None => {
            let before = restricted();
            match procargs_entries(read(), marker) {
                Some(reading) => reading,
                None if before || restricted() => Reading::Unreadable,
                None => Reading::Clear,
            }
        }
    }
}

/// What one `KERN_PROCARGS2` read tells, or `None` when it holds the shape with no environment entry (that needs the restriction).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn procargs_entries(read: std::io::Result<Vec<u8>>, marker: &str) -> Option<Reading> {
    let Ok(buffer) = read else {
        return Some(Reading::Unreadable);
    };
    // A buffer without the shape is no environment read: XNU reads the argument count, their length and the stack top
    // apart, and an exec in progress may give stale or mismatched parts (`sysctl_procargsx`, bsd/kern/kern_sysctl.c).
    let Some(entries) = environment(&buffer) else {
        return Some(Reading::Unreadable);
    };
    let mut entries = entries.peekable();
    entries.peek()?;
    Some(if entries.any(|entry| is_marker_entry(entry, marker)) {
        Reading::Carries
    } else {
        Reading::Clear
    })
}

/// The kernel reads the environment from the process's memory, and a task without memory reads empty too: one that is
/// ending, and one whose main thread is a zombie while other threads still run user code (and can fork).
/// So an empty read is an empty environment only for a process that runs with its main thread.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn empty_environ(before: std::io::Result<String>, after: std::io::Result<String>) -> Reading {
    match after {
        Ok(stat) => match life_in_stat(&stat) {
            // Mid-exec, a process runs with its main thread while environ reads empty until `env_end` is set
            // (fs/proc/base.c); an unpermitted reader sees `env_end` 0 too (fs/proc/array.c). Only the same set
            // `env_end` in both looks makes an empty read an empty environment: an exec in between moves it.
            Life::Runs => match (
                before.ok().as_deref().and_then(env_end_in_stat),
                env_end_in_stat(&stat),
            ) {
                (Some(before), Some(after)) if before != 0 && before == after => Reading::Clear,
                _ => Reading::Unreadable,
            },
            Life::Ended => Reading::Gone,
            Life::ThreadsRun | Life::Unknown => Reading::Unreadable,
        },
        Err(error) if matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ESRCH)) => {
            Reading::Gone
        }
        Err(_) => Reading::Unreadable,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Confirmed {
    Hold,
    Pass,
    Unverified,
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn confirm(
    second: impl Fn() -> std::io::Result<Vec<u8>>,
    marker: &str,
    stat: impl Fn() -> std::io::Result<String>,
) -> Result<Confirmed, StopFailure> {
    match environ_reading(second, marker, stat) {
        Ok(Reading::Carries) => Ok(Confirmed::Hold),
        Ok(Reading::Clear | Reading::Gone) => Ok(Confirmed::Pass),
        Ok(Reading::Unreadable) => Ok(Confirmed::Unverified),
        Err(error) => Err(StopFailure::CandidateEnvironmentRead {
            error: OsFailure::from_io(error),
        }),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Running {
    Yes,
    Ended,
    Unknown,
}

/// The kernel's record of a process (macOS): `start` in microseconds since the epoch, `user` the real user.
#[derive(Debug, Clone, Copy)]
pub struct Seen {
    pub start: u64,
    pub zombie: bool,
    pub user: libc::uid_t,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub group: libc::pid_t,
}

/// The size of the kernel's record of a process on 64-bit macOS (`struct kinfo_proc`, XNU `bsd/sys/sysctl.h`): 0x288 in the layout
/// cgo generates from the system headers for golang.org/x/sys `KinfoProc` (darwin/amd64 and darwin/arm64 alike).
const KINFO_PROC_SIZE: usize = 648;
/// Offsets in that layout: `kp_proc` (`struct extern_proc`, XNU `bsd/sys/proc.h`) opens with `p_un.__p_starttime`
/// (`struct timeval`: i64 seconds, then i32 microseconds) at 0 and has `p_stat` at 36; `kp_eproc` is at 296, with
/// `e_pcred.p_ruid` at 392 and `e_pgid` at 564.
const KINFO_START_SECONDS: usize = 0;
const KINFO_START_MICROSECONDS: usize = 8;
const KINFO_STAT: usize = 36;
const KINFO_REAL_USER: usize = 392;
const KINFO_GROUP: usize = 564;
/// `SZOMB` (XNU `bsd/sys/proc.h`): the process ended and waits to be reaped.
const SZOMB: u8 = 5;

/// In range only after the record's size was checked (`seen_in_record`).
fn record_bytes<const N: usize>(record: &[u8], at: usize) -> [u8; N] {
    let mut bytes = [0u8; N];
    bytes.copy_from_slice(&record[at..at + N]);
    bytes
}

/// `None` for an empty answer: the process is gone (psutil takes it so).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn seen_in_record(record: &[u8]) -> Result<Option<Seen>, OsFailure> {
    if record.is_empty() {
        return Ok(None);
    }
    if record.len() != KINFO_PROC_SIZE {
        return Err(OsFailure::KernelRecordSize {
            bytes: record.len(),
            expected: KINFO_PROC_SIZE,
        });
    }
    let seconds = i64::from_ne_bytes(record_bytes(record, KINFO_START_SECONDS));
    let microseconds = i32::from_ne_bytes(record_bytes(record, KINFO_START_MICROSECONDS));
    let start = u64::try_from(seconds)
        .ok()
        .zip(u64::try_from(microseconds).ok())
        .filter(|&(_, microseconds)| microseconds < 1_000_000)
        .and_then(|(seconds, microseconds)| {
            seconds
                .checked_mul(1_000_000)
                .and_then(|start| start.checked_add(microseconds))
        })
        .ok_or(OsFailure::KernelRecordStart {
            seconds,
            microseconds,
        })?;
    Ok(Some(Seen {
        start,
        zombie: record[KINFO_STAT] == SZOMB,
        user: u32::from_ne_bytes(record_bytes(record, KINFO_REAL_USER)),
        group: i32::from_ne_bytes(record_bytes(record, KINFO_GROUP)),
    }))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Candidate {
    /// The start read along with the marker.
    Hold {
        start: u64,
    },
    Pass,
    Unverified,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn candidate(
    first: Result<Option<Seen>, OsFailure>,
    user: libc::uid_t,
    since: u64,
    reading: impl FnOnce() -> Reading,
    second: impl FnOnce() -> Result<Option<Seen>, OsFailure>,
) -> Candidate {
    let before = match first {
        Ok(Some(before)) => before,
        Ok(None) => return Candidate::Pass,
        Err(_) => return Candidate::Unverified,
    };
    if before.user != user || before.zombie {
        return Candidate::Pass;
    }
    let reading = reading();
    let same = match second() {
        Ok(None) => return Candidate::Pass,
        Ok(Some(after)) => after.start == before.start,
        // What was read a moment ago cannot be told to be this process's.
        Err(_) => return Candidate::Unverified,
    };
    let after_run = same && before.start >= since;
    match reading {
        Reading::Carries if same => Candidate::Hold {
            start: before.start,
        },
        Reading::Unreadable if after_run => Candidate::Unverified,
        Reading::Carries | Reading::Unreadable | Reading::Clear | Reading::Gone => Candidate::Pass,
    }
}

/// Compared exactly, in microseconds: two processes with one number can start within the same second.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn same_start(recorded: u64, now: u64) -> bool {
    recorded == now
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn running_from<E>(now: Result<Option<Seen>, E>, start: u64) -> Running {
    match now {
        Ok(Some(seen)) if seen.start == start && !seen.zombie => Running::Yes,
        Ok(Some(_) | None) => Running::Ended,
        Err(_) => Running::Unknown,
    }
}

/// The `/proc/<id>/stat` state is the main thread's: a process of several threads (Node.js ended by a signal) shows
/// its main thread as a zombie while its other threads still run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Life {
    Runs,
    /// Its main thread is a zombie while other threads still run (or the thread count cannot be read): it still runs.
    ThreadsRun,
    Ended,
    Unknown,
}

/// `env_end` in a line of `/proc/<id>/stat` (the 51st field, Linux 3.5 and later), or `None` when the line has none.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn env_end_in_stat(stat: &str) -> Option<u64> {
    stat.rsplit_once(") ")?.1.split(' ').nth(48)?.parse().ok()
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn life_in_stat(stat: &str) -> Life {
    let fields = stat
        .rsplit_once(") ")
        .map(|(_, rest)| rest.split(' ').collect::<Vec<_>>())
        .unwrap_or_default();
    let threads = fields.get(17).and_then(|field| field.parse::<u64>().ok());
    match fields.first().copied() {
        None | Some("") => Life::Unknown,
        Some("X") => Life::Ended,
        Some("Z") if threads.is_some_and(|threads| threads <= 1) => Life::Ended,
        Some("Z") => Life::ThreadsRun,
        Some(_) => Life::Runs,
    }
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn running_from_handle(handle: std::io::Result<()>, stat: std::io::Result<String>) -> Running {
    match handle {
        Ok(()) => {}
        Err(error) if error.raw_os_error() == Some(libc::ESRCH) => return Running::Ended,
        Err(_) => return Running::Unknown,
    }
    match stat {
        Ok(stat) => match life_in_stat(&stat) {
            Life::Ended => Running::Ended,
            // The handle says it runs; a state that cannot be read does not say otherwise.
            Life::Runs | Life::ThreadsRun | Life::Unknown => Running::Yes,
        },
        Err(error) if matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ESRCH)) => {
            Running::Ended
        }
        Err(_) => Running::Yes,
    }
}

/// What to look for: this run's marker, and when the run began, in the system's own measure of a start time (Linux: clock ticks
/// after boot; macOS: microseconds since the epoch).
pub struct Search {
    pub marker: String,
    pub since: u64,
}

/// A boot's id, as Linux and macOS both write it (a UUID).
fn boot_id(text: &str) -> Result<String, OsFailure> {
    let shaped = text.len() == 36
        && text.bytes().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        });
    if shaped {
        Ok(text.to_owned())
    } else {
        Err(OsFailure::Malformed)
    }
}

pub trait Holder {
    fn pid(&self) -> libc::pid_t;
}

impl<H: Holder> Holder for std::rc::Rc<H> {
    fn pid(&self) -> libc::pid_t {
        (**self).pid()
    }
}

pub struct Found<H> {
    pub holders: Vec<H>,
    pub unverified: Vec<libc::pid_t>,
}

#[cfg(target_os = "linux")]
fn stat_fields(stat: &str) -> Vec<&str> {
    stat.rsplit_once(") ")
        .map(|(_, rest)| rest.split(' ').collect())
        .unwrap_or_default()
}

#[cfg(target_os = "linux")]
pub use linux::{
    Held, boot, end, ended_within, find, hold, name, signal, start_of_self, still_runs,
};

#[cfg(target_os = "linux")]
mod linux {
    use super::{
        Confirmed, Found, Reading, Running, Search, boot_id, confirm, environ_reading,
        running_from_handle, stat_fields,
    };
    use crate::leftover::{OsFailure, StopFailure, shown_name};
    use std::io;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStringExt;
    use std::time::{Duration, Instant};

    pub struct Held {
        pid: libc::pid_t,
        handle: OwnedFd,
    }

    impl super::Holder for Held {
        fn pid(&self) -> libc::pid_t {
            self.pid
        }
    }

    fn open_handle(pid: libc::pid_t) -> io::Result<OwnedFd> {
        // SAFETY: pidfd_open takes integers and returns a new descriptor, or -1.
        let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the descriptor is new and this process owns it.
        Ok(unsafe { OwnedFd::from_raw_fd(fd as libc::c_int) })
    }

    fn send(handle: &OwnedFd, signal: libc::c_int) -> io::Result<()> {
        // SAFETY: pidfd_send_signal takes the descriptor, the signal, a null siginfo and no flags.
        let sent = unsafe {
            libc::syscall(
                libc::SYS_pidfd_send_signal,
                handle.as_raw_fd(),
                signal,
                std::ptr::null::<libc::siginfo_t>(),
                0,
            )
        };
        if sent == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }

    /// Signal 0 through the handle succeeds for an unreaped zombie too, so `Yes` may be a zombie.
    fn handle_state(handle: &OwnedFd) -> Running {
        match send(handle, 0) {
            Ok(()) => Running::Yes,
            Err(error) if error.raw_os_error() == Some(libc::ESRCH) => Running::Ended,
            Err(_) => Running::Unknown,
        }
    }

    fn gone(error: &io::Error) -> bool {
        matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ESRCH))
    }

    fn unreadable(error: &io::Error) -> bool {
        matches!(error.raw_os_error(), Some(libc::EACCES | libc::EPERM))
    }

    fn environ(pid: libc::pid_t) -> io::Result<Vec<u8>> {
        std::fs::read(format!("/proc/{pid}/environ"))
    }

    fn stat(pid: libc::pid_t) -> io::Result<String> {
        std::fs::read_to_string(format!("/proc/{pid}/stat"))
    }

    /// When this supervisor started (clock ticks after boot).
    pub fn start_of_self() -> Result<u64, OsFailure> {
        let stat = std::fs::read_to_string("/proc/self/stat").map_err(OsFailure::from_io)?;
        stat_fields(&stat)
            .get(19)
            .and_then(|start| start.parse().ok())
            .ok_or(OsFailure::Malformed)
    }

    pub fn boot() -> Result<String, OsFailure> {
        let id = std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
            .map_err(OsFailure::from_io)?;
        boot_id(id.trim())
    }

    /// Of the executable file, or the name the program gave itself when the file cannot be read. Only to show.
    pub fn name(pid: libc::pid_t) -> Option<String> {
        let file = std::fs::read_link(format!("/proc/{pid}/exe")).map(|file| {
            let file = file.into_os_string().into_vec();
            file.strip_suffix(b" (deleted)")
                .map_or(file.clone(), <[u8]>::to_vec)
        });
        let read = file.or_else(|_| std::fs::read(format!("/proc/{pid}/comm")));
        shown_name(&read.ok()?)
    }

    pub fn find(search: &Search) -> Result<Found<Held>, StopFailure> {
        // SAFETY: getpid has no memory effects.
        let me = unsafe { libc::getpid() };
        let mut cgroup: Option<Option<String>> = None;
        let mut found = Found {
            holders: Vec::new(),
            unverified: Vec::new(),
        };
        let entries = std::fs::read_dir("/proc").map_err(|error| StopFailure::ProcessesListed {
            error: OsFailure::from_io(error),
        })?;
        for entry in entries {
            let entry = entry.map_err(|error| StopFailure::ProcessesListed {
                error: OsFailure::from_io(error),
            })?;
            let Some(pid) = entry
                .file_name()
                .to_str()
                .and_then(|name| name.parse::<libc::pid_t>().ok())
            else {
                continue;
            };
            if pid == me {
                continue;
            }
            // A first read only picks the candidates; the read that decides comes after the handle is open.
            match environ_reading(|| environ(pid), &search.marker, || stat(pid)) {
                Ok(Reading::Clear | Reading::Gone) => continue,
                Ok(Reading::Carries) => {}
                Ok(Reading::Unreadable) => {
                    let own = match &cgroup {
                        Some(own) => own.clone(),
                        None => {
                            let own = own_cgroup()?;
                            cgroup = Some(own.clone());
                            own
                        }
                    };
                    let handle = match open_handle(pid) {
                        Ok(handle) => handle,
                        Err(error) if gone(&error) => continue,
                        Err(error) => {
                            return Err(StopFailure::ProcessHandleOpen {
                                pid,
                                error: OsFailure::from_io(error),
                            });
                        }
                    };
                    if may_be_ours(pid, search.since, own.as_deref())?
                        && handle_state(&handle) != Running::Ended
                    {
                        found.unverified.push(pid);
                    }
                    continue;
                }
                Err(error) => {
                    return Err(StopFailure::ProcessEnvironmentRead {
                        pid,
                        error: OsFailure::from_io(error),
                    });
                }
            }
            let handle = match open_handle(pid) {
                Ok(handle) => handle,
                Err(error) if gone(&error) => continue,
                Err(error) => {
                    return Err(StopFailure::ProcessHandleOpen {
                        pid,
                        error: OsFailure::from_io(error),
                    });
                }
            };
            match (
                confirm(|| environ(pid), &search.marker, || stat(pid))?,
                handle_state(&handle),
            ) {
                (Confirmed::Pass, _) | (_, Running::Ended) => {}
                (Confirmed::Hold, Running::Yes) => found.holders.push(Held { pid, handle }),
                (Confirmed::Hold | Confirmed::Unverified, Running::Unknown)
                | (Confirmed::Unverified, Running::Yes) => found.unverified.push(pid),
            }
        }
        Ok(found)
    }

    /// `start` is in clock ticks after boot, as the run's supervisor reported its own start.
    pub fn hold(pid: libc::pid_t, start: u64) -> Result<Option<Held>, StopFailure> {
        let handle = match open_handle(pid) {
            Ok(handle) => handle,
            Err(error) if gone(&error) => return Ok(None),
            Err(error) => {
                return Err(StopFailure::ProcessHandleOpen {
                    pid,
                    error: OsFailure::from_io(error),
                });
            }
        };
        let stat = match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            Ok(stat) => stat,
            Err(error) if gone(&error) => return Ok(None),
            Err(error) => {
                return Err(StopFailure::ProcessStateRead {
                    pid,
                    error: OsFailure::from_io(error),
                });
            }
        };
        let fields = stat_fields(&stat);
        let state = fields.first().copied().unwrap_or("");
        let Some(started) = fields.get(19).and_then(|field| field.parse::<u64>().ok()) else {
            return Err(StopFailure::ProcessStartUnread { pid });
        };
        if started != start || state == "Z" || state == "X" {
            return Ok(None);
        }
        match handle_state(&handle) {
            Running::Yes => Ok(Some(Held { pid, handle })),
            Running::Ended => Ok(None),
            Running::Unknown => Err(StopFailure::ProcessRunsUnknown { pid }),
        }
    }

    pub fn still_runs(held: &Held) -> Running {
        running_from_handle(send(&held.handle, 0), stat(held.pid))
    }

    /// The handle becomes readable when its process ends, also when it is not this process's child (pidfd_open(2)).
    pub fn ended_within(held: &Held, limit: Duration) -> Result<bool, StopFailure> {
        let deadline = Instant::now() + limit;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let mut ended = libc::pollfd {
                fd: held.handle.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            let wait = libc::c_int::try_from(left.as_millis()).unwrap_or(libc::c_int::MAX);
            // SAFETY: one valid pollfd.
            match unsafe { libc::poll(&mut ended, 1, wait) } {
                0 => return Ok(false),
                n if n > 0 => return Ok(true),
                _ => {}
            }
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::EINTR) {
                return Err(StopFailure::RecordedWatched {
                    pid: held.pid,
                    error: OsFailure::from_io(error),
                });
            }
        }
    }

    pub fn end(held: &Held) -> Option<Result<(), StopFailure>> {
        Some(signal(held, libc::SIGKILL))
    }

    #[cfg(test)]
    pub fn reaches(held: &Held) -> bool {
        handle_state(&held.handle) == Running::Yes
    }

    pub fn signal(held: &Held, signal: libc::c_int) -> Result<(), StopFailure> {
        match send(&held.handle, signal) {
            Ok(()) => Ok(()),
            Err(error) if gone(&error) => Ok(()),
            Err(error) => Err(StopFailure::MarkedSignalled {
                pid: held.pid,
                error: OsFailure::from_io(error),
            }),
        }
    }

    /// `None` on a kernel without cgroups; then no cgroup is compared.
    fn own_cgroup() -> Result<Option<String>, StopFailure> {
        match std::fs::read_to_string("/proc/self/cgroup") {
            Ok(cgroup) => Ok(Some(cgroup)),
            Err(error) if error.raw_os_error() == Some(libc::ENOENT) => Ok(None),
            Err(error) => Err(StopFailure::SupervisorCgroupRead {
                error: OsFailure::from_io(error),
            }),
        }
    }

    /// Its status is unreadable only when /proc hides another user's process (hidepid): then it is not ours.
    /// Once it is this user's, what cannot be read about it does not clear it.
    fn may_be_ours(pid: libc::pid_t, since: u64, own: Option<&str>) -> Result<bool, StopFailure> {
        enum Read {
            Text(String),
            Gone,
            Unreadable,
        }
        #[derive(Clone, Copy)]
        enum ProcFile {
            Status,
            Stat,
            Cgroup,
        }
        impl ProcFile {
            fn name(self) -> &'static str {
                match self {
                    ProcFile::Status => "status",
                    ProcFile::Stat => "stat",
                    ProcFile::Cgroup => "cgroup",
                }
            }

            fn failure(self, pid: libc::pid_t, error: OsFailure) -> StopFailure {
                match self {
                    ProcFile::Status => StopFailure::ProcessStatusRead { pid, error },
                    ProcFile::Stat => StopFailure::ProcessStatRead { pid, error },
                    ProcFile::Cgroup => StopFailure::ProcessCgroupRead { pid, error },
                }
            }
        }
        let read = |file: ProcFile| match std::fs::read_to_string(format!(
            "/proc/{pid}/{}",
            file.name()
        )) {
            Ok(text) => Ok(Read::Text(text)),
            Err(error) if gone(&error) => Ok(Read::Gone),
            Err(error) if unreadable(&error) => Ok(Read::Unreadable),
            Err(error) => Err(file.failure(pid, OsFailure::from_io(error))),
        };
        let status = match read(ProcFile::Status)? {
            Read::Text(status) => status,
            Read::Gone | Read::Unreadable => return Ok(false),
        };
        // SAFETY: getuid has no memory effects.
        let me = unsafe { libc::getuid() };
        let uid = status
            .lines()
            .find_map(|line| line.strip_prefix("Uid:"))
            .and_then(|ids| ids.split_whitespace().next())
            .and_then(|real| real.parse::<libc::uid_t>().ok());
        match uid {
            Some(uid) if uid != me => return Ok(false),
            Some(_) => {}
            // A status without a readable user does not clear it.
            None => return Ok(true),
        }
        let stat = match read(ProcFile::Stat)? {
            Read::Text(stat) => stat,
            Read::Gone => return Ok(false),
            Read::Unreadable => return Ok(true),
        };
        let fields = stat_fields(&stat);
        let state = fields.first().copied().unwrap_or("");
        let threads = fields.get(17).and_then(|field| field.parse::<u64>().ok());
        let runs = state != "X" && (state != "Z" || threads.is_none_or(|threads| threads > 1));
        let start = fields.get(19).and_then(|field| field.parse::<u64>().ok());
        if !runs || start.is_some_and(|start| start < since) {
            return Ok(false);
        }
        let Some(own) = own else { return Ok(true) };
        Ok(match read(ProcFile::Cgroup)? {
            Read::Text(cgroup) => cgroup == own,
            Read::Gone => false,
            Read::Unreadable => true,
        })
    }
}

#[cfg(target_os = "macos")]
pub use macos::{
    Held, boot, end, ended_within, find, hold, name, record, signal, start_of_self, still_runs,
};

#[cfg(target_os = "macos")]
mod macos {
    use super::{
        Candidate, Found, KINFO_PROC_SIZE, Running, Search, Seen, boot_id, candidate,
        procargs_reading, running_from, same_start, seen_in_record,
    };
    use crate::leftover::{OsFailure, StopFailure, shown_name};
    use std::io;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::time::{Duration, Instant};

    pub struct Held {
        pid: libc::pid_t,
        start: u64,
    }

    impl super::Holder for Held {
        fn pid(&self) -> libc::pid_t {
            self.pid
        }
    }

    /// Unlike `proc_pidinfo`, `sysctl(KERN_PROC_PID)` answers also for a process refused to this credential
    /// (set-id, another user's), so such a process is told by its start. A longer record fails the call (ENOMEM).
    pub fn record(pid: libc::pid_t) -> Result<Option<Seen>, OsFailure> {
        let mut buffer = vec![0u8; KINFO_PROC_SIZE];
        let mut size = buffer.len();
        let mut mib = [libc::CTL_KERN, libc::KERN_PROC, libc::KERN_PROC_PID, pid];
        // SAFETY: the buffer is valid for `size` bytes.
        if unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                4,
                buffer.as_mut_ptr().cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        } != 0
        {
            return Err(OsFailure::from_io(io::Error::last_os_error()));
        }
        buffer.truncate(size);
        seen_in_record(&buffer)
    }

    unsafe extern "C" {
        /// libSystem's code signing operations (XNU `sys/codesign.h`).
        fn csops(
            pid: libc::pid_t,
            ops: u32,
            useraddr: *mut libc::c_void,
            usersize: libc::size_t,
        ) -> libc::c_int;
    }
    /// `CS_OPS_STATUS` (XNU `sys/codesign.h`): the code signing flags of a process.
    const CS_OPS_STATUS: u32 = 0;
    /// `CS_RESTRICT` (XNU `osfmk/kern/cs_blobs.h`): the process is restricted; its environment is not given to others.
    const CS_RESTRICT: u32 = 0x0000_0800;

    /// A status that cannot be read counts as restricted.
    fn restricted(pid: libc::pid_t) -> bool {
        let mut flags: u32 = 0;
        // SAFETY: the buffer is a u32 of the size given.
        let read = unsafe {
            csops(
                pid,
                CS_OPS_STATUS,
                (&raw mut flags).cast(),
                std::mem::size_of::<u32>(),
            )
        };
        read != 0 || flags & CS_RESTRICT != 0
    }

    /// When this supervisor started (microseconds since the epoch).
    pub fn start_of_self() -> Result<u64, OsFailure> {
        // SAFETY: getpid has no memory effects.
        let me = unsafe { libc::getpid() };
        record(me)?
            .map(|seen| seen.start)
            .ok_or(OsFailure::Malformed)
    }

    /// `kern.bootsessionuuid` (XNU `bsd/kern/kern_sysctl.c`): a new one is made at each boot.
    pub fn boot() -> Result<String, OsFailure> {
        // The id and the byte that ends it.
        let mut buffer = [0u8; 37];
        let mut size = buffer.len();
        // SAFETY: the name ends with a NUL byte and the buffer is valid for `size` bytes.
        if unsafe {
            libc::sysctlbyname(
                c"kern.bootsessionuuid".as_ptr(),
                buffer.as_mut_ptr().cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        } != 0
        {
            return Err(OsFailure::from_io(io::Error::last_os_error()));
        }
        let id = buffer[..size].split(|&byte| byte == 0).next();
        id.and_then(|id| std::str::from_utf8(id).ok())
            .map_or(Err(OsFailure::Malformed), boot_id)
    }

    /// Of the executable file. Only to show.
    pub fn name(pid: libc::pid_t) -> Option<String> {
        let mut path = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        // SAFETY: the buffer is valid for the size given.
        let length =
            unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) };
        shown_name(path.get(..usize::try_from(length).ok()?)?)
    }

    /// `PROC_RUID_ONLY` from XNU's libproc.h (`proc_listpids` type: processes of one real user).
    const PROC_RUID_ONLY: u32 = 5;

    /// Real user: a program this user started keeps it even when it runs set-id.
    fn pids_of(uid: libc::uid_t) -> io::Result<Vec<libc::pid_t>> {
        let size = std::mem::size_of::<libc::pid_t>();
        // SAFETY: a null buffer asks for the size needed.
        let needed = unsafe { libc::proc_listpids(PROC_RUID_ONLY, uid, std::ptr::null_mut(), 0) };
        if needed < 0 {
            return Err(io::Error::last_os_error());
        }
        // Room for processes that start between the two calls.
        let mut pids = vec![0 as libc::pid_t; needed as usize / size + 64];
        let bytes = libc::c_int::try_from(pids.len() * size).unwrap_or(libc::c_int::MAX);
        // SAFETY: the buffer is valid for `bytes`.
        let filled =
            unsafe { libc::proc_listpids(PROC_RUID_ONLY, uid, pids.as_mut_ptr().cast(), bytes) };
        if filled < 0 {
            return Err(io::Error::last_os_error());
        }
        pids.truncate(filled as usize / size);
        Ok(pids)
    }

    fn arguments(pid: libc::pid_t) -> io::Result<Vec<u8>> {
        let mut argmax: libc::c_int = 0;
        let mut size = std::mem::size_of::<libc::c_int>();
        let mut mib = [libc::CTL_KERN, libc::KERN_ARGMAX];
        // SAFETY: the buffers are valid for their sizes.
        if unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                2,
                (&raw mut argmax).cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        } != 0
        {
            return Err(io::Error::last_os_error());
        }
        let mut buffer = vec![0u8; argmax.max(0) as usize];
        let mut size = buffer.len();
        let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
        // SAFETY: the buffer is valid for `size` bytes.
        if unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                3,
                buffer.as_mut_ptr().cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        } != 0
        {
            return Err(io::Error::last_os_error());
        }
        buffer.truncate(size);
        Ok(buffer)
    }

    pub fn find(search: &Search) -> Result<Found<Held>, StopFailure> {
        // SAFETY: getpid and getuid have no memory effects.
        let (me, uid) = unsafe { (libc::getpid(), libc::getuid()) };
        let mut found = Found {
            holders: Vec::new(),
            unverified: Vec::new(),
        };
        let pids = pids_of(uid).map_err(|error| StopFailure::ProcessesListed {
            error: OsFailure::from_io(error),
        })?;
        for pid in pids.into_iter().filter(|&pid| pid > 0 && pid != me) {
            let decided = candidate(
                record(pid),
                uid,
                search.since,
                || procargs_reading(|| arguments(pid), &search.marker, || restricted(pid)),
                || record(pid),
            );
            match decided {
                Candidate::Hold { start } => found.holders.push(Held { pid, start }),
                Candidate::Unverified => found.unverified.push(pid),
                Candidate::Pass => {}
            }
        }
        Ok(found)
    }

    /// `start` is in microseconds since the epoch, as the run's supervisor reported its own start.
    pub fn hold(pid: libc::pid_t, start: u64) -> Result<Option<Held>, StopFailure> {
        let now = record(pid).map_err(|error| StopFailure::MarkedProcessRead { pid, error })?;
        Ok(now
            .filter(|now| !now.zombie && same_start(start, now.start))
            .map(|now| Held {
                pid,
                start: now.start,
            }))
    }

    pub fn still_runs(held: &Held) -> Running {
        running_from(record(held.pid), held.start)
    }

    /// `NOTE_EXIT` tells the end of any process, not only of a child (XNU `bsd/kern/kern_event.c`, `filt_procattach`),
    /// but only of ends after it was asked for, so the process is checked again once it is watched.
    pub fn ended_within(held: &Held, limit: Duration) -> Result<bool, StopFailure> {
        let unwatched = |error| StopFailure::RecordedWatched {
            pid: held.pid,
            error: OsFailure::from_io(error),
        };
        // SAFETY: kqueue returns a new descriptor, or -1.
        let queue = unsafe { libc::kqueue() };
        if queue < 0 {
            return Err(unwatched(io::Error::last_os_error()));
        }
        // SAFETY: the descriptor is new and this process owns it.
        let queue = unsafe { OwnedFd::from_raw_fd(queue) };
        // SAFETY: a zeroed kevent is valid.
        let mut event: libc::kevent = unsafe { std::mem::zeroed() };
        event.ident = held.pid.cast_unsigned() as libc::uintptr_t;
        event.filter = libc::EVFILT_PROC;
        event.flags = libc::EV_ADD | libc::EV_ONESHOT;
        event.fflags = libc::NOTE_EXIT;
        // SAFETY: one valid change, and no room for events, so the call only registers it.
        let watched = unsafe {
            libc::kevent(
                queue.as_raw_fd(),
                &event,
                1,
                std::ptr::null_mut(),
                0,
                std::ptr::null(),
            )
        };
        if watched < 0 {
            let error = io::Error::last_os_error();
            return if error.raw_os_error() == Some(libc::ESRCH) {
                Ok(true)
            } else {
                Err(unwatched(error))
            };
        }
        match still_runs(held) {
            Running::Ended => return Ok(true),
            Running::Yes => {}
            Running::Unknown => return Err(StopFailure::ProcessRunsUnknown { pid: held.pid }),
        }
        let deadline = Instant::now() + limit;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let wait = libc::timespec {
                tv_sec: libc::time_t::try_from(left.as_secs()).unwrap_or(libc::time_t::MAX),
                tv_nsec: libc::c_long::from(left.subsec_nanos()),
            };
            // SAFETY: room for one event, and a valid timespec.
            match unsafe {
                libc::kevent(queue.as_raw_fd(), std::ptr::null(), 0, &mut event, 1, &wait)
            } {
                0 => return Ok(false),
                n if n > 0 => return Ok(true),
                _ => {}
            }
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::EINTR) {
                return Err(unwatched(error));
            }
        }
    }

    /// macOS has no process handle: between a check and a signal the number may go to another program.
    pub fn end(_held: &Held) -> Option<Result<(), StopFailure>> {
        None
    }

    pub fn signal(held: &Held, signal: libc::c_int) -> Result<(), StopFailure> {
        // No process handle on macOS: the start time read right before the signal must be the one read with the marker.
        let now = record(held.pid).map_err(|error| StopFailure::MarkedReadBeforeSignal {
            pid: held.pid,
            error,
        })?;
        if now.is_none_or(|now| now.start != held.start || now.zombie) {
            return Ok(());
        }
        // SAFETY: kill has no memory effects; the number was checked to still be that process just above.
        if unsafe { libc::kill(held.pid, signal) } == 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::ESRCH) {
            return Ok(());
        }
        Err(StopFailure::MarkedSignalled {
            pid: held.pid,
            error: OsFailure::from_io(error),
        })
    }
}

/// The environment entries in a `KERN_PROCARGS2` buffer: after the argument count, the executable path and its padding, and the
/// arguments, up to the first empty entry. A buffer that does not hold that shape gives `None`, not an empty environment.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn environment(buffer: &[u8]) -> Option<impl Iterator<Item = &[u8]>> {
    let count = usize::try_from(i32::from_ne_bytes(buffer.get(..4)?.try_into().ok()?)).ok()?;
    let rest = buffer.get(4..)?;
    let path_end = rest.iter().position(|&byte| byte == 0)?;
    let mut rest = rest.get(path_end..)?;
    while rest.first() == Some(&0) {
        rest = &rest[1..];
    }
    let mut entries = rest.split(|&byte| byte == 0);
    for _ in 0..count {
        entries.next()?;
    }
    Some(entries.take_while(|entry| !entry.is_empty()))
}

#[cfg(test)]
mod tests {
    use super::{
        Candidate, Confirmed, Reading, Running, Seen, boot_id, candidate, confirm, environ_reading,
        environment, is_marker_entry, procargs_reading, running_from, running_from_handle,
        same_start, seen_in_record,
    };
    use crate::leftover::{OsFailure, StopFailure};

    #[test]
    fn a_marker_entry_has_a_marker_name_and_exactly_the_value() {
        let marker = "6f1c2a3e-1111-4222-8333-944455556666";
        assert!(is_marker_entry(
            format!("BABOJUBOT_PROCESS_LEASE={marker}").as_bytes(),
            marker
        ));
        assert!(is_marker_entry(
            format!("BABOJUBOT_PROCESS_LEASE_12={marker}").as_bytes(),
            marker
        ));
        assert!(!is_marker_entry(
            format!("BABOJUBOT_PROCESS_LEASE_={marker}").as_bytes(),
            marker
        ));
        assert!(!is_marker_entry(
            format!("BABOJUBOT_PROCESS_LEASE_X={marker}").as_bytes(),
            marker
        ));
        assert!(!is_marker_entry(
            format!("OTHER={marker}").as_bytes(),
            marker
        ));
        assert!(!is_marker_entry(
            format!("BABOJUBOT_PROCESS_LEASE={marker}x").as_bytes(),
            marker
        ));
        assert!(!is_marker_entry(b"BABOJUBOT_PROCESS_LEASE", marker));
    }

    fn procargs(arguments: &[&str], environment: &[&str]) -> Vec<u8> {
        let mut buffer = (arguments.len() as i32).to_ne_bytes().to_vec();
        buffer.extend_from_slice(b"/bin/tool\0\0\0");
        for entry in arguments.iter().chain(environment) {
            buffer.extend_from_slice(entry.as_bytes());
            buffer.push(0);
        }
        buffer
    }

    #[test]
    fn a_macos_process_without_an_environment_could_not_be_read() {
        let marker = "6f1c2a3e-1111-4222-8333-944455556666";
        let entry = format!("BABOJUBOT_PROCESS_LEASE={marker}");
        let restricted = || true;
        let not_restricted = || false;
        let never_asked = || -> bool { panic!("a process with an environment is not asked about") };
        assert_eq!(
            procargs_reading(|| Ok(procargs(&["tool"], &[&entry])), marker, never_asked),
            Reading::Carries
        );
        assert_eq!(
            procargs_reading(|| Ok(procargs(&["tool"], &["A=1"])), marker, never_asked),
            Reading::Clear
        );
        assert_eq!(
            procargs_reading(|| Ok(procargs(&["tool"], &[])), marker, restricted),
            Reading::Unreadable
        );
        assert_eq!(
            procargs_reading(|| Ok(procargs(&["tool", &entry], &[])), marker, restricted),
            Reading::Unreadable
        );
        assert_eq!(
            procargs_reading(|| Ok(b"\x01".to_vec()), marker, restricted),
            Reading::Unreadable
        );
        assert_eq!(
            procargs_reading(|| Ok(procargs(&["tool"], &[])), marker, not_restricted),
            Reading::Clear
        );
        let never_asked = || -> bool { panic!("a buffer without the shape is not asked about") };
        assert_eq!(
            procargs_reading(|| Ok(b"\x01".to_vec()), marker, never_asked),
            Reading::Unreadable
        );
        let mut short = procargs(&["tool"], &[]);
        short[..4].copy_from_slice(&3i32.to_ne_bytes());
        assert_eq!(
            procargs_reading(|| Ok(short.clone()), marker, never_asked),
            Reading::Unreadable
        );
    }

    #[test]
    fn a_held_program_whose_state_cannot_be_read_has_not_ended() {
        fn error<T>(code: i32) -> std::io::Result<T> {
            Err(std::io::Error::from_raw_os_error(code))
        }
        let seen = |start, zombie| -> std::io::Result<Option<Seen>> {
            Ok(Some(Seen {
                start,
                zombie,
                user: 501,
                group: 9,
            }))
        };
        assert_eq!(running_from(seen(7, false), 7), Running::Yes);
        assert_eq!(running_from(seen(7, true), 7), Running::Ended);
        assert_eq!(running_from(seen(8, false), 7), Running::Ended);
        assert_eq!(
            running_from(Ok::<_, std::io::Error>(None), 7),
            Running::Ended
        );
        assert_eq!(running_from(error(libc::EPERM), 7), Running::Unknown);
        assert_eq!(running_from(error(libc::EACCES), 7), Running::Unknown);
        assert_eq!(running_from(error(libc::EIO), 7), Running::Unknown);
        let stat = |state: &str| {
            Ok(format!(
                "9 (x) {state} 1 9 9 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 5"
            ))
        };
        assert_eq!(running_from_handle(Ok(()), stat("S")), Running::Yes);
        assert_eq!(running_from_handle(Ok(()), stat("Z")), Running::Ended);
        assert_eq!(
            running_from_handle(error(libc::ESRCH), stat("S")),
            Running::Ended
        );
        assert_eq!(
            running_from_handle(error(libc::EPERM), stat("S")),
            Running::Unknown
        );
        assert_eq!(
            running_from_handle(Ok(()), error(libc::EACCES)),
            Running::Yes
        );
        assert_eq!(
            running_from_handle(Ok(()), error(libc::ENOENT)),
            Running::Ended
        );
    }

    #[test]
    fn a_macos_candidate_is_told_by_its_start_and_not_passed_over_when_refused() {
        fn error<T>(code: i32) -> Result<T, OsFailure> {
            Err(OsFailure::Errno(code))
        }
        let seen = |start, zombie, user| {
            Ok(Some(Seen {
                start,
                zombie,
                user,
                group: 9,
            }))
        };
        let decide = |first, since, reading: Reading, second| {
            Some(candidate(first, 501, since, || reading, || second))
        };
        let since = 100;
        let unreadable = Reading::Unreadable;
        assert_eq!(
            decide(
                seen(50, false, 501),
                since,
                unreadable,
                seen(50, false, 501)
            ),
            Some(Candidate::Pass)
        );
        assert_eq!(
            decide(
                seen(150, false, 501),
                since,
                unreadable,
                seen(150, false, 501)
            ),
            Some(Candidate::Unverified)
        );
        assert_eq!(
            decide(error(libc::EPERM), since, unreadable, Ok(None)),
            Some(Candidate::Unverified)
        );
        assert_eq!(
            decide(error(libc::EIO), since, unreadable, Ok(None)),
            Some(Candidate::Unverified)
        );
        assert_eq!(
            decide(
                seen(150, false, 501),
                since,
                Reading::Clear,
                error(libc::EIO)
            ),
            Some(Candidate::Unverified)
        );
        assert_eq!(
            decide(
                seen(50, false, 501),
                since,
                Reading::Carries,
                seen(50, false, 501)
            ),
            Some(Candidate::Hold { start: 50 })
        );
        assert_eq!(
            decide(
                seen(50, false, 501),
                since,
                Reading::Carries,
                seen(60, false, 501)
            ),
            Some(Candidate::Pass)
        );
        assert_eq!(
            decide(seen(150, false, 501), since, Reading::Carries, Ok(None)),
            Some(Candidate::Pass)
        );
        assert_eq!(
            decide(
                seen(150, false, 502),
                since,
                unreadable,
                seen(150, false, 502)
            ),
            Some(Candidate::Pass)
        );
        assert_eq!(
            decide(
                seen(150, true, 501),
                since,
                unreadable,
                seen(150, true, 501)
            ),
            Some(Candidate::Pass)
        );
        assert_eq!(
            decide(Ok(None), since, unreadable, Ok(None)),
            Some(Candidate::Pass)
        );
    }

    #[test]
    fn a_boot_id_is_taken_only_in_its_shape() {
        let id = "6b1f0c1e-3F0A-4c58-9d0e-0123456789ab";
        assert_eq!(boot_id(id), Ok(id.to_owned()));
        for other in [
            "",
            &id[1..],
            &id.replace('-', "0"),
            &id.replace("6b", "6 "),
            &format!("{id}\n"),
        ] {
            assert_eq!(boot_id(other), Err(OsFailure::Malformed), "{other:?}");
        }
    }

    #[test]
    fn the_kernel_record_of_a_process_is_read_only_at_its_size() {
        let record = |stat: u8, usec: i32| {
            let mut buffer = vec![0u8; 648];
            buffer[..8].copy_from_slice(&1_700_000_000i64.to_ne_bytes());
            buffer[8..12].copy_from_slice(&usec.to_ne_bytes());
            buffer[36] = stat;
            buffer[392..396].copy_from_slice(&501u32.to_ne_bytes());
            buffer[564..568].copy_from_slice(&77i32.to_ne_bytes());
            buffer
        };
        let running = seen_in_record(&record(2, 123_456))
            .expect("read")
            .expect("runs");
        assert_eq!(running.start, 1_700_000_000_123_456);
        assert!(!running.zombie);
        assert_eq!(running.user, 501);
        assert_eq!(running.group, 77);
        assert!(
            seen_in_record(&record(5, 0))
                .expect("read")
                .expect("is there")
                .zombie
        );
        assert!(seen_in_record(&[]).expect("read").is_none());
        assert_eq!(
            seen_in_record(&record(2, 0)[..647]).unwrap_err(),
            OsFailure::KernelRecordSize {
                bytes: 647,
                expected: 648,
            }
        );
        assert_eq!(
            seen_in_record(&[record(2, 0), vec![0]].concat()).unwrap_err(),
            OsFailure::KernelRecordSize {
                bytes: 649,
                expected: 648,
            }
        );
        assert_eq!(
            seen_in_record(&record(2, -1)).unwrap_err(),
            OsFailure::KernelRecordStart {
                seconds: 1_700_000_000,
                microseconds: -1,
            }
        );
    }

    #[test]
    fn a_recorded_start_is_compared_exactly() {
        assert!(same_start(1_700_000_000_123_456, 1_700_000_000_123_456));
        assert!(!same_start(1_700_000_000_123_456, 1_700_000_000_654_321));
    }

    #[test]
    fn an_empty_linux_environment_is_judged_by_the_process_state() {
        let marker = "6f1c2a3e-1111-4222-8333-944455556666";
        // A whole stat line (Linux 3.5 and later): after the command name, the state, ..., the thread count (the 18th), ...,
        // `env_end` (the 49th), the exit code.
        let line = |state: &str, threads: u32, env_end: u64| {
            let mut fields = vec!["0".to_owned(); 50];
            fields[0] = state.to_owned();
            fields[17] = threads.to_string();
            fields[19] = "5".to_owned();
            fields[48] = env_end.to_string();
            format!("9 (x) {}", fields.join(" "))
        };
        let set_up = 0x7ffd_1234_5000;
        let stat =
            move |state: &'static str, threads: u32| move || Ok(line(state, threads, set_up));
        let failed = |code| {
            move || -> std::io::Result<String> { Err(std::io::Error::from_raw_os_error(code)) }
        };
        let empty = || Ok(Vec::new());
        let read = |stat| environ_reading(empty, marker, stat).ok();
        assert_eq!(read(stat("Z", 3)), Some(Reading::Unreadable));
        assert_eq!(read(stat("Z", 1)), Some(Reading::Gone));
        assert_eq!(read(stat("X", 1)), Some(Reading::Gone));
        assert_eq!(read(stat("S", 1)), Some(Reading::Clear));
        assert_eq!(read(stat("R", 4)), Some(Reading::Clear));
        assert_eq!(
            environ_reading(empty, marker, move || Ok(line("R", 1, 0))).ok(),
            Some(Reading::Unreadable)
        );
        assert_eq!(
            environ_reading(empty, marker, || Ok(
                "9 (x) S 1 9 9 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 5".to_owned()
            ))
            .ok(),
            Some(Reading::Unreadable)
        );
        assert_eq!(
            environ_reading(empty, marker, failed(libc::ENOENT)).ok(),
            Some(Reading::Gone)
        );
        assert_eq!(
            environ_reading(empty, marker, failed(libc::EACCES)).ok(),
            Some(Reading::Unreadable)
        );
        assert_eq!(
            environ_reading(empty, marker, || Ok("garbage".to_string())).ok(),
            Some(Reading::Unreadable)
        );
        assert_eq!(
            confirm(empty, marker, stat("Z", 3)),
            Ok(Confirmed::Unverified)
        );
        assert_eq!(confirm(empty, marker, stat("Z", 1)), Ok(Confirmed::Pass));
    }

    fn in_order<T: Clone>(
        answers: Vec<T>,
    ) -> (impl Fn() -> T, std::rc::Rc<std::cell::Cell<usize>>) {
        let calls = std::rc::Rc::new(std::cell::Cell::new(0));
        let counted = calls.clone();
        let answer = move || {
            let call = counted.get();
            counted.set(call + 1);
            answers
                .get(call)
                .cloned()
                .unwrap_or_else(|| panic!("asked {} times", call + 1))
        };
        (answer, calls)
    }

    #[test]
    fn an_empty_linux_environment_is_judged_by_the_state_around_the_read() {
        let marker = "6f1c2a3e-1111-4222-8333-944455556666";
        let line = |env_end: u64| -> std::io::Result<String> {
            let mut fields = vec!["0".to_owned(); 50];
            fields[0] = "S".to_owned();
            fields[17] = "1".to_owned();
            fields[48] = env_end.to_string();
            Ok(format!("9 (x) {}", fields.join(" ")))
        };
        let empty = Vec::new;
        let marked = || format!("BABOJUBOT_PROCESS_LEASE={marker}\0").into_bytes();
        let (a, b) = (0x7ffd_1234_5000, 0x7ffc_9876_5000);
        let judge = |reads: Vec<Vec<u8>>, stats: Vec<u64>| {
            let (read, read_calls) = in_order(reads);
            let (stat, stat_calls) = in_order(stats);
            let reading = environ_reading(|| Ok(read()), marker, || line(stat())).ok();
            (reading, read_calls.get(), stat_calls.get())
        };
        assert_eq!(
            judge(vec![empty(), empty()], vec![a, a]),
            (Some(Reading::Clear), 2, 2)
        );
        assert_eq!(
            judge(vec![empty(), empty()], vec![a, b]).0,
            Some(Reading::Unreadable)
        );
        assert_eq!(
            judge(vec![empty(), empty()], vec![a, 0]).0,
            Some(Reading::Unreadable)
        );
        assert_eq!(
            judge(vec![empty(), empty()], vec![0, a]).0,
            Some(Reading::Unreadable)
        );
        assert_eq!(
            judge(vec![empty(), marked()], vec![a]).0,
            Some(Reading::Carries)
        );
        let (read, _) = in_order(vec![Vec::new(), Vec::new()]);
        let (stat, _) = in_order(vec![a, b]);
        assert_eq!(
            confirm(|| Ok(read()), marker, || line(stat())),
            Ok(Confirmed::Unverified)
        );
    }

    #[test]
    fn a_macos_empty_environment_is_judged_by_the_restriction_around_the_read() {
        let marker = "6f1c2a3e-1111-4222-8333-944455556666";
        let entry = format!("BABOJUBOT_PROCESS_LEASE={marker}");
        let judge = |buffers: Vec<Vec<u8>>, restrictions: Vec<bool>| {
            let (read, read_calls) = in_order(buffers);
            let (restricted, checks) = in_order(restrictions);
            let reading = procargs_reading(|| Ok(read()), marker, restricted);
            (reading, read_calls.get(), checks.get())
        };
        let none = || procargs(&["tool"], &[]);
        assert_eq!(
            judge(vec![none(), none()], vec![false, false]),
            (Reading::Clear, 2, 2)
        );
        assert_eq!(
            judge(vec![none(), none()], vec![false, true]).0,
            Reading::Unreadable
        );
        assert_eq!(
            judge(vec![none(), none()], vec![true, false]).0,
            Reading::Unreadable
        );
        assert_eq!(
            judge(vec![none(), procargs(&["tool"], &[&entry])], vec![false]).0,
            Reading::Carries
        );
    }

    #[test]
    fn the_read_after_the_handle_decides_and_a_failure_is_not_a_pass() {
        let marker = "6f1c2a3e-1111-4222-8333-944455556666";
        let error = |code| Err(std::io::Error::from_raw_os_error(code));
        let marked = format!("A=1\0BABOJUBOT_PROCESS_LEASE={marker}\0").into_bytes();
        let never =
            || -> std::io::Result<String> { panic!("a read that is not empty needs no state") };
        assert_eq!(
            confirm(|| Ok(marked.clone()), marker, never),
            Ok(Confirmed::Hold)
        );
        assert_eq!(
            confirm(|| Ok(b"A=1\0".to_vec()), marker, never),
            Ok(Confirmed::Pass)
        );
        assert_eq!(
            confirm(|| error(libc::ENOENT), marker, never),
            Ok(Confirmed::Pass)
        );
        assert_eq!(
            confirm(|| error(libc::ESRCH), marker, never),
            Ok(Confirmed::Pass)
        );
        assert_eq!(
            confirm(|| error(libc::EACCES), marker, never),
            Ok(Confirmed::Unverified)
        );
        assert_eq!(
            confirm(|| error(libc::EPERM), marker, never),
            Ok(Confirmed::Unverified)
        );
        assert_eq!(
            confirm(|| error(libc::EIO), marker, never),
            Err(StopFailure::CandidateEnvironmentRead {
                error: OsFailure::Errno(libc::EIO),
            })
        );
    }

    #[test]
    fn the_environment_starts_after_the_arguments() {
        let mut buffer = 2i32.to_ne_bytes().to_vec();
        buffer.extend_from_slice(
            b"/bin/tool\0\0\0tool\0BABOJUBOT_PROCESS_LEASE=in-an-argument\0A=1\0B=2\0\0junk\0",
        );
        let entries: Vec<&[u8]> = environment(&buffer).expect("the shape holds").collect();
        assert_eq!(entries, vec![&b"A=1"[..], &b"B=2"[..]]);
        assert!(environment(b"\x01").is_none());
    }
}

/// Returns once the child has ended, without reaping it (`WNOWAIT`). `waitid` has no limit of its own, so it blocks on
/// another thread and this one reports a child that does not end.
#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
fn ended_unreaped(child: &std::process::Child) {
    let pid = child.id();
    let limit = std::time::Duration::from_secs(10);
    let (tell, told) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        // SAFETY: a zeroed siginfo_t is valid; waitid fills it.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let flags = libc::WEXITED | libc::WNOWAIT;
        // SAFETY: info outlives the call, and the id is of this process's own child, reaped only after this returns.
        let waited = unsafe { libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, flags) };
        // A caller that already reported the limit no longer listens.
        let _ = tell.send(match waited {
            0 => Ok(()),
            _ => Err(std::io::Error::last_os_error()),
        });
    });
    match told.recv_timeout(limit) {
        Ok(waited) => waited.unwrap_or_else(|error| panic!("waiting for child {pid}: {error}")),
        Err(error) => panic!("child {pid} did not end within {limit:?}: {error}"),
    }
}

/// The system's own answers have the shapes this module takes them for.
#[cfg(test)]
mod system_tests {
    use super::{ended_within, hold};
    use std::process::Command;
    use std::time::Duration;

    #[cfg(target_os = "linux")]
    fn start_of(pid: libc::pid_t) -> u64 {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
        super::stat_fields(&stat)[19].parse().unwrap()
    }

    #[cfg(target_os = "macos")]
    fn start_of(pid: libc::pid_t) -> u64 {
        super::record(pid).unwrap().expect("it runs").start
    }

    #[test]
    fn a_held_process_is_told_to_have_ended_only_once_it_has() {
        let mut child = Command::new("/bin/sleep").arg("60").spawn().unwrap();
        let pid = child.id().cast_signed();
        let start = start_of(pid);
        let held = hold(pid, start).unwrap().expect("it runs");
        assert_eq!(ended_within(&held, Duration::from_millis(50)), Ok(false));
        let watching = std::thread::spawn(move || ended_within(&held, Duration::from_secs(10)));
        child.kill().unwrap();
        assert_eq!(watching.join().unwrap(), Ok(true));
        child.wait().unwrap();
        assert!(hold(pid, start).unwrap().is_none());
    }

    #[test]
    fn this_boot_and_this_program_s_name_and_start_are_read() {
        // SAFETY: getpid has no memory effects.
        let me = unsafe { libc::getpid() };
        let program = std::env::current_exe().expect("this program's file");
        let expected = crate::leftover::shown_name(program.as_os_str().as_encoded_bytes());
        assert!(expected.is_some());
        assert_eq!(super::name(me), expected);
        assert_eq!(super::boot().map(|id| id.len()), Ok(36));
        assert_eq!(super::boot(), super::boot());
        assert!(super::start_of_self().is_ok_and(|start| start > 0));
    }
}

#[cfg(all(test, target_os = "macos"))]
mod macos_tests {
    use super::ended_unreaped;
    use super::macos::record;

    #[test]
    fn the_record_of_this_process_is_read_at_the_right_places() {
        // SAFETY: getpid, getuid and getpgrp have no memory effects.
        let (me, uid, group) = unsafe { (libc::getpid(), libc::getuid(), libc::getpgrp()) };
        let seen = record(me).expect("read").expect("this process runs");
        assert_eq!(seen.user, uid);
        assert_eq!(seen.group, group);
        assert!(!seen.zombie);
        // SAFETY: a zeroed proc_bsdinfo is valid; proc_pidinfo fills at most its size.
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        // SAFETY: the buffer is valid for `size` bytes.
        let filled = unsafe {
            libc::proc_pidinfo(me, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size)
        };
        assert_eq!(filled, size);
        assert_eq!(
            seen.start,
            info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec
        );
    }

    /// launchd belongs to root, so its information is refused to this user's processes; its record still gives its start.
    #[test]
    fn a_process_of_another_user_has_its_record() {
        let launchd = record(1).expect("read").expect("launchd runs");
        assert_eq!(launchd.user, 0);
        assert!(launchd.start > 0);
    }

    #[test]
    fn an_ended_child_is_a_zombie_and_then_has_no_record() {
        let mut child = std::process::Command::new("/usr/bin/true")
            .spawn()
            .expect("true starts");
        let pid = child.id() as libc::pid_t;
        ended_unreaped(&child);
        assert!(record(pid).expect("read").expect("not reaped").zombie);
        child.wait().expect("the child is reaped");
        assert!(record(pid).expect("read").is_none());
    }
}

#[cfg(all(test, target_os = "linux"))]
mod linux_tests {
    use super::linux::reaches;
    use super::{
        Holder, Running, Search, ended_unreaped, find, hold, signal, stat_fields, still_runs,
    };
    use std::process::{Child, Command, Stdio};

    /// A program that carries `name=marker`, handed over once its own code wrote a line: right after spawn the
    /// kernel may not have placed its environment yet. `read` is a shell builtin, so no further process carries it.
    fn running_with(name: &str, marker: &str) -> Child {
        let mut child = Command::new("sh")
            .args(["-c", "echo ready; read line"])
            .env(name, marker)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("sh runs");
        let mut ready = String::new();
        std::io::BufRead::read_line(
            &mut std::io::BufReader::new(child.stdout.take().expect("piped")),
            &mut ready,
        )
        .expect("sh writes its line");
        assert_eq!(ready, "ready\n");
        child
    }

    #[test]
    fn a_marked_program_is_found_and_held_to_that_very_process() {
        let marker = format!(
            "test-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
        );
        let mut marked = running_with("BABOJUBOT_PROCESS_LEASE_3", &marker);
        let mut other = Command::new("sleep").arg("30").spawn().expect("sleep runs");
        let search = Search {
            marker: marker.clone(),
            since: u64::MAX,
        };
        let found = find(&search).expect("the processes can be searched");
        let pids: Vec<_> = found.holders.iter().map(Holder::pid).collect();
        assert_eq!(pids, vec![marked.id() as libc::pid_t]);
        // The program ends and is reaped: its number is free for another process, but the handle stays on the ended one.
        assert!(reaches(&found.holders[0]));
        marked.kill().expect("sh can be killed");
        marked.wait().expect("sh is reaped");
        assert!(!reaches(&found.holders[0]));
        assert_eq!(signal(&found.holders[0], libc::SIGKILL), Ok(()));
        assert!(
            find(&search)
                .expect("the processes can be searched")
                .holders
                .is_empty()
        );
        other.kill().expect("sleep can be killed");
        other.wait().expect("sleep is reaped");
    }

    #[test]
    fn the_recorded_process_is_held_only_while_it_is_the_one_that_started_then() {
        let mut child = Command::new("sleep").arg("30").spawn().expect("sleep runs");
        let pid = child.id() as libc::pid_t;
        let stat =
            std::fs::read_to_string(format!("/proc/{pid}/stat")).expect("its state can be read");
        let start: u64 = stat_fields(&stat)[19]
            .parse()
            .expect("its start is a number");
        assert!(hold(pid, start + 1).expect("it can be looked at").is_none());
        let held = hold(pid, start)
            .expect("it can be looked at")
            .expect("it is that process");
        assert_eq!(held.pid(), pid);
        assert_eq!(signal(&held, libc::SIGKILL), Ok(()));
        child.wait().expect("sh is reaped");
        assert!(hold(pid, start).expect("it can be looked at").is_none());
    }

    #[test]
    fn a_held_program_runs_until_it_has_ended() {
        let marker = format!(
            "runs-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
        );
        let mut child = running_with("BABOJUBOT_PROCESS_LEASE", &marker);
        let found = find(&Search {
            marker: marker.clone(),
            since: u64::MAX,
        })
        .expect("the processes can be searched");
        let held = &found.holders[0];
        assert_eq!(still_runs(held), Running::Yes);
        assert_eq!(signal(held, libc::SIGKILL), Ok(()));
        // Ended but not reaped yet (a zombie of one thread): it no longer runs, though its number is still taken.
        ended_unreaped(&child);
        assert_eq!(still_runs(held), Running::Ended);
        child.wait().expect("sh is reaped");
        assert_eq!(still_runs(held), Running::Ended);
    }
}
