use std::fmt;

pub type Errno = i32;

pub type StopResult = Result<(), Leftover>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OsFailure {
    #[cfg_attr(windows, allow(dead_code))]
    Errno(Errno),
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    NotUtf8,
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
}

impl fmt::Display for StopFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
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
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Cause {
    #[cfg_attr(windows, allow(dead_code))]
    TreeNotEnded {
        left: usize,
    },
    #[cfg_attr(windows, allow(dead_code))]
    Unchecked {
        pids: Vec<i32>,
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
            Cause::TreeNotEnded { .. } => "TREE_NOT_ENDED",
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
            Cause::TreeNotEnded { .. } => f.write_str("the tree did not end"),
            Cause::Unchecked { pids, .. } => {
                let pids: Vec<String> = pids.iter().map(ToString::to_string).collect();
                write!(
                    f,
                    "programs of this user that may carry the run's marker could not be checked, so they got no signal: {}",
                    pids.join(", ")
                )
            }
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

impl fmt::Display for Leftover {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let head = match &self.cause {
            Cause::TreeNotEnded { left } => left.to_string(),
            Cause::Unchecked { left, .. } => left.to_string(),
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

pub fn end_message(result: &StopResult) -> String {
    match result {
        Ok(()) => "ended".to_owned(),
        Err(leftover) => {
            let code = leftover.cause.code();
            match &leftover.cause {
                Cause::Unchecked { pids, .. } => {
                    let pids: Vec<String> = pids.iter().map(ToString::to_string).collect();
                    format!("left {code} {}: {leftover}", pids.join(","))
                }
                _ => format!("left {code}: {leftover}"),
            }
        }
    }
}
