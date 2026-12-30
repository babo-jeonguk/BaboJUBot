//! Windows has no process groups (nothing finds what an ended program left), so the program runs in a job object.

use crate::attempt;
use crate::leftover::{
    Cause, Ended, Leftover, OsFailure, StopFailure, StopResult, after_failures, gone_messages,
};
use crate::protocol::{
    self, Channel, Exit, HoldRefused, InterruptPipe, Read, Refusal, Termination, Tree, Witness,
};
use crate::recorded::{self, Recorded};
use std::ffi::c_void;
use std::fs::File;
use std::mem::{size_of, zeroed};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::{null, null_mut};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_ACCESS_DENIED, ERROR_BAD_PIPE, ERROR_BROKEN_PIPE, ERROR_FILE_NOT_FOUND,
    ERROR_INVALID_DATA, ERROR_INVALID_PARAMETER, ERROR_NO_DATA, ERROR_PATH_NOT_FOUND,
    ERROR_PIPE_NOT_CONNECTED, FILETIME, GENERIC_ALL, GetHandleInformation, GetLastError, HANDLE,
    HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE, SetHandleInformation, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::{
    ACL, ACL_REVISION, AddAccessAllowedAce, CreateRestrictedToken, CreateWellKnownSid,
    DISABLE_MAX_PRIVILEGE, GetTokenInformation, InitializeAcl, PSID, SID_AND_ATTRIBUTES,
    SetTokenInformation, TOKEN_ADJUST_DEFAULT, TOKEN_ASSIGN_PRIMARY, TOKEN_DEFAULT_DACL,
    TOKEN_DUPLICATE, TOKEN_QUERY, TOKEN_USER, TokenDefaultDacl, TokenUser, WELL_KNOWN_SID_TYPE,
    WinBuiltinAdministratorsSid, WinBuiltinPowerUsersSid, WinLocalSystemSid,
};
use windows_sys::Win32::Storage::FileSystem::{ReadFile, WriteFile};
use windows_sys::Win32::System::Console::{
    GetStdHandle, STD_ERROR_HANDLE, STD_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, SetStdHandle,
};
use windows_sys::Win32::System::Environment::{GetCommandLineW, SetEnvironmentVariableW};
use windows_sys::Win32::System::JobObjects::{
    CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectBasicAccountingInformation,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    TerminateJobObject,
};
use windows_sys::Win32::System::Pipes::{CallNamedPipeW, PeekNamedPipe};
use windows_sys::Win32::System::Threading::{
    CREATE_NO_WINDOW, CreateProcessAsUserW, CreateProcessW, DeleteProcThreadAttributeList,
    EXTENDED_STARTUPINFO_PRESENT, GetCurrentProcess, GetExitCodeProcess, GetProcessTimes,
    GetStartupInfoW, InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST, OpenProcess,
    OpenProcessToken, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_JOB_LIST,
    PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    STARTF_USESHOWWINDOW, STARTF_USESTDHANDLES, STARTUPINFOEXW, STARTUPINFOW, Sleep,
    TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject,
};

const STANDARD: [STD_HANDLE; 3] = [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE];

fn usable(handle: HANDLE) -> bool {
    !handle.is_null() && handle != INVALID_HANDLE_VALUE
}

/// A handle from the C runtime's handle table that Node.js (libuv) passes in `lpReserved2`: an int count, then count flag bytes,
/// then count handles, packed without padding.
fn runtime_handle(index: usize) -> Option<HANDLE> {
    // SAFETY: GetStartupInfoW fills the zeroed structure.
    let startup = unsafe {
        let mut startup: STARTUPINFOW = zeroed();
        startup.cb = size_of::<STARTUPINFOW>() as u32;
        GetStartupInfoW(&mut startup);
        startup
    };
    let table = startup.lpReserved2;
    let size = usize::from(startup.cbReserved2);
    if table.is_null() || size < 4 {
        return None;
    }
    // SAFETY: the table holds at least the count (checked above).
    let count = usize::try_from(unsafe { table.cast::<i32>().read_unaligned() }).ok()?;
    if count <= index || size < 4 + count + count * size_of::<usize>() {
        return None;
    }
    // SAFETY: the slot is inside the table (checked above).
    let handle = unsafe {
        table
            .add(4 + count + index * size_of::<usize>())
            .cast::<usize>()
            .read_unaligned()
    } as HANDLE;
    usable(handle).then_some(handle)
}

struct Control {
    handle: HANDLE,
    failed: Option<OsFailure>,
}

fn server_gone(error: &std::io::Error) -> bool {
    let code = error
        .raw_os_error()
        .and_then(|code| u32::try_from(code).ok());
    matches!(
        code,
        Some(ERROR_BROKEN_PIPE | ERROR_NO_DATA | ERROR_PIPE_NOT_CONNECTED)
    )
}

impl Control {
    fn on(handle: HANDLE) -> Self {
        Self {
            handle,
            failed: None,
        }
    }

    fn broke(&mut self, error: std::io::Error) -> Read {
        if server_gone(&error) {
            return Read::Closed;
        }
        let failure = OsFailure::from_io(error);
        self.failed = Some(failure.clone());
        Read::Failed(failure)
    }

    /// The channel must be there, and it must not reach the program: its end is how the supervisor learns that the server is gone.
    fn open() -> Result<Self, &'static str> {
        let handle = runtime_handle(3).ok_or("the supervisor was not given a control channel")?;
        let mut flags = 0;
        // SAFETY: valid handle and pointer.
        let kept = unsafe {
            SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) != 0
                && GetHandleInformation(handle, &mut flags) != 0
                && flags & HANDLE_FLAG_INHERIT == 0
        };
        if !kept {
            return Err("the control channel could not be kept from the program");
        }
        Ok(Self::on(handle))
    }
}

impl Channel for Control {
    fn read(&mut self, wait: Duration) -> Read {
        if let Some(failure) = &self.failed {
            return Read::Failed(failure.clone());
        }
        let mut available = 0;
        // SAFETY: valid handle and pointer; no buffer is read.
        if unsafe {
            PeekNamedPipe(
                self.handle,
                null_mut(),
                0,
                null_mut(),
                &mut available,
                null_mut(),
            )
        } == 0
        {
            return self.broke(std::io::Error::last_os_error());
        }
        if available == 0 {
            // SAFETY: Sleep has no memory effects.
            unsafe { Sleep(u32::try_from(wait.as_millis()).unwrap_or(u32::MAX)) };
            return Read::Nothing;
        }
        let mut buffer = vec![0u8; available.min(4096) as usize];
        let mut read = 0;
        // SAFETY: the buffer is valid for its length.
        if unsafe {
            ReadFile(
                self.handle,
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                &mut read,
                null_mut(),
            )
        } == 0
        {
            return self.broke(std::io::Error::last_os_error());
        }
        buffer.truncate(read as usize);
        Read::Bytes(buffer)
    }

    fn failure(&self) -> Option<&OsFailure> {
        self.failed.as_ref()
    }

    fn write_message(&mut self, message: &str) {
        let bytes = protocol::frame(message);
        let mut written = 0;
        while written < bytes.len() {
            let mut count = 0;
            let rest = &bytes[written..];
            // SAFETY: the range is inside the buffer.
            let sent = unsafe {
                WriteFile(
                    self.handle,
                    rest.as_ptr(),
                    rest.len() as u32,
                    &mut count,
                    null_mut(),
                )
            };
            if sent == 0 || count == 0 {
                self.broke(if sent == 0 {
                    std::io::Error::last_os_error()
                } else {
                    std::io::ErrorKind::WriteZero.into()
                });
                return;
            }
            written += count as usize;
        }
    }
}

enum StartFailure {
    Failed(String),
    NotHeld(HoldRefused),
    NotStarted(&'static str, String),
}

fn last_error() -> u32 {
    // SAFETY: GetLastError has no memory effects.
    unsafe { GetLastError() }
}

fn decode_hex(text: &[u16]) -> Option<Vec<u8>> {
    let digit = |unit: u16| char::from_u32(u32::from(unit))?.to_digit(16);
    if !text.len().is_multiple_of(2) {
        return None;
    }
    text.chunks(2)
        .map(|pair| Some((digit(pair[0])? * 16 + digit(pair[1])?) as u8))
        .collect()
}

/// Splits `<this program> <application path as UTF-8 hex> <rest>` without unquoting the rest, so the program gets the
/// exact command line the server built.
fn arguments() -> Result<(Vec<u16>, Vec<u16>), StartFailure> {
    // SAFETY: GetCommandLineW returns a NUL-terminated string that lives as long as the process.
    let line: Vec<u16> = unsafe {
        let start = GetCommandLineW();
        let mut length = 0;
        while *start.add(length) != 0 {
            length += 1;
        }
        std::slice::from_raw_parts(start, length).to_vec()
    };
    let space = |unit: u16| unit == u16::from(b' ') || unit == u16::from(b'\t');
    let mut i = 0;
    if line.first() == Some(&u16::from(b'"')) {
        i = line[1..]
            .iter()
            .position(|&unit| unit == u16::from(b'"'))
            .map_or(line.len(), |close| close + 2);
    }
    while i < line.len() && !space(line[i]) {
        i += 1;
    }
    while i < line.len() && space(line[i]) {
        i += 1;
    }
    let start = i;
    while i < line.len() && !space(line[i]) {
        i += 1;
    }
    let encoded = &line[start..i];
    if i < line.len() {
        i += 1;
    }
    let application = decode_hex(encoded)
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .ok_or_else(|| {
            StartFailure::Failed("the supervisor's command line could not be read".to_owned())
        })?;
    let command_line = &line[i..];
    if application.is_empty() || command_line.is_empty() {
        return Err(StartFailure::Failed(
            "the supervisor was not given a program".to_owned(),
        ));
    }
    let mut application: Vec<u16> = application.encode_utf16().collect();
    application.push(0);
    let mut command_line = command_line.to_vec();
    command_line.push(0);
    Ok((application, command_line))
}

/// Unnamed and not inheritable, so only this program holds the job; with no breakaway flag, nothing in it can leave.
fn kill_on_close_job() -> Result<OwnedHandle, StartFailure> {
    // SAFETY: null attributes and name.
    let job = unsafe { CreateJobObjectW(null(), null()) };
    if job.is_null() {
        return Err(StartFailure::Failed(format!(
            "a job object could not be made (error {})",
            last_error()
        )));
    }
    // SAFETY: a new handle, which nothing else owns.
    let job = unsafe { OwnedHandle::from_raw_handle(job) };
    // SAFETY: a zeroed limit structure is valid.
    let mut limit: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    limit.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let size = size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32;
    // SAFETY: the structure is valid for `size`.
    let set = unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&raw const limit).cast::<c_void>(),
            size,
        )
    };
    if set == 0 {
        return Err(StartFailure::Failed(format!(
            "a job object could not be set to end its programs (error {})",
            last_error()
        )));
    }
    Ok(job)
}

/// The program's input, output and error output. `output` takes the place of the last two.
fn program_streams(output: Option<&File>) -> [HANDLE; 3] {
    STANDARD.map(|which| match output {
        Some(file) if which != STD_INPUT_HANDLE => file.as_raw_handle(),
        // SAFETY: GetStdHandle has no memory effects.
        _ => unsafe { GetStdHandle(which) },
    })
}

/// Only a handle named here reaches the program, and only one it may inherit can be named.
fn inherited(streams: [HANDLE; 3]) -> Vec<HANDLE> {
    let mut handles: Vec<HANDLE> = Vec::new();
    for handle in streams {
        if !usable(handle) || handles.contains(&handle) {
            continue;
        }
        let mut flags = 0;
        // SAFETY: valid handle and pointer.
        let inheritable = unsafe {
            GetHandleInformation(handle, &mut flags) != 0
                && (flags & HANDLE_FLAG_INHERIT != 0
                    || SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) != 0)
        };
        if inheritable {
            handles.push(handle);
        }
    }
    handles
}

struct Attributes {
    // usize elements keep the list pointer-aligned.
    buffer: Vec<usize>,
}

impl Attributes {
    fn new(job: &HANDLE, handles: &[HANDLE]) -> Result<Self, StartFailure> {
        let count = if handles.is_empty() { 1 } else { 2 };
        let mut size = 0;
        // SAFETY: a null list asks for the size needed.
        unsafe { InitializeProcThreadAttributeList(null_mut(), count, 0, &mut size) };
        let mut attributes = Self {
            buffer: vec![0; size.div_ceil(size_of::<usize>())],
        };
        let failed = |what: &str| {
            StartFailure::Failed(format!(
                "the program's {what} could not be set (error {})",
                last_error()
            ))
        };
        // SAFETY: the buffer is at least `size` bytes.
        if unsafe { InitializeProcThreadAttributeList(attributes.list(), count, 0, &mut size) } == 0
        {
            attributes.buffer.clear();
            return Err(failed("start attributes"));
        }
        // SAFETY: the values outlive the list's use in CreateProcessW (the caller keeps them).
        let set = unsafe {
            UpdateProcThreadAttribute(
                attributes.list(),
                0,
                PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
                (job as *const HANDLE).cast(),
                size_of::<HANDLE>(),
                null_mut(),
                null(),
            )
        };
        if set == 0 {
            return Err(failed("job object"));
        }
        if !handles.is_empty() {
            // SAFETY: as above.
            let set = unsafe {
                UpdateProcThreadAttribute(
                    attributes.list(),
                    0,
                    PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                    handles.as_ptr().cast(),
                    size_of_val(handles),
                    null_mut(),
                    null(),
                )
            };
            if set == 0 {
                return Err(failed("inherited handles"));
            }
        }
        Ok(attributes)
    }

    fn list(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.buffer.as_mut_ptr().cast()
    }
}

impl Drop for Attributes {
    fn drop(&mut self) {
        if !self.buffer.is_empty() {
            // SAFETY: the list was initialized.
            unsafe { DeleteProcThreadAttributeList(self.list()) };
        }
    }
}

struct Job {
    job: OwnedHandle,
    process: HANDLE,
    pid: u32,
    interrupt: Option<InterruptPipe>,
}

/// How long an interrupt waits for a free instance of the program's pipe. The answer has no limit here: a program that took the
/// byte and gives no answer is ended with this program, once the server's own limit for the stop is over.
const INTERRUPT_WAIT_MS: u32 = 1000;

/// Writes one byte to the pipe and reads the same byte back.
fn send_interrupt(pipe: &InterruptPipe, pid: u32) -> Result<(), u32> {
    let name: Vec<u16> = format!("{}{pid}", pipe.prefix)
        .encode_utf16()
        .chain([0])
        .collect();
    let mut answer = 0u8;
    let mut read = 0;
    // SAFETY: a NUL-terminated name, and buffers valid for the one byte each is said to hold.
    let sent = unsafe {
        CallNamedPipeW(
            name.as_ptr(),
            (&raw const pipe.byte).cast(),
            1,
            (&raw mut answer).cast(),
            1,
            &mut read,
            INTERRUPT_WAIT_MS,
        )
    };
    if sent == 0 {
        return match last_error() {
            // The pipe closes under the call while the program is ending.
            ERROR_BROKEN_PIPE | ERROR_BAD_PIPE => Ok(()),
            error => Err(error),
        };
    }
    if read == 1 && answer == pipe.byte {
        Ok(())
    } else {
        Err(ERROR_INVALID_DATA)
    }
}

impl Job {
    fn exit(&self) -> Result<Option<Exit>, StopFailure> {
        let ended = ended_within(self.process, Duration::ZERO)
            .map_err(|error| StopFailure::ProgramWait { error })?;
        if !ended {
            return Ok(None);
        }
        let mut code = 1;
        // SAFETY: valid handle and pointer.
        if unsafe { GetExitCodeProcess(self.process, &mut code) } == 0 {
            // The end could not be read: it is not taken as a code (a stop then answers that the end is unknown).
            return Err(StopFailure::ProgramExitRead {
                error: last_error(),
            });
        }
        Ok(Some(Exit::Code(code as i32)))
    }

    fn active(&self) -> Result<u32, StopFailure> {
        // SAFETY: a zeroed structure is valid; the call fills it.
        let mut accounting: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { zeroed() };
        let size = size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32;
        // SAFETY: the structure is valid for `size`.
        let read = unsafe {
            QueryInformationJobObject(
                self.job.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                (&raw mut accounting).cast(),
                size,
                null_mut(),
            )
        };
        if read == 0 {
            return Err(StopFailure::JobRead {
                error: last_error(),
            });
        }
        Ok(accounting.ActiveProcesses)
    }

    /// The job counts a process out before the process's handle is signalled, so an emptied job does not yet mean the
    /// program's end can be read.
    fn wait_for_program(&self, deadline: Instant) -> Result<bool, StopFailure> {
        let left = deadline.saturating_duration_since(Instant::now());
        ended_within(self.process, left).map_err(|error| StopFailure::ProgramWait { error })
    }
}

/// Whether the process ended within the limit, or the error of a wait that failed: that one tells neither.
fn ended_within(process: HANDLE, limit: Duration) -> Result<bool, u32> {
    let limit = u32::try_from(limit.as_millis()).unwrap_or(u32::MAX);
    // SAFETY: valid handle.
    match unsafe { WaitForSingleObject(process, limit) } {
        WAIT_OBJECT_0 => Ok(true),
        WAIT_TIMEOUT => Ok(false),
        _ => Err(last_error()),
    }
}

trait JobReach {
    /// `None` when the program takes no interrupt.
    fn interrupt(&self) -> Option<Result<(), StopFailure>>;
    fn terminate(&self) -> Result<(), StopFailure>;
    fn active(&self) -> Result<usize, StopFailure>;
    fn wait_for_program(&self, deadline: Instant) -> Result<bool, StopFailure>;
}

impl JobReach for Job {
    /// The process handle is held, so Windows gives the id in the pipe's name to no other program.
    fn interrupt(&self) -> Option<Result<(), StopFailure>> {
        let pipe = self.interrupt.as_ref()?;
        let sent = send_interrupt(pipe, self.pid);
        Some(sent.or_else(|error| {
            // An ended program has no pipe any more; that end is what was asked for.
            match ended_within(self.process, Duration::ZERO) {
                Ok(true) => Ok(()),
                Ok(false) | Err(_) => Err(StopFailure::ProgramInterrupted { error }),
            }
        }))
    }

    fn terminate(&self) -> Result<(), StopFailure> {
        // SAFETY: valid handle.
        if unsafe { TerminateJobObject(self.job.as_raw_handle(), 1) } == 0 {
            return Err(StopFailure::JobEnd {
                error: last_error(),
            });
        }
        Ok(())
    }

    fn active(&self) -> Result<usize, StopFailure> {
        Job::active(self).map(|active| active as usize)
    }

    fn wait_for_program(&self, deadline: Instant) -> Result<bool, StopFailure> {
        Job::wait_for_program(self, deadline)
    }
}

/// A program that takes an interrupt gets the grace to end by itself. One that could not be interrupted is not waited for.
fn interrupt_then_end(reach: &impl JobReach, grace: Duration) -> StopResult {
    let mut failures = Vec::new();
    match reach.interrupt() {
        None => {}
        Some(Err(refused)) => failures.push(refused),
        Some(Ok(())) => failures.extend(reach.wait_for_program(Instant::now() + grace).err()),
    }
    after_failures(
        end_job(reach, Instant::now() + protocol::END_LIMIT),
        failures,
    )
}

fn end_job(reach: &impl JobReach, deadline: Instant) -> StopResult {
    let mut failures: attempt::Failures<StopFailure> = attempt::Failures::default();
    failures.note(reach.terminate().map_err(|failure| vec![failure]));
    let look = || reach.active().map(|left| (left > 0).then_some(left));
    let left = attempt::wait_until_empty(deadline, look, || Ok(()), &mut failures);
    match left {
        attempt::Left::Nothing => {
            let ended = reach.wait_for_program(deadline).unwrap_or_else(|unread| {
                failures.add(unread);
                false
            });
            let failures = failures.into_vec();
            if ended {
                Ok(Ended { failures })
            } else {
                Err(Leftover {
                    cause: Cause::JobEmptiedEndUnread,
                    failures,
                })
            }
        }
        attempt::Left::Some(left) => Err(Leftover {
            cause: Cause::JobNotEmptied { left },
            failures: failures.into_vec(),
        }),
        attempt::Left::Unknown(why) => Err(Leftover::uncounted(why, failures.into_vec())),
    }
}

/// The run's recorded process, held by a handle so the process checked is the one ended.
/// Ending it closes the job it holds, and the job ends the run's tree.
struct Held {
    process: HANDLE,
}

impl Held {
    /// The process with this id and creation time, or `None` when it is gone.
    fn open(pid: i32, start: u64) -> Result<Option<Held>, StopFailure> {
        let access = PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE;
        // SAFETY: OpenProcess takes integers and returns a new handle or null.
        let process = unsafe { OpenProcess(access, 0, pid as u32) };
        if process.is_null() {
            let error = last_error();
            if error == ERROR_INVALID_PARAMETER {
                return Ok(None);
            }
            return Err(StopFailure::RecordedOpen { pid, error });
        }
        let held = Held { process };
        let created =
            creation_time(process).map_err(|error| StopFailure::RecordedCreation { error })?;
        Ok((created == start).then_some(held))
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        // SAFETY: the handle is this value's own.
        unsafe { CloseHandle(self.process) };
    }
}

/// A process's creation time in 100-nanosecond intervals since 1601 (the finest Windows gives), or the error that kept it from being read.
fn creation_time(process: HANDLE) -> Result<u64, u32> {
    // SAFETY: zeroed FILETIMEs are valid; GetProcessTimes fills them.
    let mut times: [FILETIME; 4] = unsafe { zeroed() };
    let [creation, exit, kernel, user] = &mut times;
    // SAFETY: valid handle and pointers.
    if unsafe { GetProcessTimes(process, creation, exit, kernel, user) } == 0 {
        return Err(last_error());
    }
    Ok((u64::from(creation.dwHighDateTime) << 32) | u64::from(creation.dwLowDateTime))
}

fn own_start() -> Result<u64, u32> {
    // SAFETY: GetCurrentProcess returns a pseudo handle that needs no closing.
    creation_time(unsafe { GetCurrentProcess() })
}

impl Recorded for Held {
    fn ended_within(&self, limit: Duration) -> Result<bool, StopFailure> {
        ended_within(self.process, limit).map_err(|error| StopFailure::RecordedWait { error })
    }

    fn end(&self) -> Option<Result<(), StopFailure>> {
        // SAFETY: valid handle.
        if unsafe { TerminateProcess(self.process, 1) } == 0 {
            return Some(Err(StopFailure::RecordedEnd {
                error: last_error(),
            }));
        }
        Some(Ok(()))
    }
}

impl Tree for Job {
    fn leader_exit(&mut self) -> Result<Option<Exit>, StopFailure> {
        self.exit()
    }

    /// Windows has no process groups, and a program without a window gets no interrupt.
    fn interrupt(&mut self) -> Result<(), StopFailure> {
        Ok(())
    }

    fn kill_leader(&mut self) -> Result<(), StopFailure> {
        // SAFETY: valid handle.
        if unsafe { TerminateProcess(self.process, 1) } != 0 {
            return Ok(());
        }
        let error = last_error();
        // An ended program refuses its end; that one is what was asked for.
        match ended_within(self.process, Duration::ZERO) {
            Ok(true) => Ok(()),
            Ok(false) | Err(_) => Err(StopFailure::ProgramEnd { error }),
        }
    }

    /// Windows ends the job at once, unless the program takes an interrupt: without one, nothing tells it to end by itself.
    fn stop(&mut self, grace: Duration) -> (Option<Exit>, StopResult) {
        let result = interrupt_then_end(self, grace);
        match self.exit() {
            Ok(exit) => (exit, result),
            Err(unread) => (None, after_failures(result, vec![unread])),
        }
    }
}

struct Token(HANDLE);

impl Drop for Token {
    fn drop(&mut self) {
        // SAFETY: the handle is this value's own.
        unsafe { CloseHandle(self.0) };
    }
}

fn rights_failure(what: &str) -> StartFailure {
    StartFailure::Failed(format!(
        "the program's rights could not be restricted: {what} (error {})",
        last_error()
    ))
}

/// Room for the longest SID (`SECURITY_MAX_SID_SIZE`, 68 bytes), aligned for one.
type SidBuffer = [u32; 17];

fn well_known_sid(kind: WELL_KNOWN_SID_TYPE) -> Result<SidBuffer, StartFailure> {
    let mut sid: SidBuffer = [0; 17];
    let mut size = size_of::<SidBuffer>() as u32;
    // SAFETY: the buffer is valid for `size` bytes.
    if unsafe { CreateWellKnownSid(kind, null_mut(), sid.as_mut_ptr().cast(), &mut size) } == 0 {
        return Err(rights_failure("a group could not be named"));
    }
    Ok(sid)
}

/// This user's rights without an administrator's, as `pg_ctl` gives them (`CreateRestrictedProcess`). What the program makes is
/// open to this user and the system: the default, without its administrators, would keep the program itself out.
fn restricted_token() -> Result<Token, StartFailure> {
    let access = TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT;
    let mut own = null_mut();
    // SAFETY: GetCurrentProcess returns a pseudo handle, and `own` is valid to write.
    if unsafe { OpenProcessToken(GetCurrentProcess(), access, &mut own) } == 0 {
        return Err(rights_failure("this program's own could not be read"));
    }
    let own = Token(own);
    let mut administrators = well_known_sid(WinBuiltinAdministratorsSid)?;
    let mut power_users = well_known_sid(WinBuiltinPowerUsersSid)?;
    let denied = [&mut administrators, &mut power_users].map(|sid| SID_AND_ATTRIBUTES {
        Sid: sid.as_mut_ptr().cast(),
        Attributes: 0,
    });
    let mut restricted = null_mut();
    // SAFETY: the groups outlive the call, and `restricted` is valid to write.
    let made = unsafe {
        CreateRestrictedToken(
            own.0,
            DISABLE_MAX_PRIVILEGE,
            denied.len() as u32,
            denied.as_ptr(),
            0,
            null(),
            0,
            null(),
            &mut restricted,
        )
    };
    if made == 0 {
        return Err(rights_failure(
            "the administrators' could not be taken away",
        ));
    }
    let restricted = Token(restricted);

    let mut size = 0;
    // SAFETY: a null buffer asks for the size needed.
    unsafe { GetTokenInformation(own.0, TokenUser, null_mut(), 0, &mut size) };
    // usize elements keep the structure pointer-aligned.
    let mut user = vec![0usize; (size as usize).div_ceil(size_of::<usize>()).max(1)];
    let room = (user.len() * size_of::<usize>()) as u32;
    // SAFETY: the buffer is valid for `room` bytes.
    let read =
        unsafe { GetTokenInformation(own.0, TokenUser, user.as_mut_ptr().cast(), room, &mut size) };
    if read == 0 {
        return Err(rights_failure("this user could not be read"));
    }
    // SAFETY: the call filled the buffer with a TOKEN_USER, whose SID lies in the same buffer.
    let user_sid: PSID = unsafe { (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid };
    let mut system = well_known_sid(WinLocalSystemSid)?;
    // Room for the list's head and two entries, each a head of 8 bytes and a SID.
    let mut list = [0u32; 48];
    let acl = list.as_mut_ptr().cast::<ACL>();
    // SAFETY: the list has room for both entries (above), and both SIDs are valid.
    let filled = unsafe {
        InitializeAcl(acl, size_of_val(&list) as u32, ACL_REVISION) != 0
            && AddAccessAllowedAce(acl, ACL_REVISION, GENERIC_ALL, user_sid) != 0
            && AddAccessAllowedAce(acl, ACL_REVISION, GENERIC_ALL, system.as_mut_ptr().cast()) != 0
    };
    if !filled {
        return Err(rights_failure("the default access could not be listed"));
    }
    let default = TOKEN_DEFAULT_DACL { DefaultDacl: acl };
    // SAFETY: the structure and the list it points to are valid; the call copies them.
    let set = unsafe {
        SetTokenInformation(
            restricted.0,
            TokenDefaultDacl,
            (&raw const default).cast(),
            size_of::<TOKEN_DEFAULT_DACL>() as u32,
        )
    };
    if set == 0 {
        return Err(rights_failure("the default access could not be set"));
    }
    Ok(restricted)
}

/// Opened here and not by the server: Node.js shares every file it opens for deletion, and a holder of such a file is not seen.
fn opened_output(request: &protocol::Start) -> Result<Option<File>, StartFailure> {
    let opened = request.output.as_deref().map(protocol::open_output);
    opened.transpose().map_err(|error| {
        StartFailure::Failed(format!("the output file could not be opened: {error}"))
    })
}

/// The same open file as the program's output: a second opening could find another file under the name. The program does not
/// inherit this handle.
fn held_stream(witness: Witness, output: Option<&File>) -> Result<File, StartFailure> {
    match (witness, output) {
        (Witness::Output, Some(output)) => output
            .try_clone()
            .map_err(|error| StartFailure::NotHeld(HoldRefused::Failed(error))),
        (Witness::Output, None) | (Witness::Input, _) => {
            Err(StartFailure::NotHeld(HoldRefused::Unsupported))
        }
    }
}

/// The program in its job, and what this supervisor holds with it.
fn start_program(request: &protocol::Start) -> Result<(Job, Option<File>), StartFailure> {
    let (application, mut command_line) = arguments()?;
    let token = request.restricted.then(restricted_token).transpose()?;
    let output = opened_output(request)?;
    let witness = request
        .witness
        .map(|witness| held_stream(witness, output.as_ref()))
        .transpose()?;
    let job = kill_on_close_job()?;
    let job_handle = job.as_raw_handle();
    let streams = program_streams(output.as_ref());
    let handles = inherited(streams);
    let mut attributes = Attributes::new(&job_handle, &handles)?;
    // SAFETY: a zeroed structure is valid.
    let mut startup: STARTUPINFOEXW = unsafe { zeroed() };
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    // Hidden like Node.js's windowsHide (SW_HIDE is 0).
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    startup.StartupInfo.wShowWindow = 0;
    [
        startup.StartupInfo.hStdInput,
        startup.StartupInfo.hStdOutput,
        startup.StartupInfo.hStdError,
    ] = streams;
    startup.lpAttributeList = attributes.list();
    let mut info = PROCESS_INFORMATION::default();
    // SAFETY: NUL-terminated strings; the attribute list and the values it points to are alive.
    let started = unsafe {
        let flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW;
        let inherits = i32::from(!handles.is_empty());
        match &token {
            None => CreateProcessW(
                application.as_ptr(),
                command_line.as_mut_ptr(),
                null(),
                null(),
                inherits,
                flags,
                null(),
                null(),
                &raw const startup.StartupInfo,
                &mut info,
            ),
            Some(token) => CreateProcessAsUserW(
                token.0,
                application.as_ptr(),
                command_line.as_mut_ptr(),
                null(),
                null(),
                inherits,
                flags,
                null(),
                null(),
                &raw const startup.StartupInfo,
                &mut info,
            ),
        }
    };
    let error = last_error();
    drop(attributes);
    if started == 0 {
        return Err(match error {
            ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND => StartFailure::NotStarted(
                "ENOENT",
                format!("the program was not found (error {error})"),
            ),
            ERROR_ACCESS_DENIED => StartFailure::NotStarted(
                "EACCES",
                format!("the program could not be run (error {error})"),
            ),
            // Includes a job that cannot be nested in the supervisor's own job: the program never runs outside a job.
            _ => StartFailure::Failed(format!(
                "the program could not start in a job object (error {error})"
            )),
        });
    }
    // SAFETY: the thread handle is ours and not needed.
    unsafe { CloseHandle(info.hThread) };
    let job = Job {
        job,
        process: info.hProcess,
        pid: info.dwProcessId,
        interrupt: request.interrupt_pipe.clone(),
    };
    Ok((job, witness))
}

fn release_standard_handles() {
    let mut closed: Vec<HANDLE> = Vec::new();
    for which in STANDARD {
        // SAFETY: the handles are this process's own.
        unsafe {
            let handle = GetStdHandle(which);
            if usable(handle) && !closed.contains(&handle) {
                CloseHandle(handle);
                closed.push(handle);
            }
            SetStdHandle(which, null_mut());
        }
    }
}

struct NoTermination;

impl Termination for NoTermination {
    fn requested(&self) -> bool {
        false
    }
}

pub fn run() -> i32 {
    let mut control = match Control::open() {
        Ok(control) => control,
        Err(why) => {
            eprintln!("[babojubot-supervisor] failed: {why}");
            return 1;
        }
    };
    // A recorded creation time names one process across boots too, so no boot id is told.
    let start = own_start()
        .map(|start| start.to_string())
        .map_err(|error| OsFailure::Errno(error.cast_signed()));
    control.write_message(&protocol::hello(&start.into(), &protocol::Told::Nothing));
    let start_request = match protocol::read_start(&mut control, &NoTermination) {
        protocol::StartRequest::Start(start) => start,
        protocol::StartRequest::Clean(clean) => {
            let (pid, start) = clean.recorded;
            let result = Held::open(pid, start)
                .map_err(|why| Leftover::uncounted(why, Vec::new()))
                .and_then(|held| recorded::await_gone(pid, held.as_ref()));
            protocol::write_end(&mut control, &gone_messages(&result));
            return protocol::leave(&control, 0);
        }
        protocol::StartRequest::Ended => return protocol::leave(&control, 1),
        protocol::StartRequest::Refused(refusal) => {
            control.write_message(&refusal.message());
            return protocol::leave(&control, 1);
        }
    };
    // The program inherits this environment. Windows has no marker cleanup, so the supervisor may carry the entries itself.
    for (name, value) in &start_request.env {
        let wide = |text: &str| text.encode_utf16().chain([0]).collect::<Vec<u16>>();
        // SAFETY: NUL-terminated strings.
        if unsafe { SetEnvironmentVariableW(wide(name).as_ptr(), wide(value).as_ptr()) } == 0 {
            control.write_message(&format!(
                "failed: the program's environment could not be set (error {})",
                last_error()
            ));
            return protocol::leave(&control, 1);
        }
    }
    let (mut job, witness) = match start_program(&start_request) {
        Ok(started) => started,
        Err(StartFailure::Failed(why)) => {
            control.write_message(&format!("failed: {why}"));
            return protocol::leave(&control, 1);
        }
        Err(StartFailure::NotHeld(refused)) => {
            control.write_message(&Refusal::Hold(refused).message());
            return protocol::leave(&control, 1);
        }
        Err(StartFailure::NotStarted(code, why)) => {
            control.write_message(&format!("not-started {code}: {why}"));
            return protocol::leave(&control, 1);
        }
    };
    control.write_message(&format!("ok {}", job.pid));
    release_standard_handles();
    protocol::supervise(
        &mut control,
        &mut job,
        &NoTermination,
        start_request,
        witness,
    )
}

#[cfg(test)]
mod stop_tests {
    use super::{JobReach, end_job, interrupt_then_end};
    use crate::leftover::{Cause, Ended, Leftover, StopFailure, StopResult, end_messages};
    use std::cell::{Cell, RefCell};
    use std::time::{Duration, Instant};

    struct Fake {
        end_works: bool,
        runs_for: Cell<usize>,
        failed_reads: Cell<usize>,
        /// The deadline of each wait for the program, in order.
        waited_until: RefCell<Vec<Instant>>,
        program_ended: Result<bool, StopFailure>,
        interrupted: Option<Result<(), StopFailure>>,
        /// The interrupt, each wait for the program and the job's end, in the order they came.
        steps: RefCell<Vec<&'static str>>,
    }

    impl Fake {
        fn new(end_works: bool, runs_for: usize, failed_reads: usize) -> Self {
            Fake {
                end_works,
                runs_for: Cell::new(runs_for),
                failed_reads: Cell::new(failed_reads),
                waited_until: RefCell::default(),
                program_ended: Ok(true),
                interrupted: None,
                steps: RefCell::default(),
            }
        }
    }

    impl JobReach for Fake {
        fn interrupt(&self) -> Option<Result<(), StopFailure>> {
            self.steps.borrow_mut().push("interrupt");
            self.interrupted.clone()
        }

        fn terminate(&self) -> Result<(), StopFailure> {
            self.steps.borrow_mut().push("end");
            if !self.end_works {
                return Err(StopFailure::JobEnd { error: 5 });
            }
            self.runs_for.set(0);
            Ok(())
        }

        fn active(&self) -> Result<usize, StopFailure> {
            if self.failed_reads.get() > 0 {
                self.failed_reads.set(self.failed_reads.get() - 1);
                return Err(StopFailure::JobRead { error: 6 });
            }
            let runs_for = self.runs_for.get();
            if runs_for == usize::MAX {
                return Ok(1);
            }
            self.runs_for.set(runs_for.saturating_sub(1));
            Ok(usize::from(runs_for > 0))
        }

        fn wait_for_program(&self, deadline: Instant) -> Result<bool, StopFailure> {
            self.steps.borrow_mut().push("wait");
            self.waited_until.borrow_mut().push(deadline);
            self.program_ended.clone()
        }
    }

    fn stop(job: &Fake) -> StopResult {
        end_job(job, Instant::now() + Duration::from_millis(200))
    }

    #[test]
    fn an_interrupted_program_gets_the_grace_before_the_job_ends() {
        let mut job = Fake::new(true, 1, 0);
        job.interrupted = Some(Ok(()));
        let grace = Duration::from_secs(30);
        let asked = Instant::now();
        assert_eq!(interrupt_then_end(&job, grace), Ok(Ended::default()));
        assert_eq!(*job.steps.borrow(), ["interrupt", "wait", "end", "wait"]);
        assert!(job.waited_until.borrow()[0] >= asked + grace);
    }

    #[test]
    fn a_program_that_could_not_be_interrupted_is_ended_at_once_and_the_failure_is_told() {
        let mut job = Fake::new(true, 1, 0);
        let refused = StopFailure::ProgramInterrupted { error: 2 };
        job.interrupted = Some(Err(refused.clone()));
        assert_eq!(
            interrupt_then_end(&job, Duration::from_secs(30)),
            Ok(Ended {
                failures: vec![refused],
            })
        );
        assert_eq!(*job.steps.borrow(), ["interrupt", "end", "wait"]);
    }

    #[test]
    fn a_program_that_takes_no_interrupt_is_ended_at_once() {
        let job = Fake::new(true, 1, 0);
        assert_eq!(
            interrupt_then_end(&job, Duration::from_secs(30)),
            Ok(Ended::default())
        );
        assert_eq!(*job.steps.borrow(), ["interrupt", "end", "wait"]);
    }

    #[test]
    fn a_failed_end_still_waits_for_the_job_to_empty() {
        let job = Fake::new(false, 2, 0);
        assert_eq!(
            stop(&job),
            Ok(Ended {
                failures: vec![StopFailure::JobEnd { error: 5 }],
            })
        );
        assert!(!job.waited_until.borrow().is_empty());
    }

    #[test]
    fn a_job_that_does_not_empty_after_a_failed_end_names_both() {
        let job = Fake::new(false, usize::MAX, 0);
        let left = stop(&job).expect_err("the job still runs");
        assert_eq!(
            left,
            Leftover {
                cause: Cause::JobNotEmptied { left: 1 },
                failures: vec![StopFailure::JobEnd { error: 5 }],
            }
        );
        assert!(job.waited_until.borrow().is_empty());
    }

    #[test]
    fn the_program_s_end_is_waited_for_until_the_deadline_of_the_whole_stop() {
        let job = Fake::new(true, 0, 0);
        let deadline = Instant::now() + Duration::from_secs(10);
        assert_eq!(end_job(&job, deadline), Ok(Ended::default()));
        assert_eq!(*job.waited_until.borrow(), [deadline]);
    }

    #[test]
    fn a_failed_read_is_tried_again() {
        let job = Fake::new(true, 1, 2);
        assert_eq!(
            stop(&job),
            Ok(Ended {
                failures: vec![StopFailure::JobRead { error: 6 }],
            })
        );
        assert!(!job.waited_until.borrow().is_empty());
    }

    #[test]
    fn reads_that_keep_failing_leave_the_end_unknown() {
        let job = Fake::new(true, 0, usize::MAX);
        let left = stop(&job).expect_err("the end could not be read");
        assert_eq!(
            left,
            Leftover {
                cause: Cause::Uncounted(StopFailure::JobRead { error: 6 }),
                failures: Vec::new(),
            }
        );
    }

    #[test]
    fn the_job_not_emptied_text_is_pinned() {
        let job = Fake::new(false, usize::MAX, 0);
        let result = stop(&job);
        assert_eq!(
            end_messages(&result).pop().unwrap(),
            "left JOB_NOT_EMPTIED: 1 (the job object did not empty; the job object could not be ended: error 5)"
        );
    }

    #[test]
    fn the_job_uncounted_text_is_pinned() {
        let job = Fake::new(true, 0, usize::MAX);
        let result = stop(&job);
        assert_eq!(
            end_messages(&result).pop().unwrap(),
            "left UNCOUNTED: unknown (the job object could not be read: error 6)"
        );
    }

    #[test]
    fn a_wait_for_the_program_that_fails_keeps_its_error() {
        let mut job = Fake::new(true, 0, 0);
        job.program_ended = Err(StopFailure::ProgramWait { error: 6 });
        assert_eq!(
            stop(&job),
            Err(Leftover {
                cause: Cause::JobEmptiedEndUnread,
                failures: vec![StopFailure::ProgramWait { error: 6 }],
            })
        );
    }

    #[test]
    fn the_emptied_job_end_unread_text_is_pinned() {
        let mut job = Fake::new(true, 0, 0);
        job.program_ended = Ok(false);
        let result = stop(&job);
        assert_eq!(
            end_messages(&result).pop().unwrap(),
            "left PROGRAM_END_UNREAD: unknown (the job object emptied, but the program's end could not be read)"
        );
    }
}
