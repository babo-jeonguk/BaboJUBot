//! The control channel between the server and the supervisor. Every message, in both directions, is one netstring
//! (<https://cr.yp.to/proto/netstrings.txt>), so no value inside a message can split or forge another.
//! Messages, their order and the shared test files: docs/providers.md#supervisor.

use crate::attempt::Failures;
use crate::leftover::{
    Cause, Leftover, OsFailure, StopFailure, StopResult, after_failures, end_messages,
};
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const PROTOCOL: u32 = 8;
pub const DEFAULT_GRACE: Duration = Duration::from_millis(2000);
pub const END_LIMIT: Duration = Duration::from_secs(10);
/// How long one stop may take. Its steps share this one deadline: the grace, the last wait, the recheck of unchecked programs
/// and the program's own end. Past it, a step looks once and waits for nothing.
pub const fn stop_limit(grace: Duration) -> Duration {
    grace
        .saturating_add(END_LIMIT)
        .saturating_add(DEFAULT_GRACE)
}
/// How long a supervisor that lost its server may take to end its tree.
pub const OWN_END_LIMIT: Duration = stop_limit(DEFAULT_GRACE);
pub const POLL: Duration = Duration::from_millis(20);
pub const MESSAGE_LIMIT: usize = 1024 * 1024;
/// The exit code after the control channel failed or the server broke the protocol: this supervisor's answers may not have arrived.
pub const FAULT: i32 = 3;

/// What the first message tells about this supervisor: a value, why it could not be read, or that this system has none.
pub enum Told {
    Value(String),
    Unread(OsFailure),
    #[cfg_attr(unix, allow(dead_code))]
    Nothing,
}

impl From<Result<String, OsFailure>> for Told {
    fn from(read: Result<String, OsFailure>) -> Self {
        read.map_or_else(Told::Unread, Told::Value)
    }
}

impl std::fmt::Display for Told {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Told::Value(value) => f.write_str(value),
            Told::Unread(why) => write!(f, "-:{}", why.code()),
            Told::Nothing => f.write_str("-"),
        }
    }
}

/// `start` is when this supervisor started, `boot` the system's own id of this boot.
pub fn hello(start: &Told, boot: &Told) -> String {
    format!("babojubot-supervisor {PROTOCOL} {start} {boot}")
}

pub fn frame(text: &str) -> Vec<u8> {
    let mut bytes = format!("{}:", text.len()).into_bytes();
    bytes.extend_from_slice(text.as_bytes());
    bytes.push(b',');
    bytes
}

/// Why the reader refused the bytes.
#[derive(Debug)]
pub enum Malformed {
    LengthOverLimit,
    NoLength,
    NoColon,
    LeadingZero,
    NotANumber,
    NoComma,
    NotUtf8,
}

impl std::fmt::Display for Malformed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let why = match self {
            Malformed::LengthOverLimit => "its length is over the limit",
            Malformed::NoLength => "it does not start with its length",
            Malformed::NoColon => "no \":\" after its length",
            Malformed::LeadingZero => "its length has a leading zero",
            Malformed::NotANumber => "its length is not a number",
            Malformed::NoComma => "no \",\" after it",
            Malformed::NotUtf8 => "it is not UTF-8",
        };
        write!(f, "malformed control message: {why}")
    }
}

#[derive(Default)]
pub struct Messages {
    pending: Vec<u8>,
}

impl Messages {
    pub fn push(&mut self, bytes: &[u8]) -> Result<Vec<String>, Malformed> {
        self.pending.extend_from_slice(bytes);
        let mut messages = Vec::new();
        loop {
            let digits = self
                .pending
                .iter()
                .take_while(|byte| byte.is_ascii_digit())
                .count();
            let limit_digits = MESSAGE_LIMIT.to_string().len();
            if digits > limit_digits
                || (digits == self.pending.len() && digits > 0 && digits == limit_digits + 1)
            {
                return Err(Malformed::LengthOverLimit);
            }
            if digits == self.pending.len() {
                return Ok(messages);
            }
            if digits == 0 {
                return Err(Malformed::NoLength);
            }
            if self.pending[digits] != b':' {
                return Err(Malformed::NoColon);
            }
            if digits > 1 && self.pending[0] == b'0' {
                return Err(Malformed::LeadingZero);
            }
            let length: usize = std::str::from_utf8(&self.pending[..digits])
                .ok()
                .and_then(|text| text.parse().ok())
                .ok_or(Malformed::NotANumber)?;
            if length > MESSAGE_LIMIT {
                return Err(Malformed::LengthOverLimit);
            }
            let end = digits + 1 + length;
            if self.pending.len() <= end {
                return Ok(messages);
            }
            if self.pending[end] != b',' {
                return Err(Malformed::NoComma);
            }
            let body: Vec<u8> = self.pending[digits + 1..end].to_vec();
            self.pending.drain(..=end);
            messages.push(String::from_utf8(body).map_err(|_| Malformed::NotUtf8)?);
        }
    }
}

pub enum Exit {
    Code(i32),
    #[cfg_attr(windows, allow(dead_code))]
    Signal(&'static str),
}

pub fn exit_message(exit: &Exit) -> String {
    match exit {
        Exit::Code(code) => format!("exit {code}"),
        Exit::Signal(name) => format!("exit-signal {name}"),
    }
}

pub enum Command {
    Stop(Duration),
    KillLeader,
    Interrupt,
}

/// Only the first word of a message goes into a text: what follows it may be a value the server keeps to itself.
fn refused(message: &str) -> String {
    let word: String = message
        .split(' ')
        .next()
        .unwrap_or_default()
        .chars()
        .take(32)
        .collect();
    format!("the message {word:?} is not allowed here")
}

fn parse(message: &str) -> Result<Command, String> {
    match message.split_once(' ') {
        None if message == "kill-leader" => Ok(Command::KillLeader),
        None if message == "interrupt" => Ok(Command::Interrupt),
        Some(("stop", grace)) => match grace.parse::<u64>() {
            Ok(grace) => Ok(Command::Stop(Duration::from_millis(grace))),
            Err(_) => Err("\"stop\" came without a whole number of milliseconds".to_owned()),
        },
        _ => Err(refused(message)),
    }
}

/// The first signal of a stop. The last one always goes to the whole tree.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum First {
    /// SIGTERM to every program of the tree.
    #[default]
    TerminateTree,
    /// SIGINT to the program's group alone, for a program that ends its own programs in order.
    InterruptProgram,
}

/// How the tree is stopped, told before it starts: once the server is gone, nobody is left to ask.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Stopping {
    pub first: First,
    /// The grace of a stop the server did not ask for.
    pub grace: Duration,
}

impl Default for Stopping {
    fn default() -> Self {
        Stopping {
            first: First::default(),
            grace: DEFAULT_GRACE,
        }
    }
}

/// Windows has no SIGINT: the program listens on the pipe named by this prefix and its own process id, and this byte is its interrupt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InterruptPipe {
    pub prefix: String,
    pub byte: u8,
}

/// Which of the program's streams this supervisor holds too, until its tree is stopped and that is told. Whoever watches the
/// stream then sees no release while the tree is still being ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Witness {
    /// Unix: the writing end of a named pipe, given as the program's input.
    Input,
    /// Windows: the output file, which keeps its name while it is held (`open_output`).
    Output,
}

/// Why this supervisor cannot hold the stream it was asked to. The server reads the code.
#[derive(Debug)]
pub enum HoldRefused {
    Unsupported,
    #[cfg_attr(windows, allow(dead_code))]
    NotAPipe,
    #[cfg_attr(windows, allow(dead_code))]
    NotWritable,
    Failed(std::io::Error),
}

impl HoldRefused {
    pub fn code(&self) -> &'static str {
        match self {
            HoldRefused::Unsupported => "HOLD_UNSUPPORTED",
            HoldRefused::NotAPipe => "HOLD_NOT_A_PIPE",
            HoldRefused::NotWritable => "HOLD_NOT_WRITABLE",
            HoldRefused::Failed(_) => "HOLD_FAILED",
        }
    }
}

impl std::fmt::Display for HoldRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            HoldRefused::Unsupported => {
                write!(f, "this system cannot hold the stream until the stop")
            }
            HoldRefused::NotAPipe => {
                write!(f, "the input to hold until the stop is not a pipe")
            }
            HoldRefused::NotWritable => write!(
                f,
                "the input to hold until the stop is not a pipe's writing end"
            ),
            HoldRefused::Failed(error) => write!(
                f,
                "the stream to hold until the stop could not be kept: {error}"
            ),
        }
    }
}

/// Why no program was started, before one was tried.
pub enum Refusal {
    Hold(HoldRefused),
    Other(String),
}

impl Refusal {
    pub fn message(&self) -> String {
        match self {
            Refusal::Hold(refused) => format!("failed {}: {refused}", refused.code()),
            Refusal::Other(why) => format!("failed: {why}"),
        }
    }
}

impl From<String> for Refusal {
    fn from(why: String) -> Self {
        Refusal::Other(why)
    }
}

pub struct Start {
    pub env: Vec<(String, String)>,
    pub stopping: Stopping,
    #[cfg_attr(unix, allow(dead_code))]
    pub interrupt_pipe: Option<InterruptPipe>,
    /// The program runs without the rights of an administrator.
    #[cfg_attr(unix, allow(dead_code))]
    pub restricted: bool,
    /// Gets the program's output and error output, after what it already holds.
    pub output: Option<PathBuf>,
    pub witness: Option<Witness>,
    #[cfg_attr(windows, allow(dead_code))]
    pub marker: Option<String>,
    /// The server's record of this supervisor. Nobody but this supervisor knows of its tree's end once the server is gone.
    pub record: Option<PathBuf>,
    pub rest: Messages,
    pub waiting: Vec<String>,
}

/// What a run left when its server and its supervisor ended: the run's marker, and that supervisor by its id and its start.
/// The run's programs started after its supervisor.
pub struct Clean {
    #[cfg_attr(windows, allow(dead_code))]
    pub marker: String,
    pub recorded: (i32, u64),
}

pub enum StartRequest {
    Start(Start),
    Clean(Clean),
    Ended,
    Refused(Refusal),
}

fn environment_entry(entry: &str) -> Result<(String, String), String> {
    let (name, value) = entry
        .split_once('=')
        .ok_or("an environment entry has no \"=\"")?;
    if name.is_empty() || name.contains('\0') || value.contains('\0') {
        return Err("an environment entry has an empty name or a NUL byte".to_owned());
    }
    Ok((name.to_owned(), value.to_owned()))
}

fn marker_value(value: &str) -> Result<String, String> {
    if value.is_empty() || value.contains('\0') {
        return Err("the run's marker is empty or has a NUL byte".to_owned());
    }
    Ok(value.to_owned())
}

/// Only the record named after this run's marker is this supervisor's own to remove. No other run has the same name.
fn own_record(value: &str, marker: Option<&str>) -> Result<PathBuf, String> {
    let marker = marker.ok_or("the record came before the run's marker")?;
    let record = PathBuf::from(value);
    if !record.is_absolute() || record.file_name() != Some(format!("{marker}.json").as_ref()) {
        return Err("the record is not named after this run's marker".to_owned());
    }
    Ok(record)
}

fn stopping(value: &str) -> Result<Stopping, String> {
    value
        .strip_prefix("interrupt ")
        .and_then(|grace| grace.parse::<u64>().ok())
        .map(|grace| Stopping {
            first: First::InterruptProgram,
            grace: Duration::from_millis(grace),
        })
        .ok_or_else(|| {
            "\"stop-by\" came without \"interrupt\" and a whole number of milliseconds".to_owned()
        })
}

/// Only a pipe of this computer: the prefix has no part that could lead to another place.
fn interrupt_pipe(value: &str) -> Result<InterruptPipe, String> {
    value
        .split_once(' ')
        .and_then(|(byte, prefix)| {
            let name = prefix.strip_prefix(r"\\.\pipe\")?;
            let plain = !name.is_empty() && !name.contains(['\\', '\0']);
            Some(InterruptPipe {
                prefix: plain.then(|| prefix.to_owned())?,
                byte: byte.parse().ok()?,
            })
        })
        .ok_or_else(|| {
            "\"interrupt-pipe\" came without a byte and the start of a local pipe's name".to_owned()
        })
}

fn witness(value: &str, told: Option<Witness>) -> Result<Witness, Refusal> {
    match value {
        _ if told.is_some() => Err("\"hold-for-stop\" came twice".to_owned().into()),
        "input" if cfg!(unix) => Ok(Witness::Input),
        "output" if cfg!(windows) => Ok(Witness::Output),
        _ => Err(Refusal::Hold(HoldRefused::Unsupported)),
    }
}

fn output_file(value: &str) -> Result<PathBuf, String> {
    let file = PathBuf::from(value);
    if value.contains('\0') || !file.is_absolute() {
        return Err("the output file is not an absolute path".to_owned());
    }
    Ok(file)
}

/// The file stays shared for reading and writing only: while a program holds it, Windows gives it no other name and does not delete it.
pub fn open_output(file: &Path) -> std::io::Result<File> {
    let mut options = std::fs::OpenOptions::new();
    options.append(true).create(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    #[cfg(windows)]
    std::os::windows::fs::OpenOptionsExt::share_mode(
        &mut options,
        windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ
            | windows_sys::Win32::Storage::FileSystem::FILE_SHARE_WRITE,
    );
    options.open(file)
}

fn recorded_process(value: &str) -> Result<(i32, u64), String> {
    value
        .split_once(' ')
        .and_then(|(pid, start)| Some((pid.parse::<i32>().ok()?, start.parse::<u64>().ok()?)))
        .filter(|&(pid, _)| pid > 1)
        .ok_or_else(|| format!("\"recorded {value}\" is not a process id above 1 and a start time"))
}

pub fn read_start(channel: &mut impl Channel, termination: &impl Termination) -> StartRequest {
    let mut messages = Messages::default();
    let mut env = Vec::new();
    let mut marker = None;
    let mut recorded = None;
    let mut record = None;
    let mut stopped_by = Stopping::default();
    let mut pipe = None;
    let mut restricted = false;
    let mut output = None;
    let mut held = None;
    loop {
        if termination.requested() {
            return StartRequest::Ended;
        }
        let bytes = match channel.read(POLL) {
            Read::Closed | Read::Failed(_) => return StartRequest::Ended,
            Read::Nothing => continue,
            Read::Bytes(bytes) => bytes,
        };
        let complete = match messages.push(&bytes) {
            Ok(complete) => complete,
            Err(why) => return StartRequest::Refused(why.to_string().into()),
        };
        let mut complete = complete.into_iter();
        while let Some(message) = complete.next() {
            if message == "start" {
                if held == Some(Witness::Output) && output.is_none() {
                    return StartRequest::Refused(
                        "start came without the output file it is to hold"
                            .to_owned()
                            .into(),
                    );
                }
                return StartRequest::Start(Start {
                    env,
                    stopping: stopped_by,
                    interrupt_pipe: pipe,
                    restricted,
                    output,
                    witness: held,
                    marker,
                    record,
                    rest: messages,
                    waiting: complete.collect(),
                });
            }
            if message == "clean" {
                if held.is_some() {
                    return StartRequest::Refused(
                        "clean came with a stream to hold, though it starts no program"
                            .to_owned()
                            .into(),
                    );
                }
                let Some((marker, recorded)) = marker.zip(recorded) else {
                    return StartRequest::Refused(
                        "clean came without the run's marker or its recorded supervisor"
                            .to_owned()
                            .into(),
                    );
                };
                return StartRequest::Clean(Clean { marker, recorded });
            }
            if let Some(("hold-for-stop", value)) = message.split_once(' ') {
                match witness(value, held) {
                    Ok(stream) => held = Some(stream),
                    Err(refusal) => return StartRequest::Refused(refusal),
                }
                continue;
            }
            let read = match message.split_once(' ') {
                Some(("env", entry)) => environment_entry(entry).map(|pair| env.push(pair)),
                Some(("marker", value)) => marker_value(value).map(|value| marker = Some(value)),
                Some(("record", value)) => {
                    own_record(value, marker.as_deref()).map(|path| record = Some(path))
                }
                Some(("recorded", value)) => {
                    recorded_process(value).map(|pair| recorded = Some(pair))
                }
                Some(("stop-by", value)) => stopping(value).map(|told| stopped_by = told),
                Some(("output", value)) => output_file(value).map(|file| output = Some(file)),
                Some(("interrupt-pipe", value)) if cfg!(windows) => {
                    interrupt_pipe(value).map(|told| pipe = Some(told))
                }
                None if message == "restricted" && cfg!(windows) => {
                    restricted = true;
                    Ok(())
                }
                _ => Err(refused(&message)),
            };
            if let Err(why) = read {
                return StartRequest::Refused(why.into());
            }
        }
    }
}

pub enum Read {
    Bytes(Vec<u8>),
    Nothing,
    /// The server is gone.
    Closed,
    /// The channel broke in another way, now or in an earlier write: whether the server is gone is not known.
    Failed(OsFailure),
}

pub trait Channel {
    fn read(&mut self, wait: Duration) -> Read;
    /// Writes one message, framed. When it could not be sent, the next read says why: the server's end or a failure.
    fn write_message(&mut self, message: &str);
    /// How the channel failed, when it did.
    fn failure(&self) -> Option<&OsFailure>;
}

/// The exit code of a supervisor that leaves without a program. A failed channel is told on the standard error the server gave:
/// the server's own end needs no word.
pub fn leave(channel: &impl Channel, code: i32) -> i32 {
    match channel.failure() {
        None => code,
        Some(error) => {
            // No place is left to tell a failure of this write.
            let _ = writeln!(
                std::io::stderr(),
                "[babojubot-supervisor] the control channel failed: {error}"
            );
            FAULT
        }
    }
}

pub trait Tree {
    fn tend(&mut self) -> Result<(), StopFailure> {
        Ok(())
    }
    /// The program's end, without releasing its process id: the id is not reused until the stop's last signal.
    fn leader_exit(&mut self) -> Result<Option<Exit>, StopFailure>;
    fn interrupt(&mut self) -> Result<(), StopFailure>;
    fn kill_leader(&mut self) -> Result<(), StopFailure>;
    fn stop(&mut self, grace: Duration) -> (Option<Exit>, StopResult);
}

pub trait Termination {
    fn requested(&self) -> bool;
}

pub fn write_end(channel: &mut impl Channel, messages: &[String]) {
    for message in messages {
        channel.write_message(message);
    }
}

/// Why the tree is stopped.
enum Over {
    Asked,
    ServerGone,
    Terminated,
    Fault,
}

fn remove_record(record: &Path) -> bool {
    match std::fs::remove_file(record) {
        Ok(()) => true,
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }
}

/// `_witness` is let go when this returns: after the tree's stop and its answer.
pub fn supervise(
    channel: &mut impl Channel,
    tree: &mut impl Tree,
    termination: &impl Termination,
    start: Start,
    _witness: Option<File>,
) -> i32 {
    let Start {
        rest: mut messages,
        waiting,
        record,
        stopping,
        ..
    } = start;
    let mut exited = false;
    let mut waiting = waiting;
    let mut failures: Failures<StopFailure> = Failures::default();
    // What fails here does not end the program: it is told with the stop's answer.
    let (grace, over) = 'run: loop {
        for message in waiting.drain(..) {
            let done = match parse(&message) {
                Ok(Command::Stop(grace)) => break 'run (grace, Over::Asked),
                Ok(Command::KillLeader) if !exited => tree.kill_leader(),
                Ok(Command::Interrupt) if !exited => tree.interrupt(),
                Ok(Command::KillLeader | Command::Interrupt) => Ok(()),
                Err(why) => {
                    failures.add(StopFailure::MessageRefused { why });
                    break 'run (stopping.grace, Over::Fault);
                }
            };
            if let Err(failure) = done {
                failures.add(failure);
            }
        }
        if let Err(failure) = tree.tend() {
            failures.add(failure);
        }
        if !exited {
            match tree.leader_exit() {
                Ok(Some(exit)) => {
                    channel.write_message(&exit_message(&exit));
                    exited = true;
                }
                Ok(None) => {}
                Err(failure) => failures.add(failure),
            }
        }
        // The signal may have reached every program of this service at once: the server still writes its last records through
        // a program stopped by an interrupt, so that one ends once the server is gone.
        if termination.requested() && stopping.first == First::TerminateTree {
            break (stopping.grace, Over::Terminated);
        }
        match channel.read(POLL) {
            Read::Closed => break (stopping.grace, Over::ServerGone),
            Read::Failed(error) => {
                failures.add(StopFailure::ControlChannel { error });
                break (stopping.grace, Over::Fault);
            }
            Read::Nothing => {}
            Read::Bytes(bytes) => match messages.push(&bytes) {
                Ok(complete) => waiting = complete,
                Err(why) => {
                    failures.add(StopFailure::MessageRefused {
                        why: why.to_string(),
                    });
                    break (stopping.grace, Over::Fault);
                }
            },
        }
    };
    let (exit, mut result) = tree.stop(grace);
    if !exited {
        match exit {
            Some(exit) => channel.write_message(&exit_message(&exit)),
            None => {
                if let Ok(ended) = result {
                    result = Err(Leftover {
                        cause: Cause::ProgramEndUnread(None),
                        failures: ended.failures,
                    });
                }
            }
        }
    }
    let result = after_failures(result, failures.into_vec());
    write_end(channel, &end_messages(&result));
    if matches!(over, Over::Fault) || channel.failure().is_some() {
        return FAULT;
    }
    // A record that could not be removed is judged again at the next start; the exit code is all that is left to tell it by.
    let settled = result.is_ok()
        && match (over, record) {
            (Over::ServerGone, Some(record)) => remove_record(&record),
            _ => true,
        };
    i32::from(!settled)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::leftover::{
        Cause, Ended, LeftProgram, Leftover, OsFailure, Place, ProgramsLeft, Step, StopFailure,
        StopResult, SupervisorGone, end_messages, gone_messages,
    };
    use std::cell::RefCell;
    use std::collections::{HashMap, VecDeque};

    // The codes the shared vectors name; the server's reader has every one but NOT_A_NUMBER, which it cannot reach.
    impl Malformed {
        fn code(&self) -> &'static str {
            match self {
                Malformed::LengthOverLimit => "LENGTH_OVER_LIMIT",
                Malformed::NoLength => "NO_LENGTH",
                Malformed::NoColon => "NO_COLON",
                Malformed::LeadingZero => "LEADING_ZERO",
                Malformed::NotANumber => "NOT_A_NUMBER",
                Malformed::NoComma => "NO_COMMA",
                Malformed::NotUtf8 => "NOT_UTF8",
            }
        }
    }

    fn rows(text: &str) -> Vec<Vec<&str>> {
        text.lines()
            .map(str::trim)
            .filter(|line| !line.is_empty() && !line.starts_with('#'))
            .map(|line| line.split_whitespace().collect())
            .collect()
    }

    type Shape = [(&'static str, fn(usize) -> bool)];

    const VECTORS: &Shape = &[
        ("ok", |fields| fields == 2),
        ("bad", |fields| fields == 2),
        ("failed", |fields| fields == 2),
        ("hello", |fields| fields == 3),
        ("old-hello", |fields| fields == 1),
        ("ended", |fields| fields == 2),
        ("supervisor-gone", |fields| fields == 2),
        ("left", |fields| fields == 2),
        ("left-program", |fields| fields == 4),
    ];

    const TRANSITIONS: &Shape = &[
        ("transition", |fields| fields == 3),
        ("accept", |fields| fields >= 1),
        ("reject", |fields| fields >= 1),
    ];

    /// The tests go through the rows by kind, so a kind removed or misspelled would drop its cases without failing.
    /// This finds rows of an unknown kind or field count, and kinds with no row.
    fn off_shape(rows: &[Vec<&str>], shape: &Shape) -> (Vec<String>, Vec<&'static str>) {
        let rows_off = rows
            .iter()
            .filter(|row| {
                !shape
                    .iter()
                    .any(|(kind, fields)| row[0] == *kind && fields(row.len() - 1))
            })
            .map(|row| row.join(" "))
            .collect();
        let empty_kinds = shape
            .iter()
            .map(|(kind, _)| *kind)
            .filter(|kind| !rows.iter().any(|row| row[0] == *kind))
            .collect();
        (rows_off, empty_kinds)
    }

    fn shaped_rows<'a>(text: &'a str, shape: &Shape) -> Vec<Vec<&'a str>> {
        let rows = rows(text);
        assert_eq!(
            off_shape(&rows, shape),
            (vec![], vec![]),
            "rows off the shape, kinds with no row"
        );
        rows
    }

    #[test]
    fn the_shape_check_finds_a_kind_without_rows_and_rows_of_another_shape() {
        assert_eq!(
            off_shape(
                &rows(
                    "ok - 303a2c\nfailed - 00\nhello - - 00\nold-hello 00\nended - 00\nsupervisor-gone - 00\nleft X 00\nleft-program group 1 - 00"
                ),
                VECTORS
            ),
            (vec![], vec!["bad"])
        );
        assert_eq!(
            off_shape(
                &rows(
                    "ok - 303a2c\nbad NO_COLON 00\nbda 00\nfailed - 00\nhello 00\nold-hello 00\nended - 00\nsupervisor-gone - 00\nleft X 00\nleft-program group 1 - 00\nhello - - 00"
                ),
                VECTORS
            ),
            (vec!["bda 00".to_owned(), "hello 00".to_owned()], vec![])
        );
        assert_eq!(
            off_shape(
                &rows("transition hello hello\naccept hello\nreject"),
                TRANSITIONS
            ),
            (
                vec!["transition hello hello".to_owned(), "reject".to_owned()],
                vec![]
            )
        );
    }

    fn bytes(hex: &str) -> Vec<u8> {
        if hex == "-" {
            return Vec::new();
        }
        (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect()
    }

    fn representative(code: &str) -> Option<Leftover> {
        let cause = match code {
            "TREE_NOT_ENDED" => Cause::TreeNotEnded(ProgramsLeft {
                listed: Vec::new(),
                group: 1,
                outside: 2,
                unchecked: 3,
            }),
            "UNCOUNTED" => Cause::Uncounted(StopFailure::JobRead { error: 6 }),
            "UNCHECKED" => Cause::Unchecked { left: 2 },
            "PROGRAM_NOT_ENDED" => Cause::ProgramNotEnded,
            "PROGRAM_END_UNREAD" => Cause::ProgramEndUnread(None),
            "JOB_NOT_EMPTIED" => Cause::JobNotEmptied { left: 1 },
            _ => return None,
        };
        Some(Leftover {
            cause,
            failures: Vec::new(),
        })
    }

    fn failed_step(code: &str) -> StopFailure {
        match code {
            "CHANNEL_FAILED" => StopFailure::ControlChannel {
                error: OsFailure::NotUtf8,
            },
            "MESSAGE_REFUSED" => StopFailure::MessageRefused {
                why: refused("halt now"),
            },
            "SIGNAL_REFUSED" => StopFailure::ProgramEnd { error: 5 },
            "LOOK_FAILED" => StopFailure::JobRead { error: 6 },
            other => panic!("no failure for the step {other}"),
        }
    }

    #[test]
    fn every_failed_step_has_a_shared_vector() {
        let rows = shaped_rows(include_str!("../protocol-vectors.txt"), VECTORS);
        let shared: Vec<&str> = rows
            .iter()
            .filter(|row| row[0] == "ended")
            .flat_map(|row| row[1].split(','))
            .collect();
        for step in [Step::Channel, Step::Message, Step::Signal, Step::Look] {
            // A new step does not compile here until it is listed above.
            match step {
                Step::Channel | Step::Message | Step::Signal | Step::Look => {}
            }
            assert!(shared.contains(&step.code()), "{}", step.code());
        }
    }

    /// Every cause, so the shared vectors can be checked to name each one.
    fn every_cause() -> Vec<Cause> {
        let all = vec![
            Cause::TreeNotEnded(ProgramsLeft::default()),
            Cause::Unchecked { left: 2 },
            Cause::ProgramNotEnded,
            Cause::ProgramEndUnread(None),
            Cause::Uncounted(StopFailure::JobRead { error: 6 }),
            Cause::JobNotEmptied { left: 1 },
            Cause::JobEmptiedEndUnread,
        ];
        // A new cause does not compile here until it is listed above.
        for cause in &all {
            let _ = match cause {
                Cause::TreeNotEnded(_) => 0,
                Cause::Unchecked { .. } => 1,
                Cause::ProgramNotEnded => 2,
                Cause::ProgramEndUnread(_) => 3,
                Cause::Uncounted(_) => 4,
                Cause::JobNotEmptied { .. } => 5,
                Cause::JobEmptiedEndUnread => 6,
            };
        }
        all
    }

    #[test]
    fn every_cause_code_has_a_shared_vector() {
        let shared: Vec<&str> = shaped_rows(include_str!("../protocol-vectors.txt"), VECTORS)
            .into_iter()
            .filter(|row| row[0] == "left")
            .map(|row| row[1])
            .collect();
        for cause in every_cause() {
            assert!(shared.contains(&cause.code()), "{}", cause.code());
        }
    }

    fn hold_refused(code: &str) -> HoldRefused {
        match code {
            "HOLD_UNSUPPORTED" => HoldRefused::Unsupported,
            "HOLD_NOT_A_PIPE" => HoldRefused::NotAPipe,
            "HOLD_NOT_WRITABLE" => HoldRefused::NotWritable,
            "HOLD_FAILED" => HoldRefused::Failed(std::io::Error::other("no descriptor is left")),
            other => panic!("no refusal for {other}"),
        }
    }

    #[test]
    fn every_refusal_to_hold_a_stream_has_a_shared_vector() {
        let rows = shaped_rows(include_str!("../protocol-vectors.txt"), VECTORS);
        for refused in [
            HoldRefused::Unsupported,
            HoldRefused::NotAPipe,
            HoldRefused::NotWritable,
            HoldRefused::Failed(std::io::Error::other("x")),
        ] {
            // A new refusal does not compile here until it is listed above.
            match refused {
                HoldRefused::Unsupported
                | HoldRefused::NotAPipe
                | HoldRefused::NotWritable
                | HoldRefused::Failed(_) => {}
            }
            assert!(
                rows.iter()
                    .any(|row| row[0] == "failed" && row[1] == refused.code()),
                "{}",
                refused.code()
            );
        }
    }

    #[test]
    fn framing_follows_the_shared_vectors() {
        for row in shaped_rows(include_str!("../protocol-vectors.txt"), VECTORS) {
            match row[0] {
                "ok" => {
                    let text = String::from_utf8(bytes(row[1])).unwrap();
                    let encoded = bytes(row[2]);
                    assert_eq!(frame(&text), encoded, "{text:?}");
                    assert_eq!(
                        Messages::default().push(&encoded).unwrap(),
                        vec![text.clone()]
                    );
                    let mut reader = Messages::default();
                    let mut read = Vec::new();
                    for byte in &encoded {
                        read.extend(reader.push(&[*byte]).unwrap());
                    }
                    assert_eq!(read, vec![text]);
                }
                "bad" => {
                    let error = Messages::default().push(&bytes(row[2])).unwrap_err();
                    assert_eq!(error.code(), row[1], "{error}");
                }
                "failed" => {
                    let line = String::from_utf8(bytes(row[2])).unwrap();
                    let refusal = match row[1] {
                        "-" => Refusal::Other(line["failed: ".len()..].to_owned()),
                        code => Refusal::Hold(hold_refused(code)),
                    };
                    assert_eq!(refusal.message(), line);
                }
                "hello" => {
                    let line = String::from_utf8(bytes(row[3])).unwrap();
                    assert_eq!(hello(&told(row[1]), &told(row[2])), line);
                }
                "old-hello" => {
                    let line = String::from_utf8(bytes(row[1])).unwrap();
                    let ours = hello(&Told::Nothing, &Told::Nothing);
                    let version = |line: &str| line.split(' ').nth(1).map(str::to_owned);
                    assert_ne!(version(&ours), version(&line));
                }
                "ended" | "supervisor-gone" => {
                    let failures = match row[1] {
                        "-" => Vec::new(),
                        steps => steps.split(',').map(failed_step).collect(),
                    };
                    let lines = if row[0] == "ended" {
                        end_messages(&Ok(Ended { failures }))
                    } else {
                        gone_messages(&Ok(SupervisorGone { failures }))
                    };
                    assert_eq!(lines, [String::from_utf8(bytes(row[2])).unwrap()]);
                }
                "left" => {
                    let leftover = representative(row[1])
                        .unwrap_or_else(|| panic!("no representative for {}", row[1]));
                    let lines = end_messages(&Err(leftover));
                    assert_eq!(lines, [String::from_utf8(bytes(row[2])).unwrap()]);
                }
                "left-program" => {
                    let program = LeftProgram {
                        place: match row[1] {
                            "group" => Place::Group,
                            "outside" => Place::Outside,
                            other => panic!("no place {other}"),
                        },
                        pid: row[2].parse().unwrap(),
                        name: (row[3] != "-").then(|| String::from_utf8(bytes(row[3])).unwrap()),
                    };
                    let left = Leftover {
                        cause: Cause::TreeNotEnded(ProgramsLeft {
                            listed: vec![program],
                            ..Default::default()
                        }),
                        failures: Vec::new(),
                    };
                    let line = end_messages(&Err(left)).swap_remove(0);
                    assert_eq!(line.into_bytes(), bytes(row[4]));
                }
                other => unreachable!("shaped_rows refuses the kind {other}"),
            }
        }
    }

    fn told(cell: &str) -> Told {
        match cell.split_once(':') {
            None if cell == "-" => Told::Nothing,
            None => Told::Value(cell.to_owned()),
            Some((_, "MALFORMED")) => Told::Unread(OsFailure::Malformed),
            Some((_, code)) => {
                let errno = code.strip_prefix("OS_").and_then(|code| code.parse().ok());
                Told::Unread(OsFailure::Errno(errno.unwrap()))
            }
        }
    }

    type Table = HashMap<(String, String), String>;

    fn table() -> (Table, Vec<(bool, Vec<String>)>) {
        let mut table = HashMap::new();
        let mut sequences = Vec::new();
        for row in shaped_rows(include_str!("../protocol-transitions.txt"), TRANSITIONS) {
            let events = || row[1..].iter().map(|event| (*event).to_owned()).collect();
            match row[0] {
                "transition" => {
                    table.insert((row[1].to_owned(), row[2].to_owned()), row[3].to_owned());
                }
                "accept" => sequences.push((true, events())),
                "reject" => sequences.push((false, events())),
                other => unreachable!("shaped_rows refuses the kind {other}"),
            }
        }
        (table, sequences)
    }

    fn accepts(table: &Table, events: &[String]) -> bool {
        let mut phase = "hello".to_owned();
        for event in events {
            match table.get(&(phase.clone(), event.clone())) {
                Some(next) => phase = next.clone(),
                None => return false,
            }
        }
        true
    }

    #[test]
    fn the_table_reads_the_shared_sequences_as_the_server_does() {
        let (table, sequences) = table();
        for (accept, events) in sequences {
            assert_eq!(accepts(&table, &events), accept, "{events:?}");
        }
    }

    #[derive(Default)]
    struct Script {
        reads: VecDeque<Read>,
        written: Vec<String>,
        failed: Option<OsFailure>,
    }

    impl Channel for Script {
        /// Records the moment the server's stop is handed over, so the order of events is what the server sees.
        fn read(&mut self, _wait: Duration) -> Read {
            let next = self.reads.pop_front().unwrap_or(Read::Nothing);
            match &next {
                Read::Bytes(_) => self.written.push("stop".to_owned()),
                Read::Failed(error) => self.failed = Some(error.clone()),
                Read::Closed | Read::Nothing => {}
            }
            next
        }
        fn failure(&self) -> Option<&OsFailure> {
            self.failed.as_ref()
        }
        fn write_message(&mut self, message: &str) {
            let mut reader = Messages::default();
            self.written.extend(reader.push(&frame(message)).unwrap());
        }
    }

    struct Fake {
        turns: u32,
        exits_after: Option<u32>,
        stop: (Option<i32>, StopResult),
        /// Every step before the stop fails.
        refuses: bool,
        stopped_with: Option<Duration>,
    }

    impl Fake {
        fn stopping(stop: (Option<i32>, StopResult)) -> Self {
            Fake {
                turns: 0,
                exits_after: None,
                stop,
                refuses: false,
                stopped_with: None,
            }
        }

        fn step(&self, failure: StopFailure) -> Result<(), StopFailure> {
            if self.refuses { Err(failure) } else { Ok(()) }
        }
    }

    impl Tree for Fake {
        fn tend(&mut self) -> Result<(), StopFailure> {
            self.step(StopFailure::JobRead { error: 1 })
        }
        fn leader_exit(&mut self) -> Result<Option<Exit>, StopFailure> {
            self.step(StopFailure::JobRead { error: 2 })?;
            self.turns += 1;
            Ok(match self.exits_after {
                Some(after) if self.turns > after => Some(Exit::Code(0)),
                _ => None,
            })
        }
        fn interrupt(&mut self) -> Result<(), StopFailure> {
            self.step(StopFailure::JobEnd { error: 3 })
        }
        fn kill_leader(&mut self) -> Result<(), StopFailure> {
            self.step(StopFailure::JobEnd { error: 4 })
        }
        fn stop(&mut self, grace: Duration) -> (Option<Exit>, StopResult) {
            self.stopped_with = Some(grace);
            (self.stop.0.map(Exit::Code), self.stop.1.clone())
        }
    }

    /// Sees whether anybody still holds the file it was made with.
    struct Watch {
        #[cfg(unix)]
        reader: File,
        #[cfg(windows)]
        file: PathBuf,
    }

    #[cfg(unix)]
    impl Watch {
        fn on(name: &str) -> (Self, File) {
            use std::os::unix::{ffi::OsStrExt, fs::OpenOptionsExt};
            let pipe =
                std::env::temp_dir().join(format!("supervisor-{name}-{}", std::process::id()));
            let path = std::ffi::CString::new(pipe.as_os_str().as_bytes()).unwrap();
            // SAFETY: a NUL-terminated path.
            assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
            let mut options = std::fs::OpenOptions::new();
            let reader = options
                .read(true)
                .custom_flags(libc::O_NONBLOCK)
                .open(&pipe);
            let held = std::fs::OpenOptions::new().write(true).open(&pipe);
            std::fs::remove_file(&pipe).unwrap();
            let reader = reader.unwrap();
            (Watch { reader }, held.unwrap())
        }

        fn held(&self) -> bool {
            match std::io::Read::read(&mut &self.reader, &mut [0]) {
                Ok(read) => read > 0,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => true,
                Err(error) => panic!("the pipe could not be read: {error}"),
            }
        }
    }

    #[cfg(windows)]
    impl Watch {
        fn on(name: &str) -> (Self, File) {
            let file =
                std::env::temp_dir().join(format!("supervisor-{name}-{}", std::process::id()));
            let held = open_output(&file).unwrap();
            (Watch { file }, held)
        }

        fn held(&self) -> bool {
            use windows_sys::Win32::Foundation::ERROR_SHARING_VIOLATION;
            let aside = self.file.with_extension("aside");
            match std::fs::rename(&self.file, &aside) {
                Ok(()) => {
                    std::fs::rename(&aside, &self.file).unwrap();
                    false
                }
                Err(error) => {
                    assert_eq!(error.raw_os_error(), Some(ERROR_SHARING_VIOLATION as i32));
                    true
                }
            }
        }
    }

    #[cfg(windows)]
    impl Drop for Watch {
        fn drop(&mut self) {
            std::fs::remove_file(&self.file).unwrap();
        }
    }

    /// Notes, at every step of a run, whether the witness is still held.
    struct Noting<'a, T> {
        inner: T,
        watch: &'a Watch,
        seen: &'a RefCell<Vec<(&'static str, bool)>>,
    }

    impl<T> Noting<'_, T> {
        fn note(&self, step: &'static str) {
            self.seen.borrow_mut().push((step, self.watch.held()));
        }
    }

    impl Channel for Noting<'_, Script> {
        fn read(&mut self, wait: Duration) -> Read {
            self.inner.read(wait)
        }
        fn failure(&self) -> Option<&OsFailure> {
            self.inner.failure()
        }
        fn write_message(&mut self, message: &str) {
            self.note("answer");
            self.inner.write_message(message);
        }
    }

    impl Tree for Noting<'_, Fake> {
        fn leader_exit(&mut self) -> Result<Option<Exit>, StopFailure> {
            self.note("look");
            self.inner.leader_exit()
        }
        fn interrupt(&mut self) -> Result<(), StopFailure> {
            self.inner.interrupt()
        }
        fn kill_leader(&mut self) -> Result<(), StopFailure> {
            self.inner.kill_leader()
        }
        fn stop(&mut self, grace: Duration) -> (Option<Exit>, StopResult) {
            self.note("stop");
            self.inner.stop(grace)
        }
    }

    #[test]
    fn the_witness_is_held_until_the_stop_is_answered_whether_or_not_the_tree_ended() {
        let left = Err(Leftover {
            cause: Cause::Unchecked { left: 1 },
            failures: Vec::new(),
        });
        for (name, result) in [("witness-ended", ended()), ("witness-left", left)] {
            let (watch, held) = Watch::on(name);
            let seen = RefCell::default();
            let mut channel = Noting {
                inner: Script {
                    reads: VecDeque::from([Read::Nothing, Read::Closed]),
                    ..Default::default()
                },
                watch: &watch,
                seen: &seen,
            };
            let mut tree = Noting {
                inner: Fake {
                    exits_after: Some(1),
                    ..Fake::stopping((None, result.clone()))
                },
                watch: &watch,
                seen: &seen,
            };
            supervise(&mut channel, &mut tree, &Never, started(&[]), Some(held));
            let told = end_messages(&result).swap_remove(0);
            assert_eq!(channel.inner.written, ["exit 0".to_owned(), told]);
            let steps = ["look", "look", "answer", "stop", "answer"].map(|step| (step, true));
            assert_eq!(*seen.borrow(), steps, "{name}");
            assert!(!watch.held(), "{name}");
        }
    }

    struct Never;
    impl Termination for Never {
        fn requested(&self) -> bool {
            false
        }
    }

    fn started(waiting: &[&str]) -> Start {
        Start {
            env: Vec::new(),
            stopping: Stopping::default(),
            interrupt_pipe: None,
            restricted: false,
            output: None,
            witness: None,
            marker: None,
            record: None,
            rest: Messages::default(),
            waiting: waiting.iter().map(|&message| message.to_owned()).collect(),
        }
    }

    fn ended() -> StopResult {
        Ok(Ended::default())
    }

    /// The answers after `waiting`, sent with the start, and `reads`, with the exit code.
    fn answers(
        waiting: &[&str],
        reads: Vec<Read>,
        refuses: bool,
        stop: (Option<i32>, StopResult),
    ) -> (Vec<String>, i32) {
        let mut channel = Script {
            reads: reads.into(),
            ..Default::default()
        };
        let mut tree = Fake {
            refuses,
            ..Fake::stopping(stop)
        };
        let code = supervise(&mut channel, &mut tree, &Never, started(waiting), None);
        (channel.written, code)
    }

    #[test]
    fn the_record_named_after_the_run_s_marker_is_kept_for_its_end() {
        let record = std::env::temp_dir().join("abc.json");
        let mut bytes = frame("marker abc");
        bytes.extend(frame(&format!("record {}", record.display())));
        bytes.extend(frame("start"));
        let mut channel = Script {
            reads: VecDeque::from([Read::Bytes(bytes)]),
            ..Default::default()
        };
        match read_start(&mut channel, &Never) {
            StartRequest::Start(start) => assert_eq!(start.record, Some(record)),
            _ => panic!("the request starts a program"),
        }
    }

    /// Whether the record is left after the tree is stopped for this reason, and the exit code.
    fn record_after(
        name: &str,
        termination: &impl Termination,
        reads: Vec<Read>,
        stop: (Option<i32>, StopResult),
    ) -> (bool, i32) {
        let folder = std::env::temp_dir().join(format!("supervisor-{name}-{}", std::process::id()));
        std::fs::create_dir(&folder).unwrap();
        let record = folder.join("abc.json");
        std::fs::write(&record, "{}").unwrap();
        let start = Start {
            record: Some(record.clone()),
            ..started(&[])
        };
        let mut channel = Script {
            reads: reads.into(),
            ..Default::default()
        };
        let code = supervise(
            &mut channel,
            &mut Fake::stopping(stop),
            termination,
            start,
            None,
        );
        let left = record.exists();
        std::fs::remove_dir_all(&folder).unwrap();
        (left, code)
    }

    struct Always;
    impl Termination for Always {
        fn requested(&self) -> bool {
            true
        }
    }

    #[test]
    fn a_supervisor_removes_its_record_only_when_its_server_is_gone_and_its_tree_ended() {
        let ends = || (Some(0), ended());
        let leaves = || {
            let cause = Cause::Unchecked { left: 1 };
            let failures = Vec::new();
            (Some(0), Err(Leftover { cause, failures }))
        };
        let gone = || vec![Read::Closed];
        assert_eq!(record_after("gone", &Never, gone(), ends()), (false, 0));
        assert_eq!(record_after("left", &Never, gone(), leaves()), (true, 1));
        let asked = vec![Read::Bytes(frame("stop 0"))];
        assert_eq!(record_after("asked", &Never, asked, ends()), (true, 0));
        assert_eq!(record_after("term", &Always, gone(), ends()), (true, 0));
        let broken = vec![Read::Failed(OsFailure::NotUtf8)];
        assert_eq!(record_after("fault", &Never, broken, ends()), (true, FAULT));
    }

    /// The grace the tree is stopped with, and how many of these reads the supervisor made before.
    fn stopped(
        stopping: Stopping,
        termination: &impl Termination,
        reads: Vec<Read>,
    ) -> (Option<Duration>, usize) {
        let given = reads.len();
        let mut channel = Script {
            reads: reads.into(),
            ..Default::default()
        };
        let mut tree = Fake::stopping((Some(0), ended()));
        let start = Start {
            stopping,
            ..started(&[])
        };
        supervise(&mut channel, &mut tree, termination, start, None);
        (tree.stopped_with, given - channel.reads.len())
    }

    #[test]
    fn a_tree_stopped_by_an_interrupt_waits_out_a_termination_signal_until_its_server_is_gone() {
        let own = Duration::from_secs(10);
        let by_interrupt = Stopping {
            first: First::InterruptProgram,
            grace: own,
        };
        let then = |last| vec![Read::Nothing, Read::Nothing, last];
        assert_eq!(
            stopped(by_interrupt, &Always, then(Read::Closed)),
            (Some(own), 3)
        );
        let broken = Read::Failed(OsFailure::NotUtf8);
        assert_eq!(stopped(by_interrupt, &Always, then(broken)), (Some(own), 3));
        let asked = Read::Bytes(frame("stop 30000"));
        assert_eq!(
            stopped(by_interrupt, &Always, then(asked)),
            (Some(Duration::from_secs(30)), 3)
        );
        assert_eq!(
            stopped(Stopping::default(), &Always, then(Read::Closed)),
            (Some(DEFAULT_GRACE), 0)
        );
    }

    #[test]
    fn a_message_this_protocol_does_not_have_ends_the_tree_and_is_told() {
        for (message, why) in [
            ("halt SECRET=1", "the message \"halt\" is not allowed here"),
            ("stop", "the message \"stop\" is not allowed here"),
            (
                "stop soon",
                "\"stop\" came without a whole number of milliseconds",
            ),
            (
                "interrupt now",
                "the message \"interrupt\" is not allowed here",
            ),
        ] {
            let told = vec![
                "exit 0".to_owned(),
                format!("ended MESSAGE_REFUSED: the server broke the protocol: {why}"),
            ];
            assert_eq!(
                answers(&[message], Vec::new(), false, (Some(0), ended())),
                (told, FAULT),
                "{message}"
            );
        }
        let (written, code) = answers(
            &[],
            vec![Read::Bytes(b"halt".to_vec())],
            false,
            (Some(0), ended()),
        );
        assert_eq!(
            written.last().map(String::as_str),
            Some(
                "ended MESSAGE_REFUSED: the server broke the protocol: malformed control message: it does not start with its length"
            )
        );
        assert_eq!(code, FAULT);
    }

    #[test]
    fn a_channel_that_fails_is_told_apart_from_the_server_s_end() {
        let stop = || (Some(0), ended());
        assert_eq!(
            answers(&[], vec![Read::Closed], false, stop()),
            (vec!["exit 0".to_owned(), "ended".to_owned()], 0)
        );
        assert_eq!(
            answers(&[], vec![Read::Failed(OsFailure::NotUtf8)], false, stop()),
            (
                vec![
                    "exit 0".to_owned(),
                    "ended CHANNEL_FAILED: the control channel failed: stream did not contain valid UTF-8"
                        .to_owned()
                ],
                FAULT
            )
        );
    }

    #[test]
    fn what_failed_before_the_stop_is_told_with_its_answer() {
        let (written, code) = answers(
            &["interrupt", "kill-leader"],
            vec![Read::Bytes(frame("stop 0"))],
            true,
            (Some(0), ended()),
        );
        assert_eq!(
            written.last().map(String::as_str),
            Some(
                "ended SIGNAL_REFUSED,LOOK_FAILED: the job object could not be ended: error 3; the job object could not be ended: error 4; the job object could not be read: error 1; the job object could not be read: error 2"
            )
        );
        assert_eq!(code, 0);
    }

    /// The events the server sees, in order; hello and ok come before `supervise`.
    fn events(
        stop_after_reads: usize,
        exits_after: Option<u32>,
        stop: (Option<i32>, StopResult),
    ) -> Vec<String> {
        let mut reads: VecDeque<Read> = (0..stop_after_reads).map(|_| Read::Nothing).collect();
        reads.push_back(Read::Bytes(frame("stop 0")));
        let mut channel = Script {
            reads,
            ..Default::default()
        };
        let mut tree = Fake {
            exits_after,
            ..Fake::stopping(stop)
        };
        supervise(&mut channel, &mut tree, &Never, started(&[]), None);
        let kind = |message: &String| {
            if message.starts_with("exit") {
                "exit".to_owned()
            } else {
                message.split([' ', ':']).next().unwrap().to_owned()
            }
        };
        ["hello".to_owned(), "ok".to_owned()]
            .into_iter()
            .chain(channel.written.iter().map(kind))
            .collect()
    }

    #[test]
    fn what_the_supervisor_writes_keeps_to_the_table() {
        let (table, _) = table();
        for (case, written) in [
            (
                "the program ends, then the stop",
                events(3, Some(0), (None, ended())),
            ),
            (
                "the stop, then the program's end",
                events(0, None, (Some(0), ended())),
            ),
            (
                "the stop leaves programs",
                events(
                    0,
                    None,
                    (
                        None,
                        Err(Leftover {
                            cause: Cause::TreeNotEnded(ProgramsLeft {
                                listed: [Place::Group, Place::Outside]
                                    .map(|place| LeftProgram {
                                        place,
                                        pid: 9,
                                        name: None,
                                    })
                                    .into(),
                                group: 1,
                                outside: 1,
                                unchecked: 0,
                            }),
                            failures: Vec::new(),
                        }),
                    ),
                ),
            ),
            (
                "the stop ends the tree but cannot read the program's end",
                events(0, None, (None, ended())),
            ),
        ] {
            assert!(accepts(&table, &written), "{case}: {written:?}");
        }
        assert_eq!(
            events(0, None, (None, ended())).last().unwrap(),
            "left",
            "no `ended` without the program's end"
        );
    }

    #[test]
    fn the_stop_without_the_program_s_end_is_pinned() {
        let mut channel = Script {
            reads: VecDeque::from([Read::Bytes(frame("stop 0"))]),
            ..Default::default()
        };
        let mut tree = Fake::stopping((None, ended()));
        supervise(&mut channel, &mut tree, &Never, started(&[]), None);
        assert_eq!(
            channel.written.last().map(String::as_str),
            Some("left PROGRAM_END_UNREAD: unknown (the program's end could not be read)")
        );
    }

    #[test]
    fn the_start_request_refuses_entries_the_program_cannot_get() {
        for entry in [
            "env A",
            "env =x",
            "env A=x\0y",
            "halt",
            "clean up",
            "stop 5",
        ] {
            let mut channel = Script {
                reads: VecDeque::from([Read::Bytes(frame(entry))]),
                ..Default::default()
            };
            assert!(
                matches!(read_start(&mut channel, &Never), StartRequest::Refused(_)),
                "{entry:?}"
            );
        }
        let mut bytes = frame("env A=one\ntwo");
        bytes.extend(frame("start"));
        bytes.extend(frame("stop 5"));
        let mut channel = Script {
            reads: VecDeque::from([Read::Bytes(bytes)]),
            ..Default::default()
        };
        match read_start(&mut channel, &Never) {
            StartRequest::Start(start) => {
                assert_eq!(start.env, vec![("A".to_owned(), "one\ntwo".to_owned())]);
                assert_eq!(start.waiting, vec!["stop 5".to_owned()]);
            }
            _ => panic!("the start request was not read"),
        }
    }

    fn request(messages: &[&str]) -> StartRequest {
        let bytes = messages.iter().flat_map(|message| frame(message)).collect();
        let mut channel = Script {
            reads: VecDeque::from([Read::Bytes(bytes)]),
            ..Default::default()
        };
        read_start(&mut channel, &Never)
    }

    #[test]
    fn the_start_request_tells_how_the_tree_is_stopped_and_where_its_output_goes() {
        let file = std::env::temp_dir().join("output.log");
        let output = format!("output {}", file.display());
        match request(&["stop-by interrupt 10000", &output, "start"]) {
            StartRequest::Start(start) => {
                assert_eq!(
                    start.stopping,
                    Stopping {
                        first: First::InterruptProgram,
                        grace: Duration::from_secs(10),
                    }
                );
                assert_eq!(start.output, Some(file));
            }
            _ => panic!("the start request was not read"),
        }
        match request(&["start"]) {
            StartRequest::Start(start) => {
                assert_eq!(start.stopping, Stopping::default());
                assert_eq!(start.output, None);
            }
            _ => panic!("the start request was not read"),
        }
        for wrong in [
            "stop-by interrupt",
            "stop-by interrupt soon",
            "stop-by interrupt -1",
            "stop-by terminate 5",
            "stop-by",
            "output output.log",
            "output",
            "restricted now",
        ] {
            assert!(
                matches!(request(&[wrong, "start"]), StartRequest::Refused(_)),
                "{wrong}"
            );
        }
    }

    #[test]
    fn only_a_windows_start_names_an_interrupt_pipe_or_restricted_rights() {
        let messages = [
            r"interrupt-pipe 2 \\.\pipe\pgsignal_",
            "restricted",
            "start",
        ];
        match request(&messages) {
            StartRequest::Start(start) if cfg!(windows) => {
                assert!(start.restricted);
                assert_eq!(
                    start.interrupt_pipe,
                    Some(InterruptPipe {
                        prefix: r"\\.\pipe\pgsignal_".to_owned(),
                        byte: 2,
                    })
                );
            }
            StartRequest::Refused(_) if cfg!(unix) => {}
            _ => panic!("the request was not read as this system's"),
        }
        assert!(
            matches!(request(&["restricted", "start"]), StartRequest::Refused(_)) == cfg!(unix)
        );
    }

    #[test]
    fn a_start_names_one_stream_to_hold_and_only_one_this_system_can() {
        let file = std::env::temp_dir().join("output.log");
        let output = format!("output {}", file.display());
        let (own, other, stream) = if cfg!(windows) {
            (
                "hold-for-stop output",
                "hold-for-stop input",
                Witness::Output,
            )
        } else {
            (
                "hold-for-stop input",
                "hold-for-stop output",
                Witness::Input,
            )
        };
        match request(&[&output, own, "start"]) {
            StartRequest::Start(start) => assert_eq!(start.witness, Some(stream)),
            _ => panic!("the start request was not read"),
        }
        match request(&[&output, "start"]) {
            StartRequest::Start(start) => assert_eq!(start.witness, None),
            _ => panic!("the start request was not read"),
        }
        for wrong in [
            &[output.as_str(), other, "start"][..],
            &[&output, own, own, "start"],
            &[&output, "hold-for-stop", "start"],
            &[&output, "hold-for-stop error", "start"],
            &[own, "marker abc", "recorded 4242 77", "clean"],
        ] {
            assert!(
                matches!(request(wrong), StartRequest::Refused(_)),
                "{wrong:?}"
            );
        }
        for wrong in [other, "hold-for-stop error"] {
            assert!(
                matches!(
                    request(&[wrong, "start"]),
                    StartRequest::Refused(Refusal::Hold(HoldRefused::Unsupported))
                ),
                "{wrong:?}"
            );
        }
        // Only an output file can be missing: the input is looked at when the program starts.
        assert_eq!(
            matches!(request(&[own, "start"]), StartRequest::Refused(_)),
            cfg!(windows)
        );
    }

    #[test]
    fn an_interrupt_pipe_is_a_byte_and_the_start_of_a_local_pipe_s_name() {
        assert!(interrupt_pipe(r"2 \\.\pipe\pgsignal_").is_ok());
        for wrong in [
            r"\\.\pipe\pgsignal_",
            r"256 \\.\pipe\pgsignal_",
            r"2 \\other\pipe\pgsignal_",
            r"2 \\.\pipe\",
            r"2 \\.\pipe\a\b",
            "2 pgsignal_",
        ] {
            assert!(interrupt_pipe(wrong).is_err(), "{wrong}");
        }
    }

    #[test]
    fn the_output_goes_after_what_the_file_holds() {
        let file = std::env::temp_dir().join(format!("supervisor-output-{}", std::process::id()));
        std::fs::write(&file, "before ").unwrap();
        open_output(&file).unwrap().write_all(b"after").unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "before after");
        std::fs::remove_file(&file).unwrap();
        drop(open_output(&file).unwrap());
        #[cfg(unix)]
        assert_eq!(
            std::os::unix::fs::PermissionsExt::mode(
                &std::fs::metadata(&file).unwrap().permissions()
            ) & 0o777,
            0o600
        );
        std::fs::remove_file(&file).unwrap();
    }

    // Whether embedded Postgres holds its folder is seen by this (`packages/db/src/cluster-use.ts`).
    #[cfg(windows)]
    #[test]
    fn an_open_output_keeps_its_name_unlike_a_file_opened_with_shared_delete() {
        use windows_sys::Win32::Foundation::ERROR_SHARING_VIOLATION;

        let file = std::env::temp_dir().join(format!("supervisor-held-{}", std::process::id()));
        let aside = file.with_extension("aside");

        let output = open_output(&file).unwrap();
        let refused = std::fs::rename(&file, &aside).unwrap_err();
        assert_eq!(refused.raw_os_error(), Some(ERROR_SHARING_VIOLATION as i32));
        drop(output);
        std::fs::rename(&file, &aside).unwrap();

        let shared = std::fs::File::open(&aside).unwrap();
        std::fs::rename(&aside, &file).unwrap();
        drop(shared);
        std::fs::remove_file(&file).unwrap();
    }

    #[test]
    fn the_restart_recovery_asks_for_a_clean_with_the_run_s_marker() {
        let read = |messages: &[&str]| {
            let mut bytes = Vec::new();
            for message in messages {
                bytes.extend(frame(message));
            }
            let mut channel = Script {
                reads: VecDeque::from([Read::Bytes(bytes)]),
                ..Default::default()
            };
            read_start(&mut channel, &Never)
        };
        match read(&["marker abc", "recorded 4242 77", "clean"]) {
            StartRequest::Clean(clean) => {
                assert_eq!(clean.marker, "abc");
                assert_eq!(clean.recorded, (4242, 77));
            }
            _ => panic!("the clean request was not read"),
        }
        match read(&["env BABOJUBOT_PROCESS_LEASE=abc", "marker abc", "start"]) {
            StartRequest::Start(start) => assert_eq!(start.marker.as_deref(), Some("abc")),
            _ => panic!("the start request was not read"),
        }
        for refused in [
            &["clean"][..],
            &["marker abc", "clean"],
            &["recorded 4242 77", "clean"],
            &["marker ", "recorded 4242 77", "clean"],
            &["marker abc", "recorded 1 5", "clean"],
            &["marker abc", "recorded 42", "clean"],
            &["marker abc", "since 12", "recorded 4242 77", "clean"],
            &["record /records/abc.json", "marker abc", "start"],
            &["record /records/4711.json", "start"],
            &["marker abc", "record abc.json", "start"],
            &["marker abc", "record /records/4711.json", "start"],
            &["marker abc", "record /records/abc.json.tmp", "start"],
        ] {
            assert!(
                matches!(read(refused), StartRequest::Refused(_)),
                "{refused:?}"
            );
        }
    }
}
