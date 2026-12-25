use crate::attempt::Failures;
use std::fmt;

pub type Errno = i32;

pub type StopResult = Result<Ended, Leftover>;

/// The tree ended. A step of the stop that failed on the way does not undo that, and is still told.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Ended {
    pub failures: Vec<StopFailure>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OsFailure {
    #[cfg_attr(windows, allow(dead_code))]
    Errno(Errno),
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    NotUtf8,
    /// The system answered with something else than the value asked for.
    #[cfg_attr(windows, allow(dead_code))]
    Malformed,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    KernelRecordSize { bytes: usize, expected: usize },
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    KernelRecordStart { seconds: i64, microseconds: i32 },
    /// An I/O failure the standard library made without an OS error number.
    #[cfg_attr(windows, allow(dead_code))]
    Kind(std::io::ErrorKind),
}

impl fmt::Display for OsFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            OsFailure::Errno(errno) => {
                let error = std::io::Error::from_raw_os_error(*errno);
                write!(f, "{error}")
            }
            OsFailure::NotUtf8 => f.write_str("stream did not contain valid UTF-8"),
            OsFailure::Malformed => f.write_str("the answer does not have its shape"),
            OsFailure::Kind(kind) => write!(f, "{kind}"),
            OsFailure::KernelRecordSize { bytes, expected } => {
                write!(
                    f,
                    "the kernel's record of a process has {bytes} bytes, not {expected}"
                )
            }
            OsFailure::KernelRecordStart {
                seconds,
                microseconds,
            } => {
                write!(
                    f,
                    "the kernel's record of a process has the start {seconds}.{microseconds}"
                )
            }
        }
    }
}

impl OsFailure {
    /// The failure without its text, for a message that names it by a code.
    pub fn code(&self) -> String {
        match self {
            OsFailure::Errno(errno) => format!("OS_{errno}"),
            OsFailure::NotUtf8 => "NOT_UTF8".to_owned(),
            OsFailure::Malformed
            | OsFailure::KernelRecordSize { .. }
            | OsFailure::KernelRecordStart { .. } => "MALFORMED".to_owned(),
            OsFailure::Kind(_) => "IO".to_owned(),
        }
    }

    #[cfg_attr(windows, allow(dead_code))]
    pub(crate) fn from_io(error: std::io::Error) -> Self {
        match error.raw_os_error() {
            Some(errno) => OsFailure::Errno(errno),
            None if error.kind() == std::io::ErrorKind::InvalidData => OsFailure::NotUtf8,
            None => OsFailure::Kind(error.kind()),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StopFailure {
    /// The control channel broke in another way than the server's end.
    ControlChannel { error: OsFailure },
    /// The server sent what this protocol does not have.
    MessageRefused { why: String },
    #[cfg_attr(windows, allow(dead_code))]
    ProgramSignalled { errno: Errno },
    #[cfg_attr(windows, allow(dead_code))]
    ProgramStateRead { errno: Errno },
    #[cfg_attr(windows, allow(dead_code))]
    ProcessGroupListed { error: OsFailure },
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    OrphansListed { error: OsFailure },
    #[cfg_attr(windows, allow(dead_code))]
    ProcessesListed { error: OsFailure },
    #[cfg_attr(windows, allow(dead_code))]
    ProcessGroupSignalled { errno: Errno },
    #[cfg_attr(windows, allow(dead_code))]
    OrphanSignalled { pid: i32, errno: Errno },
    #[cfg_attr(windows, allow(dead_code))]
    MarkedSignalled { pid: i32, error: OsFailure },
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    ProcessHandleOpen { pid: i32, error: OsFailure },
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    ProcessEnvironmentRead { pid: i32, error: OsFailure },
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    CandidateEnvironmentRead { error: OsFailure },
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    ProcessStateRead { pid: i32, error: OsFailure },
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    ProcessStartUnread { pid: i32 },
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    ProcessRunsUnknown { pid: i32 },
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    ProcessStatusRead { pid: i32, error: OsFailure },
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    ProcessStatRead { pid: i32, error: OsFailure },
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    ProcessCgroupRead { pid: i32, error: OsFailure },
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    SupervisorCgroupRead { error: OsFailure },
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    MarkedProcessRead { pid: i32, error: OsFailure },
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    MarkedReadBeforeSignal { pid: i32, error: OsFailure },
    #[cfg_attr(unix, allow(dead_code))]
    JobRead { error: u32 },
    #[cfg_attr(unix, allow(dead_code))]
    JobEnd { error: u32 },
    #[cfg_attr(unix, allow(dead_code))]
    RecordedOpen { pid: i32, error: u32 },
    #[cfg_attr(unix, allow(dead_code))]
    RecordedCreation { error: u32 },
    #[cfg_attr(unix, allow(dead_code))]
    RecordedEnd { error: u32 },
    #[cfg_attr(unix, allow(dead_code))]
    RecordedWait { error: u32 },
    #[cfg_attr(windows, allow(dead_code))]
    RecordedWatched { pid: i32, error: OsFailure },
    #[cfg_attr(unix, allow(dead_code))]
    ProgramEnd { error: u32 },
    #[cfg_attr(unix, allow(dead_code))]
    ProgramWait { error: u32 },
    #[cfg_attr(unix, allow(dead_code))]
    ProgramExitRead { error: u32 },
}

/// What a failed step was, as the server reads it (`stepFailures`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    Channel,
    Message,
    Signal,
    Look,
}

impl Step {
    pub fn code(self) -> &'static str {
        match self {
            Step::Channel => "CHANNEL_FAILED",
            Step::Message => "MESSAGE_REFUSED",
            Step::Signal => "SIGNAL_REFUSED",
            Step::Look => "LOOK_FAILED",
        }
    }
}

impl StopFailure {
    pub fn step(&self) -> Step {
        match self {
            StopFailure::ControlChannel { .. } => Step::Channel,
            StopFailure::MessageRefused { .. } => Step::Message,
            StopFailure::ProgramSignalled { .. }
            | StopFailure::ProcessGroupSignalled { .. }
            | StopFailure::OrphanSignalled { .. }
            | StopFailure::MarkedSignalled { .. }
            | StopFailure::JobEnd { .. }
            | StopFailure::RecordedEnd { .. }
            | StopFailure::ProgramEnd { .. } => Step::Signal,
            StopFailure::ProgramStateRead { .. }
            | StopFailure::ProcessGroupListed { .. }
            | StopFailure::OrphansListed { .. }
            | StopFailure::ProcessesListed { .. }
            | StopFailure::ProcessHandleOpen { .. }
            | StopFailure::ProcessEnvironmentRead { .. }
            | StopFailure::CandidateEnvironmentRead { .. }
            | StopFailure::ProcessStateRead { .. }
            | StopFailure::ProcessStartUnread { .. }
            | StopFailure::ProcessRunsUnknown { .. }
            | StopFailure::ProcessStatusRead { .. }
            | StopFailure::ProcessStatRead { .. }
            | StopFailure::ProcessCgroupRead { .. }
            | StopFailure::SupervisorCgroupRead { .. }
            | StopFailure::MarkedProcessRead { .. }
            | StopFailure::MarkedReadBeforeSignal { .. }
            | StopFailure::JobRead { .. }
            | StopFailure::RecordedOpen { .. }
            | StopFailure::RecordedCreation { .. }
            | StopFailure::RecordedWait { .. }
            | StopFailure::RecordedWatched { .. }
            | StopFailure::ProgramWait { .. }
            | StopFailure::ProgramExitRead { .. } => Step::Look,
        }
    }
}

impl fmt::Display for StopFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            StopFailure::ControlChannel { error } => {
                write!(f, "the control channel failed: {error}")
            }
            StopFailure::MessageRefused { why } => {
                write!(f, "the server broke the protocol: {why}")
            }
            StopFailure::ProgramSignalled { errno } => write!(
                f,
                "the program could not be signalled: {}",
                std::io::Error::from_raw_os_error(*errno)
            ),
            StopFailure::ProgramStateRead { errno } => write!(
                f,
                "whether the program ended could not be read: {}",
                std::io::Error::from_raw_os_error(*errno)
            ),
            StopFailure::ProcessGroupListed { error } => {
                write!(f, "the process group could not be listed: {error}")
            }
            StopFailure::OrphansListed { error } => {
                write!(
                    f,
                    "the programs that left the process group could not be listed: {error}"
                )
            }
            StopFailure::ProcessesListed { error } => {
                write!(f, "the processes could not be listed: {error}")
            }
            StopFailure::ProcessGroupSignalled { errno } => write!(
                f,
                "the process group could not be signalled: {}",
                std::io::Error::from_raw_os_error(*errno)
            ),
            StopFailure::OrphanSignalled { pid, errno } => write!(
                f,
                "program {pid}, which left the process group, could not be signalled: {}",
                std::io::Error::from_raw_os_error(*errno)
            ),
            StopFailure::MarkedSignalled { pid, error } => write!(
                f,
                "program {pid}, which carries this run's marker, could not be signalled: {error}"
            ),
            StopFailure::ProcessHandleOpen { pid, error } => {
                write!(f, "a handle on process {pid} could not be opened: {error}")
            }
            StopFailure::ProcessEnvironmentRead { pid, error } => {
                write!(
                    f,
                    "the environment of process {pid} could not be read: {error}"
                )
            }
            StopFailure::CandidateEnvironmentRead { error } => {
                write!(
                    f,
                    "the environment of a candidate could not be read: {error}"
                )
            }
            StopFailure::ProcessStateRead { pid, error } => {
                write!(f, "the state of process {pid} could not be read: {error}")
            }
            StopFailure::ProcessStartUnread { pid } => {
                write!(f, "the start of process {pid} could not be read")
            }
            StopFailure::ProcessRunsUnknown { pid } => {
                write!(f, "whether process {pid} still runs could not be told")
            }
            StopFailure::ProcessStatusRead { pid, error } => {
                write!(f, "the status of process {pid} could not be read: {error}")
            }
            StopFailure::ProcessStatRead { pid, error } => {
                write!(f, "the stat of process {pid} could not be read: {error}")
            }
            StopFailure::ProcessCgroupRead { pid, error } => {
                write!(f, "the cgroup of process {pid} could not be read: {error}")
            }
            StopFailure::SupervisorCgroupRead { error } => {
                write!(f, "this supervisor's cgroup could not be read: {error}")
            }
            StopFailure::MarkedProcessRead { pid, error } => {
                write!(f, "process {pid} could not be read: {error}")
            }
            StopFailure::MarkedReadBeforeSignal { pid, error } => {
                write!(
                    f,
                    "program {pid} could not be read before its signal: {error}"
                )
            }
            StopFailure::JobRead { error } => {
                write!(f, "the job object could not be read: error {error}")
            }
            StopFailure::JobEnd { error } => {
                write!(f, "the job object could not be ended: error {error}")
            }
            StopFailure::RecordedOpen { pid, error } => {
                write!(f, "process {pid} could not be opened: error {error}")
            }
            StopFailure::RecordedCreation { error } => {
                write!(
                    f,
                    "the recorded process's creation time could not be read: error {error}"
                )
            }
            StopFailure::RecordedEnd { error } => {
                write!(f, "the recorded process could not be ended: error {error}")
            }
            StopFailure::RecordedWait { error } => {
                write!(
                    f,
                    "the recorded process's end could not be waited for: error {error}"
                )
            }
            StopFailure::RecordedWatched { pid, error } => {
                write!(
                    f,
                    "the end of the recorded process {pid} could not be watched for: {error}"
                )
            }
            StopFailure::ProgramEnd { error } => {
                write!(f, "the program could not be ended: error {error}")
            }
            StopFailure::ProgramWait { error } => {
                write!(
                    f,
                    "the program's end could not be waited for: error {error}"
                )
            }
            StopFailure::ProgramExitRead { error } => {
                write!(
                    f,
                    "the program's exit code could not be read: error {error}"
                )
            }
        }
    }
}

/// Where a program of the tree runs. One outside the leader's group left it, so the program the run asked for may have ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(windows, allow(dead_code))]
pub enum Place {
    Group,
    Outside,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LeftProgram {
    pub place: Place,
    pub pid: i32,
    /// The name of its executable file, when it could be read.
    pub name: Option<String>,
}

/// The programs known to be the tree's: `listed` holds the first `PROGRAMS_LISTED` of them.
/// `unchecked` counts those that may be the tree's.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProgramsLeft {
    pub listed: Vec<LeftProgram>,
    pub group: usize,
    pub outside: usize,
    pub unchecked: usize,
}

#[cfg_attr(windows, allow(dead_code))]
pub const PROGRAMS_LISTED: usize = 16;
const NAME_LIMIT: usize = 64;

/// The file name in a program's path, short and on one line. `None` when nothing of it can be shown.
#[cfg_attr(windows, allow(dead_code))]
pub fn shown_name(path: &[u8]) -> Option<String> {
    let file = path.rsplit(|&byte| byte == b'/').next()?;
    let mut name = String::new();
    for char in String::from_utf8_lossy(file)
        .chars()
        .filter(|char| !char.is_control())
    {
        if name.len() + char.len_utf8() > NAME_LIMIT {
            break;
        }
        name.push(char);
    }
    let name = name.trim();
    (!name.is_empty()).then(|| name.to_owned())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Cause {
    #[cfg_attr(windows, allow(dead_code))]
    TreeNotEnded(ProgramsLeft),
    #[cfg_attr(windows, allow(dead_code))]
    Unchecked {
        left: usize,
    },
    #[cfg_attr(windows, allow(dead_code))]
    ProgramNotEnded,
    ProgramEndUnread(Option<Errno>),
    Uncounted(StopFailure),
    #[cfg_attr(unix, allow(dead_code))]
    JobNotEmptied {
        left: usize,
    },
    #[cfg_attr(unix, allow(dead_code))]
    JobEmptiedEndUnread,
    #[cfg_attr(unix, allow(dead_code))]
    RecordedNotEnded,
}

impl Cause {
    pub fn code(&self) -> &'static str {
        match self {
            Cause::TreeNotEnded(_) => "TREE_NOT_ENDED",
            Cause::Unchecked { .. } => "UNCHECKED",
            Cause::ProgramNotEnded => "PROGRAM_NOT_ENDED",
            Cause::ProgramEndUnread(_) => "PROGRAM_END_UNREAD",
            Cause::Uncounted(_) => "UNCOUNTED",
            Cause::JobNotEmptied { .. } => "JOB_NOT_EMPTIED",
            Cause::JobEmptiedEndUnread => "PROGRAM_END_UNREAD",
            Cause::RecordedNotEnded => "RECORDED_NOT_ENDED",
        }
    }
}

impl fmt::Display for Cause {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Cause::TreeNotEnded(left) => write!(
                f,
                "the tree did not end: {} in the process group, {} outside it, {} that could not be checked",
                left.group, left.outside, left.unchecked
            ),
            Cause::Unchecked { .. } => f.write_str(
                "programs of this user that may carry the run's marker could not be checked, so they got no signal",
            ),
            Cause::ProgramNotEnded => f.write_str("the program did not end"),
            Cause::ProgramEndUnread(Some(errno)) => write!(
                f,
                "the program's end could not be read: {}",
                std::io::Error::from_raw_os_error(*errno)
            ),
            Cause::ProgramEndUnread(None) => f.write_str("the program's end could not be read"),
            Cause::Uncounted(failure) => write!(f, "{failure}"),
            Cause::JobNotEmptied { .. } => f.write_str("the job object did not empty"),
            Cause::JobEmptiedEndUnread => {
                f.write_str("the job object emptied, but the program's end could not be read")
            }
            Cause::RecordedNotEnded => f.write_str("the recorded process did not end"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Leftover {
    pub cause: Cause,
    pub failures: Vec<StopFailure>,
}

impl Leftover {
    /// The look that failed last names the cause, so it is not told a second time.
    pub fn uncounted(why: StopFailure, mut failures: Vec<StopFailure>) -> Self {
        failures.retain(|failure| *failure != why);
        Leftover {
            cause: Cause::Uncounted(why),
            failures,
        }
    }
}

/// Puts what failed before the stop in front of what failed in it.
pub fn after_failures(result: StopResult, before: Vec<StopFailure>) -> StopResult {
    let joined = |later: Vec<StopFailure>| {
        let mut all = Failures::default();
        before
            .into_iter()
            .chain(later)
            .for_each(|each| all.add(each));
        all.into_vec()
    };
    match result {
        Ok(ended) => Ok(Ended {
            failures: joined(ended.failures),
        }),
        Err(left) => Err(Leftover {
            cause: left.cause,
            failures: joined(left.failures),
        }),
    }
}

impl fmt::Display for Leftover {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let head = match &self.cause {
            Cause::TreeNotEnded(left) => (left.group + left.outside).to_string(),
            Cause::Unchecked { left } => left.to_string(),
            Cause::JobNotEmptied { left } => left.to_string(),
            Cause::ProgramNotEnded => "1".to_owned(),
            Cause::RecordedNotEnded => "1".to_owned(),
            Cause::ProgramEndUnread(_) => "unknown".to_owned(),
            Cause::JobEmptiedEndUnread => "unknown".to_owned(),
            Cause::Uncounted(_) => "unknown".to_owned(),
        };
        let mut parts = vec![self.cause.to_string()];
        parts.extend(self.failures.iter().map(|failure| failure.to_string()));
        write!(f, "{head} ({})", parts.join("; "))
    }
}

fn program_message(program: &LeftProgram) -> String {
    let place = match program.place {
        Place::Group => "group",
        Place::Outside => "outside",
    };
    let name = program.name.as_ref().map(|name| format!(" {name}"));
    format!(
        "left-program {place} {}{}",
        program.pid,
        name.unwrap_or_default()
    )
}

/// The programs left come first, one message each: a name may hold any character.
pub fn end_messages(result: &StopResult) -> Vec<String> {
    let programs = match result {
        Err(Leftover {
            cause: Cause::TreeNotEnded(left),
            ..
        }) => left.listed.as_slice(),
        _ => &[],
    };
    programs
        .iter()
        .map(program_message)
        .chain([end_message(result)])
        .collect()
}

fn end_message(result: &StopResult) -> String {
    match result {
        Ok(ended) if ended.failures.is_empty() => "ended".to_owned(),
        Ok(ended) => {
            let mut steps: Vec<&str> = Vec::new();
            for failure in &ended.failures {
                let code = failure.step().code();
                if !steps.contains(&code) {
                    steps.push(code);
                }
            }
            let texts: Vec<String> = ended.failures.iter().map(ToString::to_string).collect();
            format!("ended {}: {}", steps.join(","), texts.join("; "))
        }
        Err(leftover) => {
            let code = leftover.cause.code();
            match &leftover.cause {
                Cause::TreeNotEnded(left) => format!(
                    "left {code} {} {} {}: {leftover}",
                    left.group, left.outside, left.unchecked
                ),
                Cause::Unchecked { left } => format!("left {code} {left}: {leftover}"),
                _ => format!("left {code}: {leftover}"),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        Cause, Ended, LeftProgram, Leftover, OsFailure, Place, ProgramsLeft, StopFailure,
        after_failures, end_message, end_messages, shown_name,
    };

    fn all_os_failures() -> Vec<(OsFailure, String)> {
        let permission = std::io::Error::from_raw_os_error(1).to_string();
        let denied = std::io::Error::from_raw_os_error(13).to_string();
        let failures = vec![
            (OsFailure::Errno(1), permission),
            (OsFailure::Errno(13), denied),
            (
                OsFailure::NotUtf8,
                "stream did not contain valid UTF-8".to_owned(),
            ),
            (
                OsFailure::Malformed,
                "the answer does not have its shape".to_owned(),
            ),
            (
                OsFailure::Kind(std::io::ErrorKind::InvalidData),
                std::io::ErrorKind::InvalidData.to_string(),
            ),
            (
                OsFailure::KernelRecordSize {
                    bytes: 647,
                    expected: 648,
                },
                "the kernel's record of a process has 647 bytes, not 648".to_owned(),
            ),
            (
                OsFailure::KernelRecordStart {
                    seconds: 1_700_000_000,
                    microseconds: -1,
                },
                "the kernel's record of a process has the start 1700000000.-1".to_owned(),
            ),
        ];
        for (failure, _) in &failures {
            match failure {
                OsFailure::Errno(_)
                | OsFailure::NotUtf8
                | OsFailure::Malformed
                | OsFailure::Kind(_)
                | OsFailure::KernelRecordSize { .. }
                | OsFailure::KernelRecordStart { .. } => {}
            }
        }
        failures
    }

    fn all_stop_failures() -> Vec<(StopFailure, String)> {
        let permission = std::io::Error::from_raw_os_error(1).to_string();
        let denied = std::io::Error::from_raw_os_error(13).to_string();
        let eacces = OsFailure::Errno(13);
        let failures = vec![
            (
                StopFailure::ControlChannel {
                    error: eacces.clone(),
                },
                format!("the control channel failed: {denied}"),
            ),
            (
                StopFailure::MessageRefused {
                    why: "the message \"halt\" is not allowed here".to_owned(),
                },
                "the server broke the protocol: the message \"halt\" is not allowed here"
                    .to_owned(),
            ),
            (
                StopFailure::ProgramSignalled { errno: 1 },
                format!("the program could not be signalled: {permission}"),
            ),
            (
                StopFailure::ProgramStateRead { errno: 1 },
                format!("whether the program ended could not be read: {permission}"),
            ),
            (
                StopFailure::ProcessGroupListed {
                    error: eacces.clone(),
                },
                format!("the process group could not be listed: {denied}"),
            ),
            (
                StopFailure::OrphansListed {
                    error: eacces.clone(),
                },
                format!("the programs that left the process group could not be listed: {denied}"),
            ),
            (
                StopFailure::ProcessesListed {
                    error: eacces.clone(),
                },
                format!("the processes could not be listed: {denied}"),
            ),
            (
                StopFailure::ProcessGroupSignalled { errno: 1 },
                format!("the process group could not be signalled: {permission}"),
            ),
            (
                StopFailure::OrphanSignalled { pid: 31, errno: 1 },
                format!(
                    "program 31, which left the process group, could not be signalled: {permission}"
                ),
            ),
            (
                StopFailure::MarkedSignalled {
                    pid: 31,
                    error: eacces.clone(),
                },
                format!(
                    "program 31, which carries this run's marker, could not be signalled: {denied}"
                ),
            ),
            (
                StopFailure::ProcessHandleOpen {
                    pid: 31,
                    error: eacces.clone(),
                },
                format!("a handle on process 31 could not be opened: {denied}"),
            ),
            (
                StopFailure::ProcessEnvironmentRead {
                    pid: 31,
                    error: eacces.clone(),
                },
                format!("the environment of process 31 could not be read: {denied}"),
            ),
            (
                StopFailure::CandidateEnvironmentRead {
                    error: eacces.clone(),
                },
                format!("the environment of a candidate could not be read: {denied}"),
            ),
            (
                StopFailure::ProcessStateRead {
                    pid: 31,
                    error: eacces.clone(),
                },
                format!("the state of process 31 could not be read: {denied}"),
            ),
            (
                StopFailure::ProcessStartUnread { pid: 31 },
                "the start of process 31 could not be read".to_owned(),
            ),
            (
                StopFailure::ProcessRunsUnknown { pid: 31 },
                "whether process 31 still runs could not be told".to_owned(),
            ),
            (
                StopFailure::ProcessStatusRead {
                    pid: 31,
                    error: eacces.clone(),
                },
                format!("the status of process 31 could not be read: {denied}"),
            ),
            (
                StopFailure::ProcessStatRead {
                    pid: 31,
                    error: eacces.clone(),
                },
                format!("the stat of process 31 could not be read: {denied}"),
            ),
            (
                StopFailure::ProcessCgroupRead {
                    pid: 31,
                    error: eacces.clone(),
                },
                format!("the cgroup of process 31 could not be read: {denied}"),
            ),
            (
                StopFailure::SupervisorCgroupRead { error: eacces },
                format!("this supervisor's cgroup could not be read: {denied}"),
            ),
            (
                StopFailure::MarkedProcessRead {
                    pid: 31,
                    error: OsFailure::Errno(13),
                },
                format!("process 31 could not be read: {denied}"),
            ),
            (
                StopFailure::MarkedReadBeforeSignal {
                    pid: 31,
                    error: OsFailure::Errno(13),
                },
                format!("program 31 could not be read before its signal: {denied}"),
            ),
            (
                StopFailure::JobRead { error: 5 },
                "the job object could not be read: error 5".to_owned(),
            ),
            (
                StopFailure::JobEnd { error: 5 },
                "the job object could not be ended: error 5".to_owned(),
            ),
            (
                StopFailure::RecordedOpen {
                    pid: 4242,
                    error: 5,
                },
                "process 4242 could not be opened: error 5".to_owned(),
            ),
            (
                StopFailure::RecordedCreation { error: 5 },
                "the recorded process's creation time could not be read: error 5".to_owned(),
            ),
            (
                StopFailure::RecordedEnd { error: 5 },
                "the recorded process could not be ended: error 5".to_owned(),
            ),
            (
                StopFailure::RecordedWait { error: 5 },
                "the recorded process's end could not be waited for: error 5".to_owned(),
            ),
            (
                StopFailure::RecordedWatched {
                    pid: 31,
                    error: OsFailure::Errno(13),
                },
                format!("the end of the recorded process 31 could not be watched for: {denied}"),
            ),
            (
                StopFailure::ProgramEnd { error: 5 },
                "the program could not be ended: error 5".to_owned(),
            ),
            (
                StopFailure::ProgramWait { error: 5 },
                "the program's end could not be waited for: error 5".to_owned(),
            ),
            (
                StopFailure::ProgramExitRead { error: 5 },
                "the program's exit code could not be read: error 5".to_owned(),
            ),
        ];
        for (failure, _) in &failures {
            match failure {
                StopFailure::ControlChannel { .. }
                | StopFailure::MessageRefused { .. }
                | StopFailure::ProgramSignalled { .. }
                | StopFailure::ProgramStateRead { .. }
                | StopFailure::RecordedWait { .. }
                | StopFailure::RecordedWatched { .. }
                | StopFailure::ProgramEnd { .. }
                | StopFailure::ProgramWait { .. }
                | StopFailure::ProgramExitRead { .. }
                | StopFailure::ProcessGroupListed { .. }
                | StopFailure::OrphansListed { .. }
                | StopFailure::ProcessesListed { .. }
                | StopFailure::ProcessGroupSignalled { .. }
                | StopFailure::OrphanSignalled { .. }
                | StopFailure::MarkedSignalled { .. }
                | StopFailure::ProcessHandleOpen { .. }
                | StopFailure::ProcessEnvironmentRead { .. }
                | StopFailure::CandidateEnvironmentRead { .. }
                | StopFailure::ProcessStateRead { .. }
                | StopFailure::ProcessStartUnread { .. }
                | StopFailure::ProcessRunsUnknown { .. }
                | StopFailure::ProcessStatusRead { .. }
                | StopFailure::ProcessStatRead { .. }
                | StopFailure::ProcessCgroupRead { .. }
                | StopFailure::SupervisorCgroupRead { .. }
                | StopFailure::MarkedProcessRead { .. }
                | StopFailure::MarkedReadBeforeSignal { .. }
                | StopFailure::JobRead { .. }
                | StopFailure::JobEnd { .. }
                | StopFailure::RecordedOpen { .. }
                | StopFailure::RecordedCreation { .. }
                | StopFailure::RecordedEnd { .. } => {}
            }
        }
        failures
    }

    fn all_causes() -> Vec<(Cause, String)> {
        let permission = std::io::Error::from_raw_os_error(1).to_string();
        let causes = vec![
            (
                Cause::TreeNotEnded(ProgramsLeft {
                    listed: Vec::new(),
                    group: 2,
                    outside: 1,
                    unchecked: 3,
                }),
                "the tree did not end: 2 in the process group, 1 outside it, 3 that could not be checked".to_owned(),
            ),
            (
                Cause::Unchecked { left: 2 },
                "programs of this user that may carry the run's marker could not be checked, so they got no signal".to_owned(),
            ),
            (
                Cause::ProgramNotEnded,
                "the program did not end".to_owned(),
            ),
            (
                Cause::ProgramEndUnread(Some(1)),
                format!("the program's end could not be read: {permission}"),
            ),
            (
                Cause::ProgramEndUnread(None),
                "the program's end could not be read".to_owned(),
            ),
            (
                Cause::Uncounted(StopFailure::ProcessStartUnread { pid: 31 }),
                "the start of process 31 could not be read".to_owned(),
            ),
            (
                Cause::JobNotEmptied { left: 2 },
                "the job object did not empty".to_owned(),
            ),
            (
                Cause::JobEmptiedEndUnread,
                "the job object emptied, but the program's end could not be read".to_owned(),
            ),
            (
                Cause::RecordedNotEnded,
                "the recorded process did not end".to_owned(),
            ),
        ];
        for (cause, _) in &causes {
            match cause {
                Cause::TreeNotEnded(_)
                | Cause::Unchecked { .. }
                | Cause::ProgramNotEnded
                | Cause::ProgramEndUnread(_)
                | Cause::Uncounted(_)
                | Cause::JobNotEmptied { .. }
                | Cause::JobEmptiedEndUnread
                | Cause::RecordedNotEnded => {}
            }
        }
        causes
    }

    #[test]
    fn every_failure_and_cause_has_its_text() {
        for (failure, expected) in all_os_failures() {
            assert_eq!(failure.to_string(), expected);
        }
        for (failure, expected) in all_stop_failures() {
            assert_eq!(failure.to_string(), expected);
        }
        for (cause, expected) in all_causes() {
            assert_eq!(cause.to_string(), expected);
        }
    }

    #[test]
    fn a_tree_that_ended_still_tells_what_failed_on_the_way() {
        let refused = StopFailure::RecordedEnd { error: 5 };
        let unread = StopFailure::JobRead { error: 6 };
        let ended = after_failures(
            Ok(Ended {
                failures: vec![unread.clone(), refused.clone()],
            }),
            vec![refused.clone()],
        );
        assert_eq!(
            ended,
            Ok(Ended {
                failures: vec![refused.clone(), unread.clone()],
            })
        );
        assert_eq!(
            end_message(&ended),
            "ended SIGNAL_REFUSED,LOOK_FAILED: the recorded process could not be ended: error 5; the job object could not be read: error 6"
        );
        assert_eq!(end_message(&Ok(Ended::default())), "ended");
        assert_eq!(
            after_failures(
                Err(Leftover::uncounted(unread.clone(), vec![unread.clone()])),
                vec![refused.clone()]
            ),
            Err(Leftover {
                cause: Cause::Uncounted(unread),
                failures: vec![refused],
            })
        );
    }

    #[test]
    fn leftover_text_puts_the_cause_and_failures_in_order() {
        let permission = std::io::Error::from_raw_os_error(1).to_string();
        let leftover = Leftover {
            cause: Cause::TreeNotEnded(ProgramsLeft {
                listed: vec![
                    LeftProgram {
                        place: Place::Group,
                        pid: 7,
                        name: Some("my tool: 2".to_owned()),
                    },
                    LeftProgram {
                        place: Place::Outside,
                        pid: 11,
                        name: None,
                    },
                ],
                group: 1,
                outside: 1,
                unchecked: 0,
            }),
            failures: vec![
                StopFailure::ProcessGroupSignalled { errno: 1 },
                StopFailure::OrphanSignalled { pid: 11, errno: 1 },
            ],
        };
        let text = format!(
            "2 (the tree did not end: 1 in the process group, 1 outside it, 0 that could not be checked; the process group could not be signalled: {permission}; program 11, which left the process group, could not be signalled: {permission})"
        );
        assert_eq!(leftover.to_string(), text);
        assert_eq!(
            end_messages(&Err(leftover)),
            [
                "left-program group 7 my tool: 2".to_owned(),
                "left-program outside 11".to_owned(),
                format!("left TREE_NOT_ENDED 1 1 0: {text}"),
            ]
        );

        let unchecked = Leftover {
            cause: Cause::Unchecked { left: 2 },
            failures: Vec::new(),
        };
        let text = "2 (programs of this user that may carry the run's marker could not be checked, so they got no signal)";
        assert_eq!(unchecked.to_string(), text);
        assert_eq!(
            end_messages(&Err(unchecked)),
            [format!("left UNCHECKED 2: {text}")]
        );
    }

    #[test]
    fn a_shown_name_is_the_file_name_short_and_without_control_characters() {
        let shown = |path: &str| shown_name(path.as_bytes());
        assert_eq!(shown("/usr/bin/node"), Some("node".to_owned()));
        assert_eq!(shown("codex"), Some("codex".to_owned()));
        assert_eq!(shown("/tmp/a\n\x1b[31mb "), Some("a[31mb".to_owned()));
        assert_eq!(shown("/tmp/\n"), None);
        assert_eq!(shown(""), None);
        // Cut at a whole character: 64 bytes hold 21 of three bytes each.
        assert_eq!(shown(&"한".repeat(30)), Some("한".repeat(21)));
        assert_eq!(shown_name(b"/x/\xff"), Some("\u{fffd}".to_owned()));
    }
}
