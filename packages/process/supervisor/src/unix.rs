use crate::attempt;
use crate::leftover::{
    Cause, Ended, LeftProgram, Leftover, OsFailure, PROGRAMS_LISTED, Place, ProgramsLeft,
    StopFailure, StopResult, after_failures, end_messages,
};
use crate::marked::{self, Holder};
use crate::protocol::{self, Channel, Exit, First, Read, Termination, Tree, Witness};
use crate::recorded::{self, Recorded};
use std::ffi::OsString;
use std::fs::File;
use std::io;
use std::os::fd::{AsFd, AsRawFd};
use std::os::unix::fs::FileTypeExt;
use std::os::unix::process::CommandExt;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const CONTROL: libc::c_int = 3;

fn errno() -> libc::c_int {
    io::Error::last_os_error().raw_os_error().unwrap_or(0)
}

static TERMINATE: AtomicBool = AtomicBool::new(false);

extern "C" fn on_signal(_: libc::c_int) {
    TERMINATE.store(true, Ordering::SeqCst);
}

struct Signals;

impl Termination for Signals {
    fn requested(&self) -> bool {
        TERMINATE.load(Ordering::SeqCst)
    }
}

/// The program gets the default handling back when it starts (exec resets caught signals).
fn catch_termination() -> io::Result<()> {
    for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
        // SAFETY: a zeroed sigaction is valid, and the handler only stores to an atomic.
        unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            action.sa_sigaction = on_signal as *const () as libc::sighandler_t;
            libc::sigemptyset(&mut action.sa_mask);
            if libc::sigaction(signal, &action, std::ptr::null_mut()) != 0 {
                return Err(io::Error::last_os_error());
            }
        }
    }
    Ok(())
}

struct Control {
    fd: libc::c_int,
    failed: Option<OsFailure>,
}

/// The server's end closes the channel, or resets it when messages to the server were still unread.
fn server_gone(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(libc::EPIPE | libc::ECONNRESET))
}

impl Control {
    fn on(fd: libc::c_int) -> Self {
        Self { fd, failed: None }
    }

    fn broke(&mut self, error: io::Error) -> Read {
        if server_gone(&error) {
            return Read::Closed;
        }
        let failure = OsFailure::from_io(error);
        self.failed = Some(failure.clone());
        Read::Failed(failure)
    }

    /// The program must not hold the channel: the channel's end is how the supervisor learns that the server is gone.
    fn open() -> Result<Self, &'static str> {
        // SAFETY: fcntl on a descriptor number has no memory effects.
        let flags = unsafe { libc::fcntl(CONTROL, libc::F_GETFD) };
        if flags < 0 {
            return Err("the supervisor was not given a control channel");
        }
        // SAFETY: as above.
        let kept = unsafe {
            libc::fcntl(CONTROL, libc::F_SETFD, flags | libc::FD_CLOEXEC) == 0
                && libc::fcntl(CONTROL, libc::F_GETFD) & libc::FD_CLOEXEC != 0
        };
        if !kept {
            return Err("the control channel could not be kept from the program");
        }
        Ok(Self::on(CONTROL))
    }
}

impl Channel for Control {
    fn read(&mut self, wait: Duration) -> Read {
        if let Some(failure) = &self.failed {
            return Read::Failed(failure.clone());
        }
        let mut ready = libc::pollfd {
            fd: self.fd,
            events: libc::POLLIN,
            revents: 0,
        };
        let wait = libc::c_int::try_from(wait.as_millis()).unwrap_or(libc::c_int::MAX);
        // SAFETY: one valid pollfd.
        match unsafe { libc::poll(&mut ready, 1, wait) } {
            0 => return Read::Nothing,
            n if n < 0 => {
                let error = io::Error::last_os_error();
                return if error.raw_os_error() == Some(libc::EINTR) {
                    Read::Nothing
                } else {
                    self.broke(error)
                };
            }
            _ => {}
        }
        let mut buffer = [0u8; 4096];
        // SAFETY: the buffer is valid for its length.
        let read = unsafe { libc::read(self.fd, buffer.as_mut_ptr().cast(), buffer.len()) };
        match usize::try_from(read) {
            Ok(0) => Read::Closed,
            Ok(n) => Read::Bytes(buffer[..n].to_vec()),
            Err(_) => {
                let error = io::Error::last_os_error();
                if matches!(error.raw_os_error(), Some(libc::EINTR | libc::EAGAIN)) {
                    Read::Nothing
                } else {
                    self.broke(error)
                }
            }
        }
    }

    fn failure(&self) -> Option<&OsFailure> {
        self.failed.as_ref()
    }

    fn write_message(&mut self, message: &str) {
        let bytes = protocol::frame(message);
        let mut written = 0;
        while written < bytes.len() {
            // SAFETY: the range is inside the buffer.
            let n = unsafe {
                libc::write(
                    self.fd,
                    bytes[written..].as_ptr().cast(),
                    bytes.len() - written,
                )
            };
            let error = match usize::try_from(n) {
                Ok(0) => io::ErrorKind::WriteZero.into(),
                Ok(n) => {
                    written += n;
                    continue;
                }
                Err(_) => io::Error::last_os_error(),
            };
            match error.raw_os_error() {
                Some(libc::EINTR) => {}
                Some(libc::EAGAIN) => {
                    let mut ready = libc::pollfd {
                        fd: self.fd,
                        events: libc::POLLOUT,
                        revents: 0,
                    };
                    // SAFETY: one valid pollfd.
                    unsafe { libc::poll(&mut ready, 1, 100) };
                }
                _ => {
                    self.broke(error);
                    return;
                }
            }
        }
    }
}

fn errno_name(code: Option<i32>) -> &'static str {
    match code {
        Some(libc::ENOENT) => "ENOENT",
        Some(libc::EACCES) => "EACCES",
        Some(libc::EPERM) => "EPERM",
        Some(libc::ENOEXEC) => "ENOEXEC",
        Some(libc::ENOTDIR) => "ENOTDIR",
        Some(libc::EISDIR) => "EISDIR",
        Some(libc::ELOOP) => "ELOOP",
        Some(libc::ENAMETOOLONG) => "ENAMETOOLONG",
        Some(libc::E2BIG) => "E2BIG",
        Some(libc::ETXTBSY) => "ETXTBSY",
        Some(libc::ENOMEM) => "ENOMEM",
        Some(libc::EAGAIN) => "EAGAIN",
        _ => "UNKNOWN",
    }
}

fn signal_name(signal: libc::c_int) -> &'static str {
    match signal {
        libc::SIGHUP => "SIGHUP",
        libc::SIGINT => "SIGINT",
        libc::SIGQUIT => "SIGQUIT",
        libc::SIGILL => "SIGILL",
        libc::SIGTRAP => "SIGTRAP",
        libc::SIGABRT => "SIGABRT",
        libc::SIGBUS => "SIGBUS",
        libc::SIGFPE => "SIGFPE",
        libc::SIGKILL => "SIGKILL",
        libc::SIGUSR1 => "SIGUSR1",
        libc::SIGSEGV => "SIGSEGV",
        libc::SIGUSR2 => "SIGUSR2",
        libc::SIGPIPE => "SIGPIPE",
        libc::SIGALRM => "SIGALRM",
        libc::SIGTERM => "SIGTERM",
        libc::SIGXCPU => "SIGXCPU",
        libc::SIGXFSZ => "SIGXFSZ",
        libc::SIGVTALRM => "SIGVTALRM",
        libc::SIGPROF => "SIGPROF",
        libc::SIGSYS => "SIGSYS",
        _ => "SIGUNKNOWN",
    }
}

fn exit_of(code: libc::c_int, status: libc::c_int) -> Option<Exit> {
    match code {
        libc::CLD_EXITED => Some(Exit::Code(status)),
        libc::CLD_KILLED | libc::CLD_DUMPED => Some(Exit::Signal(signal_name(status))),
        _ => None,
    }
}

struct Leader {
    pid: libc::pid_t,
    first: First,
    marked: Marked,
}

/// A program stays held until what holds it says it ended: a dying process shows no environment, so a look may miss it.
struct Marked<H = marked::Held> {
    search: Option<marked::Search>,
    seen: std::cell::RefCell<Vec<std::rc::Rc<H>>>,
}

impl<H: Holder> Default for Marked<H> {
    fn default() -> Self {
        Marked::new(None)
    }
}

impl<H: Holder> Marked<H> {
    fn new(search: Option<marked::Search>) -> Self {
        Marked::holding(search, None)
    }

    fn holding(search: Option<marked::Search>, held: Option<H>) -> Self {
        Marked {
            search,
            seen: std::cell::RefCell::new(held.into_iter().map(std::rc::Rc::new).collect()),
        }
    }

    fn keep(
        &self,
        found: marked::Found<H>,
        runs: impl Fn(&H) -> marked::Running,
    ) -> marked::Found<std::rc::Rc<H>> {
        let mut holders: Vec<std::rc::Rc<H>> =
            found.holders.into_iter().map(std::rc::Rc::new).collect();
        let mut unverified = found.unverified;
        let mut untold = Vec::new();
        for held in self.seen.borrow_mut().drain(..) {
            if holders.iter().any(|each| each.pid() == held.pid()) {
                continue;
            }
            match runs(&held) {
                marked::Running::Yes => holders.push(held),
                marked::Running::Ended => {}
                marked::Running::Unknown => {
                    if !unverified.contains(&held.pid()) {
                        unverified.push(held.pid());
                    }
                    untold.push(held);
                }
            }
        }
        *self.seen.borrow_mut() = holders.iter().cloned().chain(untold).collect();
        marked::Found {
            holders,
            unverified,
        }
    }
}

impl Leader {
    /// Does not reap (`WNOWAIT`), so the id stays taken.
    /// Stopped or continued states, which Darwin can report, are not an end.
    fn peek(&self) -> Result<Option<Exit>, libc::c_int> {
        // SAFETY: a zeroed siginfo_t is valid; waitid fills it.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let flags = libc::WEXITED | libc::WNOHANG | libc::WNOWAIT;
        // SAFETY: valid pointer to the siginfo_t above.
        if unsafe { libc::waitid(libc::P_PID, self.pid as libc::id_t, &mut info, flags) } != 0 {
            return Err(errno());
        }
        // SAFETY: waitid filled the fields for a child state change, or left them zero when none.
        let (pid, status) = unsafe { (info.si_pid(), info.si_status()) };
        if pid != self.pid {
            return Ok(None);
        }
        Ok(exit_of(info.si_code, status))
    }

    fn kill(&self) -> Result<(), StopFailure> {
        // SAFETY: kill has no memory effects; the id is the unreaped program's.
        if unsafe { libc::kill(self.pid, libc::SIGKILL) } != 0 {
            return Err(StopFailure::ProgramSignalled { errno: errno() });
        }
        Ok(())
    }

    /// Only after the last group signal. A program that left its group is ended here, while its id is still ours.
    fn reap(
        &self,
        deadline: Instant,
        failures: &mut attempt::Failures<StopFailure>,
    ) -> Result<Exit, Cause> {
        let unread = |errno| Cause::ProgramEndUnread(Some(errno));
        if self.peek().map_err(unread)?.is_none() {
            if let Err(refused) = self.kill() {
                failures.add(refused);
            }
            while self.peek().map_err(unread)?.is_none() {
                if Instant::now() >= deadline {
                    return Err(Cause::ProgramNotEnded);
                }
                attempt::pause(deadline);
            }
        }
        let mut status = 0;
        loop {
            // SAFETY: valid pointer to status.
            let reaped = unsafe { libc::waitpid(self.pid, &mut status, 0) };
            if reaped == self.pid {
                break;
            }
            if reaped < 0 && errno() == libc::EINTR {
                continue;
            }
            return Err(unread(errno()));
        }
        Ok(if libc::WIFSIGNALED(status) {
            Exit::Signal(signal_name(libc::WTERMSIG(status)))
        } else {
            Exit::Code(libc::WEXITSTATUS(status))
        })
    }
}

trait Reach {
    type Held: Holder;
    fn group_live(&self) -> Result<Vec<libc::pid_t>, StopFailure>;
    fn orphans(&self) -> Result<Vec<libc::pid_t>, StopFailure>;
    /// Leaves out the group's members, which the group signals and count already cover.
    fn marked(&self) -> Result<marked::Found<Self::Held>, StopFailure>;
    fn signal_group(&self, signal: libc::c_int) -> Result<(), StopFailure>;
    fn signal_orphan(&self, orphan: libc::pid_t, signal: libc::c_int) -> Result<(), StopFailure>;
    fn name(&self, pid: libc::pid_t) -> Option<String>;
}

fn marked_outside(
    search: Option<&marked::Search>,
    group: Option<libc::pid_t>,
) -> Result<marked::Found<marked::Held>, StopFailure> {
    let Some(search) = search else {
        return Ok(marked::Found {
            holders: Vec::new(),
            unverified: Vec::new(),
        });
    };
    let mut found = marked::find(search)?;
    if let Some(group) = group {
        // SAFETY: getpgid has no memory effects.
        found
            .holders
            .retain(|held| unsafe { libc::getpgid(held.pid()) } != group);
    }
    Ok(found)
}

impl Reach for Leader {
    type Held = std::rc::Rc<marked::Held>;

    fn marked(&self) -> Result<marked::Found<Self::Held>, StopFailure> {
        Ok(self.marked.keep(
            marked_outside(self.marked.search.as_ref(), Some(self.pid))?,
            marked::still_runs,
        ))
    }

    fn name(&self, pid: libc::pid_t) -> Option<String> {
        marked::name(pid)
    }

    fn group_live(&self) -> Result<Vec<libc::pid_t>, StopFailure> {
        live_group_members(self.pid).map_err(|error| StopFailure::ProcessGroupListed { error })
    }

    fn orphans(&self) -> Result<Vec<libc::pid_t>, StopFailure> {
        orphans_outside(self.pid)
    }

    fn signal_group(&self, signal: libc::c_int) -> Result<(), StopFailure> {
        // SAFETY: killpg has no memory effects. The group id is the unreaped leader's id, so it is still this tree's group.
        if unsafe { libc::killpg(self.pid, signal) } == 0 {
            return Ok(());
        }
        let code = errno();
        match code {
            libc::ESRCH => Ok(()),
            // Darwin answers EPERM when the group's only members are zombies (the unreaped program): nothing is left to signal.
            libc::EPERM if live_group_members(self.pid).is_ok_and(|live| live.is_empty()) => Ok(()),
            _ => Err(StopFailure::ProcessGroupSignalled { errno: code }),
        }
    }

    fn signal_orphan(&self, orphan: libc::pid_t, signal: libc::c_int) -> Result<(), StopFailure> {
        // SAFETY: kill has no memory effects. The orphan is this supervisor's unreaped child, so its id is still that process's.
        if unsafe { libc::kill(orphan, signal) } != 0 {
            let code = errno();
            if code != libc::ESRCH {
                return Err(StopFailure::OrphanSignalled {
                    pid: orphan,
                    errno: code,
                });
            }
        }
        Ok(())
    }
}

/// What a run left when its supervisor is gone: only the marker reaches it.
struct Stray {
    marked: Marked,
}

impl Reach for Stray {
    type Held = std::rc::Rc<marked::Held>;

    fn name(&self, pid: libc::pid_t) -> Option<String> {
        marked::name(pid)
    }

    fn group_live(&self) -> Result<Vec<libc::pid_t>, StopFailure> {
        Ok(Vec::new())
    }

    fn orphans(&self) -> Result<Vec<libc::pid_t>, StopFailure> {
        Ok(Vec::new())
    }

    fn marked(&self) -> Result<marked::Found<Self::Held>, StopFailure> {
        Ok(self.marked.keep(
            marked_outside(self.marked.search.as_ref(), None)?,
            marked::still_runs,
        ))
    }

    fn signal_group(&self, _signal: libc::c_int) -> Result<(), StopFailure> {
        Ok(())
    }

    fn signal_orphan(&self, _orphan: libc::pid_t, _signal: libc::c_int) -> Result<(), StopFailure> {
        Ok(())
    }
}

/// The tree's programs that still run, and those that may be the tree's but could not be checked.
struct Living {
    group: Vec<libc::pid_t>,
    outside: Vec<libc::pid_t>,
    unchecked: Vec<libc::pid_t>,
}

impl Living {
    fn named(self, reach: &impl Reach) -> ProgramsLeft {
        let at = |place, pids: &[libc::pid_t]| -> Vec<(Place, libc::pid_t)> {
            pids.iter().map(|&pid| (place, pid)).collect()
        };
        let programs = [
            at(Place::Group, &self.group),
            at(Place::Outside, &self.outside),
        ];
        ProgramsLeft {
            listed: programs
                .concat()
                .into_iter()
                .take(PROGRAMS_LISTED)
                .map(|(place, pid)| LeftProgram {
                    place,
                    pid,
                    name: reach.name(pid),
                })
                .collect(),
            group: self.group.len(),
            outside: self.outside.len(),
            unchecked: self.unchecked.len(),
        }
    }
}

/// `None` when no program that a signal of this supervisor can end still runs. The rest is left to `settle`.
fn living(reach: &impl Reach) -> Result<Option<Living>, StopFailure> {
    let mut outside = reach.orphans()?;
    let marked = reach.marked()?;
    let reached = !outside.is_empty() || marked.holders.iter().any(|held| held.handle().is_some());
    for held in &marked.holders {
        if !outside.contains(&held.pid()) {
            outside.push(held.pid());
        }
    }
    let group = reach.group_live()?;
    if group.is_empty() && !reached {
        return Ok(None);
    }
    let unchecked = marked
        .unverified
        .into_iter()
        .filter(|pid| !group.contains(pid) && !outside.contains(pid))
        .collect();
    Ok(Some(Living {
        group,
        outside,
        unchecked,
    }))
}

fn all_groups(
    results: impl IntoIterator<Item = Result<(), Vec<StopFailure>>>,
) -> Result<(), Vec<StopFailure>> {
    let failures: Vec<StopFailure> = results
        .into_iter()
        .filter_map(Result::err)
        .flatten()
        .collect();
    if failures.is_empty() {
        Ok(())
    } else {
        Err(failures)
    }
}

fn signal_tree(reach: &impl Reach, signal: libc::c_int) -> Result<(), Vec<StopFailure>> {
    all_groups([
        reach.signal_group(signal).map_err(|failure| vec![failure]),
        signal_orphans(reach, signal),
        signal_marked(reach, signal),
    ])
}

fn signal_marked(reach: &impl Reach, signal: libc::c_int) -> Result<(), Vec<StopFailure>> {
    let found = reach.marked().map_err(|failure| vec![failure])?;
    attempt::all_of(
        found
            .holders
            .iter()
            .filter_map(Holder::handle)
            .map(|handle| handle.signal(signal)),
    )
}

fn signal_orphans(reach: &impl Reach, signal: libc::c_int) -> Result<(), Vec<StopFailure>> {
    let orphans = reach.orphans().map_err(|failure| vec![failure])?;
    attempt::all_of(
        orphans
            .into_iter()
            .map(|orphan| reach.signal_orphan(orphan, signal)),
    )
}

/// During the last wait SIGKILL goes again to what is outside the group, so it reaches orphans taken in meanwhile
/// (a program's children are taken in when it ends); a group being killed cannot grow.
fn end_tree(reach: &impl Reach, first: First, grace: Duration, deadline: Instant) -> StopResult {
    let within = |limit| deadline.min(Instant::now() + limit);
    let mut failures: attempt::Failures<StopFailure> = attempt::Failures::default();
    let look = || living(reach);
    let mut left = attempt::wait_until_empty(Instant::now(), look, || Ok(()), &mut failures);
    if !matches!(left, attempt::Left::Nothing) {
        failures.note(match first {
            First::TerminateTree => signal_tree(reach, libc::SIGTERM),
            First::InterruptProgram => reach
                .signal_group(libc::SIGINT)
                .map_err(|failure| vec![failure]),
        });
        left = attempt::wait_until_empty(within(grace), look, || Ok(()), &mut failures);
    }
    if !matches!(left, attempt::Left::Nothing) {
        failures.note(signal_tree(reach, libc::SIGKILL));
        left = attempt::wait_until_empty(
            within(protocol::END_LIMIT),
            look,
            || {
                all_groups([
                    signal_orphans(reach, libc::SIGKILL),
                    signal_marked(reach, libc::SIGKILL),
                ])
            },
            &mut failures,
        );
    }
    match left {
        attempt::Left::Nothing => settle(reach, within(protocol::DEFAULT_GRACE), failures),
        attempt::Left::Some(left) => Err(Leftover {
            cause: Cause::TreeNotEnded(left.named(reach)),
            failures: failures.into_vec(),
        }),
        attempt::Left::Unknown(why) => Err(Leftover::uncounted(why, failures.into_vec())),
    }
}

/// What got no signal is looked at again for a while: a marked program without a handle may end by itself, and an unverified
/// one may have hidden its environment only for a moment (any program that starts or ends) or be short-lived (`ssh`).
fn settle(
    reach: &impl Reach,
    until: Instant,
    mut failures: attempt::Failures<StopFailure>,
) -> StopResult {
    loop {
        let found = match reach.marked() {
            Ok(found) => found,
            Err(why) => return Err(Leftover::uncounted(why, failures.into_vec())),
        };
        if found.unverified.is_empty() && found.holders.is_empty() {
            return Ok(Ended {
                failures: failures.into_vec(),
            });
        }
        failures.note(attempt::all_of(
            found
                .holders
                .iter()
                .filter_map(Holder::handle)
                .map(|handle| handle.signal(libc::SIGKILL)),
        ));
        if Instant::now() >= until {
            let cause = if found.holders.is_empty() {
                Cause::Unchecked {
                    left: found.unverified.len(),
                }
            } else {
                let left = Living {
                    group: Vec::new(),
                    outside: found.holders.iter().map(Holder::pid).collect(),
                    unchecked: found.unverified,
                };
                Cause::TreeNotEnded(left.named(reach))
            };
            return Err(Leftover {
                cause,
                failures: failures.into_vec(),
            });
        }
        attempt::pause(until);
    }
}

fn reap_ended_children() {
    let mut status = 0;
    // SAFETY: valid pointer to status.
    while unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) } > 0 {}
}

impl Tree for Leader {
    fn tend(&mut self) -> Result<(), StopFailure> {
        reap_ended_orphans(self.pid)
    }

    fn leader_exit(&mut self) -> Result<Option<Exit>, StopFailure> {
        self.peek()
            .map_err(|errno| StopFailure::ProgramStateRead { errno })
    }

    /// A group that is already gone has nothing to interrupt.
    fn interrupt(&mut self) -> Result<(), StopFailure> {
        Reach::signal_group(self, libc::SIGINT)
    }

    fn kill_leader(&mut self) -> Result<(), StopFailure> {
        self.kill()
    }

    fn stop(&mut self, grace: Duration) -> (Option<Exit>, StopResult) {
        let deadline = Instant::now() + protocol::stop_limit(grace);
        let ended = match end_tree(self, self.first, grace, deadline) {
            Ok(ended) => ended,
            Err(left) => {
                // The program stays unreaped so its ids stay taken.
                let mut failures = attempt::Failures::default();
                let exit = self.leader_exit().unwrap_or_else(|unread| {
                    failures.add(unread);
                    None
                });
                return (exit, after_failures(Err(left), failures.into_vec()));
            }
        };
        let mut failures = attempt::Failures::default();
        failures.note(Err(ended.failures));
        let exit = self.reap(deadline, &mut failures);
        reap_ended_children();
        let failures = failures.into_vec();
        match exit {
            Ok(exit) => (Some(exit), Ok(Ended { failures })),
            Err(cause) => (None, Err(Leftover { cause, failures })),
        }
    }
}

#[cfg(target_os = "linux")]
fn live_group_members(group: libc::pid_t) -> Result<Vec<libc::pid_t>, OsFailure> {
    let mut members = Vec::new();
    let entries = std::fs::read_dir("/proc").map_err(OsFailure::from_io)?;
    for entry in entries {
        let name = entry.map_err(OsFailure::from_io)?.file_name();
        let Some(pid) = name
            .to_str()
            .and_then(|name| name.parse::<libc::pid_t>().ok())
        else {
            continue;
        };
        let group_of = || {
            // SAFETY: getpgid has no memory effects.
            let group = unsafe { libc::getpgid(pid) };
            if group < 0 { Err(errno()) } else { Ok(group) }
        };
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat"));
        if let Some(stat) = member_stat(stat, group_of, group)?
            && group_member_runs(&stat, group)
        {
            members.push(pid);
        }
    }
    Ok(members)
}

/// `None` for a process that ended in the meantime or that `/proc` hides (`hidepid`) and is of another group.
/// A hidden member cannot be told to run or to have ended, so it fails the count.
#[cfg(target_os = "linux")]
fn member_stat(
    stat: io::Result<String>,
    group_of: impl Fn() -> Result<libc::pid_t, libc::c_int>,
    group: libc::pid_t,
) -> Result<Option<String>, OsFailure> {
    match stat {
        Ok(stat) => Ok(Some(stat)),
        Err(error) => match error.raw_os_error() {
            Some(libc::ENOENT | libc::ESRCH) => Ok(None),
            Some(libc::EACCES | libc::EPERM) => match group_of() {
                Ok(other) if other != group => Ok(None),
                Ok(_) => Err(OsFailure::from_io(error)),
                Err(libc::ESRCH) => Ok(None),
                Err(untold) => Err(OsFailure::Errno(untold)),
            },
            _ => Err(OsFailure::from_io(error)),
        },
    }
}

#[cfg(target_os = "linux")]
fn group_member_runs(stat: &str, group: libc::pid_t) -> bool {
    // The fields after the command name, which ends with the last ") ": state, parent, process group, ...
    let pgrp = stat
        .rsplit_once(") ")
        .and_then(|(_, rest)| rest.split(' ').nth(2))
        .and_then(|field| field.parse::<libc::pid_t>().ok());
    pgrp == Some(group)
        && match marked::life_in_stat(stat) {
            marked::Life::Runs | marked::Life::ThreadsRun | marked::Life::Unknown => true,
            marked::Life::Ended => false,
        }
}

#[cfg(target_os = "macos")]
fn live_group_members(group: libc::pid_t) -> Result<Vec<libc::pid_t>, OsFailure> {
    /// `PROC_PGRP_ONLY` from XNU's libproc.h (`proc_listpids` type: processes of one process group).
    const PROC_PGRP_ONLY: u32 = 2;
    let size = std::mem::size_of::<libc::pid_t>();
    // SAFETY: a null buffer asks for the size needed.
    let needed =
        unsafe { libc::proc_listpids(PROC_PGRP_ONLY, group as u32, std::ptr::null_mut(), 0) };
    if needed < 0 {
        return Err(OsFailure::from_io(io::Error::last_os_error()));
    }
    // Room for processes that start between the two calls.
    let mut pids = vec![0 as libc::pid_t; needed as usize / size + 16];
    let bytes = libc::c_int::try_from(pids.len() * size).unwrap_or(libc::c_int::MAX);
    // SAFETY: the buffer is valid for `bytes`.
    let filled = unsafe {
        libc::proc_listpids(
            PROC_PGRP_ONLY,
            group as u32,
            pids.as_mut_ptr().cast(),
            bytes,
        )
    };
    if filled < 0 {
        return Err(OsFailure::from_io(io::Error::last_os_error()));
    }
    let mut members = Vec::new();
    for &pid in &pids[..filled as usize / size] {
        if pid == 0 {
            continue;
        }
        // The kernel's record is given also for a set-id member whose `proc_pidinfo` is refused.
        // One that ended in the meantime has none; one that cannot be read fails the look.
        match marked::record(pid)? {
            Some(seen) if seen.group == group && !seen.zombie => members.push(pid),
            Some(_) | None => {}
        }
    }
    Ok(members)
}

#[cfg(target_os = "linux")]
fn prepare_system() -> Result<(), String> {
    // SAFETY: a zeroed sigaction is valid, and the handler only stores to an atomic.
    let caught = unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = on_child_ended as *const () as libc::sighandler_t;
        action.sa_flags = libc::SA_NOCLDSTOP | libc::SA_RESTART;
        libc::sigemptyset(&mut action.sa_mask);
        libc::sigaction(libc::SIGCHLD, &action, std::ptr::null_mut()) == 0
    };
    if !caught {
        return Err(format!(
            "the supervisor could not watch its children: {}",
            io::Error::last_os_error()
        ));
    }
    // SAFETY: prctl with integer arguments.
    if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } != 0 {
        return Err(format!(
            "the supervisor could not take in the tree's orphans: {}",
            io::Error::last_os_error()
        ));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn prepare_system() -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "linux")]
static CHILD_ENDED: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "linux")]
extern "C" fn on_child_ended(_: libc::c_int) {
    CHILD_ENDED.store(true, Ordering::SeqCst);
}

/// Without `/proc/self/task/<id>/children` (no `CONFIG_PROC_CHILDREN` in the kernel), every process's parent is read.
#[cfg(target_os = "linux")]
fn children() -> io::Result<Vec<libc::pid_t>> {
    // SAFETY: getpid has no memory effects.
    let me = unsafe { libc::getpid() };
    match std::fs::read_to_string(format!("/proc/self/task/{me}/children")) {
        Ok(list) => {
            return Ok(list
                .split_whitespace()
                .filter_map(|pid| pid.parse().ok())
                .collect());
        }
        Err(error) if error.raw_os_error() != Some(libc::ENOENT) => return Err(error),
        Err(_) => {}
    }
    let mut found = Vec::new();
    for entry in std::fs::read_dir("/proc")? {
        let name = entry?.file_name();
        let Some(pid) = name
            .to_str()
            .and_then(|name| name.parse::<libc::pid_t>().ok())
        else {
            continue;
        };
        let stat = match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            Ok(stat) => stat,
            Err(error) if matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ESRCH)) => {
                continue;
            }
            Err(error) => return Err(error),
        };
        let parent = stat
            .rsplit_once(") ")
            .and_then(|(_, rest)| rest.split(' ').nth(1)?.parse::<libc::pid_t>().ok());
        if parent == Some(me) {
            found.push(pid);
        }
    }
    Ok(found)
}

/// Linux: after a child ended (SIGCHLD), reaps every ended child except the program. A child that is still running is not touched.
/// When the children cannot be listed, the next turn tries again and the stop reaps them at the latest.
#[cfg(target_os = "linux")]
fn reap_ended_orphans(program: libc::pid_t) -> Result<(), StopFailure> {
    if !CHILD_ENDED.swap(false, Ordering::SeqCst) {
        return Ok(());
    }
    let children = children().map_err(|error| {
        CHILD_ENDED.store(true, Ordering::SeqCst);
        StopFailure::OrphansListed {
            error: OsFailure::from_io(error),
        }
    })?;
    for child in children.into_iter().filter(|&child| child != program) {
        let mut status = 0;
        // SAFETY: valid pointer to status; WNOHANG leaves a running child alone.
        unsafe { libc::waitpid(child, &mut status, libc::WNOHANG) };
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn orphans_outside(program: libc::pid_t) -> Result<Vec<libc::pid_t>, StopFailure> {
    let children = children().map_err(|error| StopFailure::OrphansListed {
        error: OsFailure::from_io(error),
    })?;
    let mut running = Vec::new();
    for child in children.into_iter().filter(|&child| child != program) {
        let mut status = 0;
        // SAFETY: valid pointer to status; WNOHANG leaves a running child alone.
        if unsafe { libc::waitpid(child, &mut status, libc::WNOHANG) } != 0 {
            // Reaped now, or no longer this supervisor's child.
            continue;
        }
        // SAFETY: getpgid has no memory effects; the id is this supervisor's running child.
        if unsafe { libc::getpgid(child) } != program {
            running.push(child);
        }
    }
    Ok(running)
}

/// macOS has no subreaper: the program is the supervisor's only child.
#[cfg(target_os = "macos")]
fn reap_ended_orphans(_program: libc::pid_t) -> Result<(), StopFailure> {
    Ok(())
}

/// macOS: what left the group is not this supervisor's child. The run's marker search finds it.
#[cfg(target_os = "macos")]
fn orphans_outside(_program: libc::pid_t) -> Result<Vec<libc::pid_t>, StopFailure> {
    Ok(Vec::new())
}

#[cfg(target_os = "linux")]
fn die_with_supervisor(command: &mut Command) {
    // SAFETY: getpid has no memory effects.
    let supervisor = unsafe { libc::getpid() };
    // SAFETY: the closure runs in the child before exec and only calls async-signal-safe functions.
    unsafe {
        command.pre_exec(move || {
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) != 0 {
                return Err(io::Error::last_os_error());
            }
            // The supervisor died before the signal was set: do not run without it.
            if libc::getppid() != supervisor {
                return Err(io::Error::from_raw_os_error(libc::ESRCH));
            }
            Ok(())
        });
    }
}

#[cfg(target_os = "macos")]
fn die_with_supervisor(_command: &mut Command) {}

enum StartFailure {
    Failed(String),
    NotStarted(&'static str, String),
}

fn start_program(
    arguments: &[OsString],
    request: &protocol::Start,
) -> Result<Leader, StartFailure> {
    let Some((program, rest)) = arguments.split_first() else {
        return Err(StartFailure::Failed(
            "the supervisor was not given a program".to_owned(),
        ));
    };
    prepare_system().map_err(StartFailure::Failed)?;
    let mut command = Command::new(program);
    command
        .args(rest)
        .envs(request.env.iter().map(|(name, value)| (name, value)))
        .process_group(0);
    if let Some(file) = &request.output {
        let given = protocol::open_output(file)
            .and_then(|output| Ok((output.try_clone()?, output)))
            .map_err(|error| {
                StartFailure::Failed(format!("the output file could not be opened: {error}"))
            })?;
        command.stdout(given.0).stderr(given.1);
    }
    die_with_supervisor(&mut command);
    match command.spawn() {
        Ok(child) => {
            // The standard library made this id from a `pid_t`, so the cast gives that id back.
            let pid = child.id().cast_signed();
            // The child handle neither waits nor kills on drop; the supervisor reaps the program itself after the last signal.
            drop(child);
            Ok(Leader {
                pid,
                first: request.stopping.first,
                marked: Marked::default(),
            })
        }
        Err(error) => Err(StartFailure::NotStarted(
            errno_name(error.raw_os_error()),
            error.to_string(),
        )),
    }
}

/// The program gets the input itself. This copy is kept from it: it is closed when the program starts (`FD_CLOEXEC`).
fn held_stream(witness: Witness) -> Result<File, String> {
    match witness {
        Witness::Input => held_pipe(io::stdin()),
        Witness::Output => Err("this system does not hold the output".to_owned()),
    }
}

fn held_pipe(input: impl AsFd) -> Result<File, String> {
    let failed =
        |error: io::Error| format!("the input to hold until the stop could not be kept: {error}");
    let held = File::from(input.as_fd().try_clone_to_owned().map_err(failed)?);
    if !held.metadata().map_err(failed)?.file_type().is_fifo() {
        return Err("the input to hold until the stop is not a pipe".to_owned());
    }
    // SAFETY: fcntl reads the flags of a descriptor this value owns.
    let flags = unsafe { libc::fcntl(held.as_raw_fd(), libc::F_GETFL) };
    if flags < 0 {
        return Err(failed(io::Error::last_os_error()));
    }
    if flags & libc::O_ACCMODE == libc::O_RDONLY {
        return Err("the input to hold until the stop is not a pipe's writing end".to_owned());
    }
    Ok(held)
}

fn release_standard_streams() {
    // SAFETY: open, dup2 and close on descriptors this process owns.
    unsafe {
        let null = libc::open(c"/dev/null".as_ptr(), libc::O_RDWR);
        for fd in 0..3 {
            if null >= 0 {
                libc::dup2(null, fd);
            } else {
                libc::close(fd);
            }
        }
        if null > 2 {
            libc::close(null);
        }
    }
}

impl Recorded for marked::Held {
    fn ended_within(&self, limit: Duration) -> Result<bool, StopFailure> {
        marked::ended_within(self, limit)
    }

    fn end(&self) -> Option<Result<(), StopFailure>> {
        self.handle().map(|handle| handle.signal(libc::SIGKILL))
    }
}

fn end_left(clean: protocol::Clean) -> StopResult {
    let (pid, start) = clean.recorded;
    let held = marked::hold(pid, start).map_err(|why| Leftover::uncounted(why, Vec::new()))?;
    let search = marked::Search {
        marker: clean.marker,
        since: start,
    };
    end_run_of(held, |still| Stray {
        marked: Marked::holding(Some(search), still),
    })
}

/// The recorded supervisor comes first: while it runs, it ends its tree with means this one does not have (Linux: the programs it took in).
/// One that does not end is counted among the programs its run left.
fn end_run_of<H: Recorded, R: Reach>(
    supervisor: Option<H>,
    left: impl FnOnce(Option<H>) -> R,
) -> StopResult {
    let Some(supervisor) = supervisor else {
        return end_unled(&left(None));
    };
    let waited = recorded::await_end(&supervisor, protocol::OWN_END_LIMIT, protocol::END_LIMIT)?;
    let still = (!waited.ended).then_some(supervisor);
    after_failures(end_unled(&left(still)), waited.failures)
}

/// Ends what a run without its supervisor left.
fn end_unled(reach: &impl Reach) -> StopResult {
    let deadline = Instant::now() + protocol::OWN_END_LIMIT;
    end_tree(
        reach,
        First::TerminateTree,
        protocol::DEFAULT_GRACE,
        deadline,
    )
}

pub fn run() -> i32 {
    let mut control = match Control::open() {
        Ok(control) => control,
        Err(why) => {
            eprintln!("[babojubot-supervisor] failed: {why}");
            return 1;
        }
    };
    let start = marked::start_of_self();
    control.write_message(&protocol::hello(
        &start.clone().map(|start| start.to_string()).into(),
        &marked::boot().into(),
    ));
    if let Err(error) = catch_termination() {
        control.write_message(&format!(
            "failed: the supervisor could not catch termination signals: {error}"
        ));
        return protocol::leave(&control, 1);
    }
    let start_request = match protocol::read_start(&mut control, &Signals) {
        protocol::StartRequest::Start(start) => start,
        protocol::StartRequest::Clean(clean) => {
            protocol::write_end(&mut control, &end_messages(&end_left(clean)));
            return protocol::leave(&control, 0);
        }
        protocol::StartRequest::Ended => return protocol::leave(&control, 1),
        protocol::StartRequest::Refused(why) => {
            control.write_message(&format!("failed: {why}"));
            return protocol::leave(&control, 1);
        }
    };
    let witness = match start_request.witness.map(held_stream).transpose() {
        Ok(witness) => witness,
        Err(why) => {
            control.write_message(&format!("failed: {why}"));
            return protocol::leave(&control, 1);
        }
    };
    let arguments: Vec<OsString> = std::env::args_os().skip(1).collect();
    let mut leader = match start_program(&arguments, &start_request) {
        Ok(leader) => leader,
        Err(StartFailure::Failed(why)) => {
            control.write_message(&format!("failed: {why}"));
            return protocol::leave(&control, 1);
        }
        Err(StartFailure::NotStarted(code, why)) => {
            control.write_message(&format!("not-started {code}: {why}"));
            return protocol::leave(&control, 1);
        }
    };
    // Without the supervisor's own start, the widest beginning: every unreadable program of this user may be the run's.
    leader.marked = Marked::new(start_request.marker.clone().map(|marker| marked::Search {
        marker,
        since: start.clone().unwrap_or(0),
    }));
    control.write_message(&format!("ok {}", leader.pid));
    release_standard_streams();
    protocol::supervise(&mut control, &mut leader, &Signals, start_request, witness)
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::{group_member_runs, member_stat};
    use crate::leftover::OsFailure;
    use std::io;

    #[test]
    fn a_process_whose_state_is_hidden_is_passed_over_only_when_another_group_has_it() {
        let hidden =
            |code, group| member_stat(Err(io::Error::from_raw_os_error(code)), || group, 100);
        for code in [libc::EACCES, libc::EPERM] {
            assert_eq!(hidden(code, Ok(100)), Err(OsFailure::Errno(code)));
            assert_eq!(hidden(code, Ok(101)), Ok(None));
            assert_eq!(hidden(code, Err(libc::ESRCH)), Ok(None));
            // Not told whose group it is in: it may be a member.
            assert_eq!(
                hidden(code, Err(libc::EPERM)),
                Err(OsFailure::Errno(libc::EPERM))
            );
        }
        for code in [libc::ENOENT, libc::ESRCH] {
            assert_eq!(hidden(code, Ok(100)), Ok(None));
        }
        assert_eq!(hidden(libc::EIO, Ok(101)), Err(OsFailure::Errno(libc::EIO)));
        assert_eq!(
            member_stat(Ok(stat("S", 1)), || Ok(101), 100),
            Ok(Some(stat("S", 1)))
        );
    }

    /// Process 200 in group 100; its command name holds the separator `) `.
    fn stat(state: &str, threads: u32) -> String {
        format!(
            "200 (node ) S x) {state} 100 100 100 0 -1 4194304 92 0 0 0 0 0 0 0 20 0 {threads} 0 148788766 5980160 392"
        )
    }

    #[test]
    fn a_member_runs_until_its_last_thread_ends() {
        assert!(group_member_runs(&stat("S", 1), 100));
        assert!(group_member_runs(&stat("R", 7), 100));
        // Node.js ended by a signal: the main thread is a zombie while the other threads still end; its children are not handed over yet.
        assert!(group_member_runs(&stat("Z", 7), 100));
        assert!(!group_member_runs(&stat("Z", 1), 100));
        assert!(!group_member_runs(&stat("X", 1), 100));
    }

    #[test]
    fn a_process_of_another_group_is_not_a_member() {
        assert!(!group_member_runs(&stat("S", 1), 101));
        assert!(!group_member_runs("garbage", 100));
    }
}

#[cfg(test)]
mod control_tests {
    use super::Control;
    use crate::leftover::OsFailure;
    use crate::protocol::{Channel, Read};
    use std::os::fd::AsRawFd;
    use std::os::unix::net::UnixStream;
    use std::time::Duration;

    #[test]
    fn the_server_s_end_is_not_a_failure_of_the_channel() {
        let (ours, theirs) = UnixStream::pair().unwrap();
        let mut control = Control::on(ours.as_raw_fd());
        assert!(matches!(control.read(Duration::ZERO), Read::Nothing));
        drop(theirs);
        control.write_message("ended");
        assert!(matches!(control.read(Duration::ZERO), Read::Closed));
        assert_eq!(control.failure(), None);
    }

    /// A server that ends with messages still unread resets the channel.
    #[test]
    fn a_server_that_ended_before_it_read_is_gone_too() {
        let (ours, theirs) = UnixStream::pair().unwrap();
        let mut control = Control::on(ours.as_raw_fd());
        control.write_message("hello");
        drop(theirs);
        assert!(matches!(control.read(Duration::ZERO), Read::Closed));
        assert_eq!(control.failure(), None);
    }

    #[test]
    fn a_write_that_fails_in_another_way_is_told_by_the_next_read() {
        let readable = std::fs::File::open("/dev/null").unwrap();
        let mut control = Control::on(readable.as_raw_fd());
        control.write_message("exit 0");
        let bad = OsFailure::Errno(libc::EBADF);
        assert!(matches!(control.read(Duration::ZERO), Read::Failed(error) if error == bad));
        assert_eq!(control.failure(), Some(&bad));
    }

    #[test]
    fn a_read_that_fails_in_another_way_is_not_the_server_s_end() {
        let folder = std::fs::File::open("/").unwrap();
        let mut control = Control::on(folder.as_raw_fd());
        let failed = OsFailure::Errno(libc::EISDIR);
        assert!(matches!(control.read(Duration::ZERO), Read::Failed(error) if error == failed));
        assert_eq!(control.failure(), Some(&failed));
    }
}

#[cfg(test)]
mod stop_tests {
    use super::{Reach, end_run_of, end_tree, end_unled};
    use crate::leftover::{
        Cause, Ended, LeftProgram, Leftover, OsFailure, Place, ProgramsLeft, StopFailure,
        StopResult, end_messages,
    };
    use crate::marked::{Found, Handle, Holder};
    use crate::protocol::First;
    use crate::recorded::Recorded;
    use std::cell::{Cell, RefCell};
    use std::collections::BTreeSet;
    use std::rc::Rc;
    use std::time::{Duration, Instant};

    /// Group members and orphans ignore SIGTERM and end on SIGKILL. The group is target 0.
    struct Scene {
        group: Cell<usize>,
        orphans: RefCell<BTreeSet<libc::pid_t>>,
        marked: RefCell<BTreeSet<libc::pid_t>>,
        /// Marked programs this system can only name by their number (macOS).
        numbered: RefCell<BTreeSet<libc::pid_t>>,
        /// Looks after which the numbered programs have ended by themselves.
        numbered_for: Cell<usize>,
        unverified: RefCell<Vec<libc::pid_t>>,
        unverified_for: Cell<usize>,
        marked_looks: Cell<usize>,
        /// Looks at the marked programs that find none yet: one shows up after the tree's count reached zero.
        marked_hidden_for: Cell<usize>,
        refuses: Vec<(libc::pid_t, libc::c_int)>,
        failed_looks: Cell<usize>,
        stubborn: Cell<bool>,
        group_look_fails: Cell<usize>,
        sent: RefCell<Vec<(libc::pid_t, libc::c_int)>>,
        /// When the first SIGINT and the first SIGKILL went out.
        interrupted_at: Cell<Option<Instant>>,
        killed_at: Cell<Option<Instant>>,
    }

    #[derive(Clone)]
    struct Fake(Rc<Scene>);

    impl std::ops::Deref for Fake {
        type Target = Scene;

        fn deref(&self) -> &Scene {
            &self.0
        }
    }

    struct FakeHeld {
        pid: libc::pid_t,
        /// The scene its signals go to. `None` for a program known only by its number.
        handle: Option<Fake>,
    }

    fn numbered(pid: libc::pid_t) -> FakeHeld {
        FakeHeld { pid, handle: None }
    }

    impl Holder for FakeHeld {
        fn pid(&self) -> libc::pid_t {
            self.pid
        }

        fn handle(&self) -> Option<&dyn Handle> {
            self.handle.as_ref().map(|_| self as &dyn Handle)
        }
    }

    impl Handle for FakeHeld {
        fn signal(&self, signal: libc::c_int) -> Result<(), StopFailure> {
            let scene = self.handle.as_ref().expect("only a handle is signalled");
            scene.refuse(
                self.pid,
                signal,
                StopFailure::MarkedSignalled {
                    pid: self.pid,
                    error: OsFailure::Errno(libc::EPERM),
                },
            )
        }
    }

    impl Fake {
        fn new(
            group: usize,
            orphans: &[libc::pid_t],
            refuses: &[(libc::pid_t, libc::c_int)],
        ) -> Self {
            Fake(Rc::new(Scene {
                group: Cell::new(group),
                orphans: RefCell::new(orphans.iter().copied().collect()),
                marked: RefCell::new(BTreeSet::new()),
                numbered: RefCell::new(BTreeSet::new()),
                numbered_for: Cell::new(usize::MAX),
                unverified: RefCell::default(),
                unverified_for: Cell::new(usize::MAX),
                marked_looks: Cell::new(0),
                marked_hidden_for: Cell::new(0),
                refuses: refuses.to_vec(),
                failed_looks: Cell::new(0),
                stubborn: Cell::new(false),
                group_look_fails: Cell::new(0),
                sent: RefCell::new(Vec::new()),
                interrupted_at: Cell::new(None),
                killed_at: Cell::new(None),
            }))
        }

        fn got(&self, target: libc::pid_t, signal: libc::c_int) -> bool {
            self.sent.borrow().contains(&(target, signal))
        }

        fn deliver(&self, target: libc::pid_t, signal: libc::c_int) -> Result<(), StopFailure> {
            self.sent.borrow_mut().push((target, signal));
            let first = match signal {
                libc::SIGINT => Some(&self.interrupted_at),
                libc::SIGKILL => Some(&self.killed_at),
                _ => None,
            };
            if let Some(first) = first
                && first.get().is_none()
            {
                first.set(Some(Instant::now()));
            }
            if self.stubborn.get() {
                return Ok(());
            }
            if signal == libc::SIGKILL {
                if target == 0 {
                    self.group.set(0);
                } else {
                    self.orphans.borrow_mut().remove(&target);
                    self.marked.borrow_mut().remove(&target);
                }
            }
            Ok(())
        }

        fn refuse(
            &self,
            target: libc::pid_t,
            signal: libc::c_int,
            failure: StopFailure,
        ) -> Result<(), StopFailure> {
            if self.refuses.contains(&(target, signal)) {
                self.sent.borrow_mut().push((target, signal));
                return Err(failure);
            }
            self.deliver(target, signal)
        }
    }

    impl Reach for Fake {
        type Held = FakeHeld;

        fn marked(&self) -> Result<Found<FakeHeld>, StopFailure> {
            self.marked_looks.set(self.marked_looks.get() + 1);
            let left = self.unverified_for.get();
            self.unverified_for.set(left.saturating_sub(1));
            let hidden = self.marked_hidden_for.get();
            self.marked_hidden_for.set(hidden.saturating_sub(1));
            let runs = self.numbered_for.get();
            self.numbered_for.set(runs.saturating_sub(1));
            if runs == 0 {
                self.numbered.borrow_mut().clear();
            }
            let without_handle: Vec<_> = self
                .numbered
                .borrow()
                .iter()
                .copied()
                .map(numbered)
                .collect();
            Ok(Found {
                holders: if hidden > 0 {
                    without_handle
                } else {
                    let marked = self.marked.borrow();
                    let held = marked.iter().map(|&pid| FakeHeld {
                        pid,
                        handle: Some(self.clone()),
                    });
                    held.chain(without_handle).collect()
                },
                unverified: if left > 0 {
                    self.unverified.borrow().clone()
                } else {
                    Vec::new()
                },
            })
        }

        fn name(&self, pid: libc::pid_t) -> Option<String> {
            Some(format!("program{pid}"))
        }

        /// The group's members are 101 and up.
        fn group_live(&self) -> Result<Vec<libc::pid_t>, StopFailure> {
            if self.group_look_fails.get() > 0 {
                self.group_look_fails.set(self.group_look_fails.get() - 1);
                return Err(StopFailure::ProcessGroupListed {
                    error: OsFailure::Errno(libc::EACCES),
                });
            }
            Ok((101..).take(self.group.get()).collect())
        }

        fn orphans(&self) -> Result<Vec<libc::pid_t>, StopFailure> {
            if self.failed_looks.get() > 0 {
                self.failed_looks.set(self.failed_looks.get() - 1);
                return Err(StopFailure::OrphansListed {
                    error: OsFailure::Errno(libc::EACCES),
                });
            }
            Ok(self.orphans.borrow().iter().copied().collect())
        }

        fn signal_group(&self, signal: libc::c_int) -> Result<(), StopFailure> {
            self.refuse(
                0,
                signal,
                StopFailure::ProcessGroupSignalled { errno: libc::EPERM },
            )
        }

        fn signal_orphan(
            &self,
            orphan: libc::pid_t,
            signal: libc::c_int,
        ) -> Result<(), StopFailure> {
            self.refuse(
                orphan,
                signal,
                StopFailure::OrphanSignalled {
                    pid: orphan,
                    errno: libc::EPERM,
                },
            )
        }
    }

    fn left(group: &[libc::pid_t], outside: &[libc::pid_t], unchecked: usize) -> Cause {
        let at = |place, pids: &[libc::pid_t]| -> Vec<LeftProgram> {
            pids.iter()
                .map(|&pid| LeftProgram {
                    place,
                    pid,
                    name: Some(format!("program{pid}")),
                })
                .collect()
        };
        Cause::TreeNotEnded(ProgramsLeft {
            listed: [at(Place::Group, group), at(Place::Outside, outside)].concat(),
            group: group.len(),
            outside: outside.len(),
            unchecked,
        })
    }

    /// The last message of the stop's answer.
    fn told(result: &StopResult) -> String {
        end_messages(result).pop().unwrap()
    }

    /// For a tree that is left: every step ends at this deadline.
    fn stop(tree: &Fake) -> StopResult {
        stop_within(tree, Duration::from_millis(200))
    }

    fn stop_within(tree: &Fake, limit: Duration) -> StopResult {
        end_tree(
            tree,
            First::TerminateTree,
            Duration::ZERO,
            Instant::now() + limit,
        )
    }

    /// For a tree that ends: the stop answers as soon as it has.
    fn stop_that_ends(tree: &Fake) -> StopResult {
        stop_within(tree, Duration::from_secs(10))
    }

    #[test]
    fn an_orphan_that_refuses_its_signals_does_not_keep_the_others_from_theirs() {
        let tree = Fake::new(0, &[11, 12], &[(11, libc::SIGTERM), (11, libc::SIGKILL)]);
        let result = stop(&tree);
        assert!(tree.got(12, libc::SIGTERM));
        assert!(tree.got(12, libc::SIGKILL));
        let kept = result.expect_err("orphan 11 still runs");
        assert_eq!(
            kept,
            Leftover {
                cause: left(&[], &[11], 0),
                failures: vec![StopFailure::OrphanSignalled {
                    pid: 11,
                    errno: libc::EPERM,
                }],
            }
        );
    }

    #[test]
    fn a_group_that_refuses_its_signals_does_not_keep_the_orphans_from_theirs() {
        let tree = Fake::new(1, &[12], &[(0, libc::SIGTERM), (0, libc::SIGKILL)]);
        let result = stop(&tree);
        assert!(tree.got(12, libc::SIGTERM));
        assert!(tree.got(12, libc::SIGKILL));
        let kept = result.expect_err("the group still runs");
        assert_eq!(
            kept,
            Leftover {
                cause: left(&[101], &[], 0),
                failures: vec![StopFailure::ProcessGroupSignalled { errno: libc::EPERM }],
            }
        );
    }

    #[test]
    fn a_tree_that_ends_after_a_refused_signal_has_ended() {
        let tree = Fake::new(1, &[11], &[(0, libc::SIGTERM), (11, libc::SIGTERM)]);
        assert_eq!(
            stop_that_ends(&tree),
            Ok(Ended {
                failures: vec![
                    StopFailure::ProcessGroupSignalled { errno: libc::EPERM },
                    StopFailure::OrphanSignalled {
                        pid: 11,
                        errno: libc::EPERM,
                    },
                ],
            })
        );
        assert!(tree.got(0, libc::SIGKILL));
        assert!(tree.got(11, libc::SIGKILL));
    }

    /// Only the program knows what an interrupt means to it: what it started gets none, and SIGKILL waits for the grace.
    #[test]
    fn an_interrupt_goes_to_the_group_alone_and_the_rest_gets_only_the_kill_after_the_grace() {
        let tree = Fake::new(1, &[12], &[]);
        tree.marked.borrow_mut().insert(31);
        let grace = Duration::from_millis(80);
        let ended = end_tree(
            &tree,
            First::InterruptProgram,
            grace,
            Instant::now() + Duration::from_secs(10),
        );
        assert_eq!(ended, Ok(Ended::default()));
        let sent = tree.sent.borrow();
        assert_eq!(sent[0], (0, libc::SIGINT));
        assert!(
            sent[1..].iter().all(|&(_, signal)| signal == libc::SIGKILL),
            "{sent:?}"
        );
        for target in [0, 12, 31] {
            assert!(tree.got(target, libc::SIGKILL), "{target}");
        }
        let interrupted = tree.interrupted_at.get().unwrap();
        assert!(tree.killed_at.get().unwrap() - interrupted >= grace);
    }

    #[test]
    fn a_failed_look_does_not_end_the_stop() {
        let tree = Fake::new(0, &[12], &[]);
        tree.failed_looks.set(1);
        assert_eq!(
            stop_that_ends(&tree),
            Ok(Ended {
                failures: vec![StopFailure::OrphansListed {
                    error: OsFailure::Errno(libc::EACCES),
                }],
            })
        );
        assert!(tree.got(12, libc::SIGKILL));
    }

    #[test]
    fn marked_programs_outside_the_tree_get_the_signals_and_are_waited_for() {
        let tree = Fake::new(1, &[], &[]);
        tree.marked.borrow_mut().extend([31, 32]);
        assert_eq!(stop_that_ends(&tree), Ok(Ended::default()));
        for target in [31, 32] {
            assert!(tree.got(target, libc::SIGTERM));
            assert!(tree.got(target, libc::SIGKILL));
        }
    }

    #[test]
    fn a_marked_program_that_refuses_its_signals_does_not_keep_the_tree_from_theirs() {
        let tree = Fake::new(1, &[12], &[(31, libc::SIGTERM), (31, libc::SIGKILL)]);
        tree.marked.borrow_mut().insert(31);
        let kept = stop(&tree).expect_err("program 31 still runs");
        assert!(tree.got(0, libc::SIGKILL));
        assert!(tree.got(12, libc::SIGKILL));
        assert_eq!(
            kept,
            Leftover {
                cause: left(&[], &[31], 0),
                failures: vec![StopFailure::MarkedSignalled {
                    pid: 31,
                    error: OsFailure::Errno(libc::EPERM),
                }],
            }
        );
    }

    #[test]
    fn a_program_known_only_by_its_number_gets_no_signal_and_is_told_as_left() {
        let tree = Fake::new(1, &[], &[]);
        tree.numbered.borrow_mut().insert(31);
        let kept = stop(&tree).expect_err("program 31 still runs");
        assert!(tree.got(0, libc::SIGKILL));
        assert!(tree.sent.borrow().iter().all(|&(target, _)| target != 31));
        assert_eq!(
            kept,
            Leftover {
                cause: left(&[], &[31], 0),
                failures: Vec::new(),
            }
        );
    }

    #[test]
    fn a_program_known_only_by_its_number_is_told_beside_the_group_that_does_not_end() {
        let tree = Fake::new(1, &[], &[(0, libc::SIGKILL)]);
        tree.numbered.borrow_mut().insert(31);
        let kept = stop(&tree).expect_err("the group and program 31 still run");
        assert_eq!(kept.cause, left(&[101], &[31], 0));
        assert!(tree.sent.borrow().iter().all(|&(target, _)| target != 31));
    }

    #[test]
    fn a_program_known_only_by_its_number_that_ends_by_itself_has_ended() {
        let tree = Fake::new(1, &[], &[]);
        tree.numbered.borrow_mut().insert(31);
        tree.numbered_for.set(6);
        assert_eq!(stop_that_ends(&tree), Ok(Ended::default()));
        assert!(tree.sent.borrow().iter().all(|&(target, _)| target != 31));
    }

    #[test]
    fn a_program_that_could_not_be_checked_gets_no_signal_and_the_stop_is_not_clean() {
        let tree = Fake::new(1, &[], &[]);
        tree.unverified.replace(vec![41]);
        let left = stop(&tree).expect_err("program 41 could not be checked");
        assert!(tree.sent.borrow().iter().all(|&(target, _)| target != 41));
        assert_eq!(
            left,
            Leftover {
                cause: Cause::Unchecked { left: 1 },
                failures: Vec::new(),
            }
        );
    }

    #[test]
    fn a_marked_program_that_shows_up_after_the_count_and_does_not_end_leaves_the_tree_not_ended() {
        let tree = Fake::new(0, &[], &[(31, libc::SIGKILL)]);
        tree.marked.borrow_mut().insert(31);
        tree.marked_hidden_for.set(1);
        let kept = stop(&tree).expect_err("program 31 still runs");
        assert_eq!(
            kept,
            Leftover {
                cause: left(&[], &[31], 0),
                failures: vec![StopFailure::MarkedSignalled {
                    pid: 31,
                    error: OsFailure::Errno(libc::EPERM),
                }],
            }
        );
    }

    #[test]
    fn a_marked_program_left_names_the_stop_even_when_others_could_not_be_checked() {
        let tree = Fake::new(0, &[], &[(31, libc::SIGKILL)]);
        tree.marked.borrow_mut().insert(31);
        tree.marked_hidden_for.set(1);
        tree.unverified.replace(vec![41]);
        let kept = stop(&tree).expect_err("program 31 still runs and 41 could not be checked");
        assert_eq!(
            kept,
            Leftover {
                cause: left(&[], &[31], 1),
                failures: vec![StopFailure::MarkedSignalled {
                    pid: 31,
                    error: OsFailure::Errno(libc::EPERM),
                }],
            }
        );
    }

    #[test]
    fn a_short_lived_program_that_could_not_be_checked_does_not_make_the_stop_unclean() {
        let tree = Fake::new(1, &[], &[]);
        tree.unverified.replace(vec![41]);
        tree.unverified_for.set(6);
        assert_eq!(stop_that_ends(&tree), Ok(Ended::default()));
        assert!(tree.sent.borrow().iter().all(|&(target, _)| target != 41));
    }

    #[test]
    fn a_program_that_could_be_checked_only_later_does_not_keep_a_left_run_from_being_told_ended() {
        let tree = Fake::new(0, &[], &[]);
        tree.unverified.replace(vec![41]);
        tree.unverified_for.set(6);
        assert_eq!(end_unled(&tree), Ok(Ended::default()));
        assert!(tree.sent.borrow().is_empty());
    }

    #[test]
    fn a_stop_past_its_deadline_looks_once_more_and_waits_for_nothing() {
        let tree = Fake::new(0, &[], &[]);
        tree.unverified.replace(vec![41]);
        let kept = stop_within(&tree, Duration::ZERO).expect_err("program 41 could not be checked");
        assert_eq!(kept.cause, Cause::Unchecked { left: 1 });
        assert_eq!(tree.marked_looks.get(), 2);
    }

    impl Recorded for FakeHeld {
        fn ended_within(&self, _limit: Duration) -> Result<bool, StopFailure> {
            Ok(false)
        }

        fn end(&self) -> Option<Result<(), StopFailure>> {
            None
        }
    }

    #[test]
    fn a_recorded_supervisor_that_does_not_end_is_told_among_what_its_run_left() {
        let tree = Fake::new(0, &[], &[]);
        tree.numbered.borrow_mut().insert(31);
        let kept = end_run_of(Some(numbered(21)), |still| {
            tree.numbered
                .borrow_mut()
                .extend(still.map(|held| held.pid));
            tree.clone()
        })
        .expect_err("supervisor 21 and program 31 still run");
        assert_eq!(
            kept,
            Leftover {
                cause: left(&[], &[21, 31], 0),
                failures: Vec::new(),
            }
        );
        assert!(tree.sent.borrow().is_empty());
    }

    /// A dying program shows no environment, so only this hold keeps a later look from answering that nothing is left.
    #[test]
    fn a_held_program_whose_state_cannot_be_told_stays_held_until_it_has_ended() {
        use super::Marked;
        use crate::marked::{Running, Search};
        let marked: Marked<FakeHeld> = Marked::new(Some(Search {
            marker: "6f1c2a3e-1111-4222-8333-944455556666".to_owned(),
            since: 0,
        }));
        let nothing = || Found {
            holders: Vec::new(),
            unverified: Vec::new(),
        };
        let state = Cell::new(Running::Yes);
        let runs = |_: &FakeHeld| state.get();
        let pids = |found: &Found<std::rc::Rc<FakeHeld>>| {
            (
                found
                    .holders
                    .iter()
                    .map(|held| held.pid())
                    .collect::<Vec<_>>(),
                found.unverified.clone(),
            )
        };
        let found = marked.keep(
            Found {
                holders: vec![numbered(7)],
                unverified: Vec::new(),
            },
            runs,
        );
        assert_eq!(pids(&found), (vec![7], vec![]));
        state.set(Running::Unknown);
        assert_eq!(pids(&marked.keep(nothing(), runs)), (vec![], vec![7]));
        assert_eq!(pids(&marked.keep(nothing(), runs)), (vec![], vec![7]));
        assert_eq!(
            pids(&marked.keep(
                Found {
                    holders: Vec::new(),
                    unverified: vec![7],
                },
                runs
            )),
            (vec![], vec![7])
        );
        state.set(Running::Yes);
        assert_eq!(pids(&marked.keep(nothing(), runs)), (vec![7], vec![]));
        state.set(Running::Ended);
        assert_eq!(pids(&marked.keep(nothing(), runs)), (vec![], vec![]));
        state.set(Running::Yes);
        assert_eq!(pids(&marked.keep(nothing(), runs)), (vec![], vec![]));
    }

    #[test]
    fn the_count_left_text_is_pinned() {
        let tree = Fake::new(1, &[], &[]);
        tree.stubborn.set(true);
        let result = stop(&tree);
        assert_eq!(
            told(&result),
            "left TREE_NOT_ENDED 1 0 0: 1 (the tree did not end: 1 in the process group, 0 outside it, 0 that could not be checked)"
        );
    }

    #[test]
    fn the_failed_look_text_is_pinned() {
        let tree = Fake::new(1, &[], &[]);
        tree.group_look_fails.set(usize::MAX);
        let result = stop(&tree);
        assert_eq!(
            told(&result),
            "left UNCOUNTED: unknown (the process group could not be listed: Permission denied (os error 13))"
        );
    }

    #[test]
    fn the_settle_with_unverified_pids_text_is_pinned() {
        let tree = Fake::new(1, &[], &[]);
        tree.unverified.replace(vec![41]);
        let result = stop(&tree);
        assert_eq!(
            told(&result),
            "left UNCHECKED 1: 1 (programs of this user that may carry the run's marker could not be checked, so they got no signal)"
        );
    }

    #[test]
    fn the_settle_with_no_unverified_pid_text_is_pinned() {
        let tree = Fake::new(0, &[], &[(31, libc::SIGKILL)]);
        tree.marked.borrow_mut().insert(31);
        tree.marked_hidden_for.set(1);
        let result = stop(&tree);
        assert_eq!(
            told(&result),
            "left TREE_NOT_ENDED 0 1 0: 1 (the tree did not end: 0 in the process group, 1 outside it, 0 that could not be checked; program 31, which carries this run's marker, could not be signalled: Operation not permitted (os error 1))"
        );
    }

    #[test]
    fn the_several_refused_signals_text_is_pinned() {
        let tree = Fake::new(
            1,
            &[11],
            &[(0, libc::SIGTERM), (11, libc::SIGKILL), (31, libc::SIGKILL)],
        );
        tree.marked.borrow_mut().insert(31);
        let result = stop(&tree);
        assert_eq!(
            told(&result),
            "left TREE_NOT_ENDED 0 2 0: 2 (the tree did not end: 0 in the process group, 2 outside it, 0 that could not be checked; the process group could not be signalled: Operation not permitted (os error 1); program 11, which left the process group, could not be signalled: Operation not permitted (os error 1); program 31, which carries this run's marker, could not be signalled: Operation not permitted (os error 1))"
        );
    }

    #[test]
    fn the_repeated_refusal_text_is_pinned() {
        let tree = Fake::new(1, &[11], &[(0, libc::SIGKILL), (11, libc::SIGKILL)]);
        let result = stop(&tree);
        assert_eq!(
            told(&result),
            "left TREE_NOT_ENDED 1 1 0: 2 (the tree did not end: 1 in the process group, 1 outside it, 0 that could not be checked; the process group could not be signalled: Operation not permitted (os error 1); program 11, which left the process group, could not be signalled: Operation not permitted (os error 1))"
        );
    }

    #[test]
    fn the_programs_left_are_listed_up_to_a_limit_and_all_counted() {
        let tree = Fake::new(12, &[31, 32, 33, 34, 35, 36], &[]);
        tree.stubborn.set(true);
        let messages = end_messages(&stop(&tree));
        assert_eq!(messages.len(), 17);
        assert_eq!(messages[0], "left-program group 101 program101");
        assert_eq!(messages[15], "left-program outside 34 program34");
        assert!(messages[16].starts_with("left TREE_NOT_ENDED 12 6 0: 18 "));
    }

    /// A member whose environment cannot be read is the tree's: it is counted once, in the group.
    #[test]
    fn a_member_of_the_group_is_not_counted_again_as_unchecked() {
        let tree = Fake::new(1, &[], &[]);
        tree.stubborn.set(true);
        tree.unverified.replace(vec![41, 101]);
        let kept = stop(&tree).expect_err("the group still runs");
        assert_eq!(kept.cause, left(&[101], &[], 1));
    }
}
