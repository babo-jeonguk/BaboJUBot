//! Windows has no process groups (nothing finds what an ended program left), so the program runs in a job object.

use crate::attempt;
use crate::leftover::{Cause, Ended, Leftover, OsFailure, StopFailure, StopResult, after_failures};
use crate::protocol::{self, Channel, Exit, Read, Termination, Tree};
use std::ffi::c_void;
use std::mem::{size_of, zeroed};
use std::ptr::{null, null_mut};
use std::time::Duration;
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_ACCESS_DENIED, ERROR_BROKEN_PIPE, ERROR_FILE_NOT_FOUND,
    ERROR_INVALID_PARAMETER, ERROR_NO_DATA, ERROR_PATH_NOT_FOUND, ERROR_PIPE_NOT_CONNECTED,
    FILETIME, GetHandleInformation, GetLastError, HANDLE, HANDLE_FLAG_INHERIT,
    INVALID_HANDLE_VALUE, SetHandleInformation, WAIT_OBJECT_0, WAIT_TIMEOUT,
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
use windows_sys::Win32::System::Pipes::PeekNamedPipe;
use windows_sys::Win32::System::Threading::{
    CREATE_NO_WINDOW, CreateProcessW, DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT,
    GetCurrentProcess, GetExitCodeProcess, GetProcessTimes, GetStartupInfoW,
    InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST, OpenProcess,
    PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_JOB_LIST, PROCESS_INFORMATION,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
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
fn kill_on_close_job() -> Result<HANDLE, StartFailure> {
    // SAFETY: null attributes and name.
    let job = unsafe { CreateJobObjectW(null(), null()) };
    if job.is_null() {
        return Err(StartFailure::Failed(format!(
            "a job object could not be made (error {})",
            last_error()
        )));
    }
    // SAFETY: a zeroed limit structure is valid.
    let mut limit: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    limit.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let size = size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32;
    // SAFETY: the structure is valid for `size`.
    let set = unsafe {
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&raw const limit).cast::<c_void>(),
            size,
        )
    };
    if set == 0 {
        let error = last_error();
        // SAFETY: the handle is ours.
        unsafe { CloseHandle(job) };
        return Err(StartFailure::Failed(format!(
            "a job object could not be set to end its programs (error {error})"
        )));
    }
    Ok(job)
}

fn standard_handles() -> Vec<HANDLE> {
    let mut handles: Vec<HANDLE> = Vec::new();
    for which in STANDARD {
        // SAFETY: GetStdHandle has no memory effects.
        let handle = unsafe { GetStdHandle(which) };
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
    job: HANDLE,
    process: HANDLE,
    pid: u32,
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
                self.job,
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
    fn wait_for_program(&self) -> Result<bool, StopFailure> {
        ended_within(self.process, protocol::END_LIMIT)
            .map_err(|error| StopFailure::ProgramWait { error })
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
    fn terminate(&self) -> Result<(), StopFailure>;
    fn active(&self) -> Result<usize, StopFailure>;
    fn wait_for_program(&self) -> Result<bool, StopFailure>;
}

impl JobReach for Job {
    fn terminate(&self) -> Result<(), StopFailure> {
        // SAFETY: valid handle.
        if unsafe { TerminateJobObject(self.job, 1) } == 0 {
            return Err(StopFailure::JobEnd {
                error: last_error(),
            });
        }
        Ok(())
    }

    fn active(&self) -> Result<usize, StopFailure> {
        Job::active(self).map(|active| active as usize)
    }

    fn wait_for_program(&self) -> Result<bool, StopFailure> {
        Job::wait_for_program(self)
    }
}

fn end_job(reach: &impl JobReach, limit: Duration) -> StopResult {
    let mut failures: attempt::Failures<StopFailure> = attempt::Failures::default();
    failures.note(reach.terminate().map_err(|failure| vec![failure]));
    let look = || reach.active().map(|left| (left > 0).then_some(left));
    let left = attempt::wait_until_empty(limit, look, || Ok(()), &mut failures);
    match left {
        attempt::Left::Nothing => {
            let ended = reach.wait_for_program().unwrap_or_else(|unread| {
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
struct Recorded {
    process: HANDLE,
}

impl Recorded {
    /// The process with this id, or `None` when there is none.
    fn open(pid: i32) -> Result<Option<Recorded>, StopFailure> {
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
        Ok(Some(Recorded { process }))
    }
}

impl Drop for Recorded {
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

trait RecordedReach {
    fn created(&self) -> Result<u64, StopFailure>;
    fn ended_within(&self, limit: Duration) -> Result<bool, StopFailure>;
    fn terminate(&self) -> Result<(), StopFailure>;
}

impl RecordedReach for Recorded {
    fn created(&self) -> Result<u64, StopFailure> {
        creation_time(self.process).map_err(|error| StopFailure::RecordedCreation { error })
    }

    fn ended_within(&self, limit: Duration) -> Result<bool, StopFailure> {
        ended_within(self.process, limit).map_err(|error| StopFailure::RecordedWait { error })
    }

    fn terminate(&self) -> Result<(), StopFailure> {
        // SAFETY: valid handle.
        if unsafe { TerminateProcess(self.process, 1) } == 0 {
            return Err(StopFailure::RecordedEnd {
                error: last_error(),
            });
        }
        Ok(())
    }
}

fn end_recorded(reach: &impl RecordedReach, start: u64, limit: Duration) -> StopResult {
    let unread = |why| Leftover::uncounted(why, Vec::new());
    if reach.created().map_err(unread)? != start
        || reach.ended_within(Duration::ZERO).map_err(unread)?
    {
        return Ok(Ended::default());
    }
    let mut failures: attempt::Failures<StopFailure> = attempt::Failures::default();
    failures.note(reach.terminate().map_err(|failure| vec![failure]));
    let waited = reach.ended_within(limit);
    let failures = failures.into_vec();
    match waited {
        Ok(true) => Ok(Ended { failures }),
        Ok(false) => Err(Leftover {
            cause: Cause::RecordedNotEnded,
            failures,
        }),
        Err(why) => Err(Leftover::uncounted(why, failures)),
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

    /// Windows ends the job at once; there is no grace.
    fn stop(&mut self, _grace: Duration) -> (Option<Exit>, StopResult) {
        let result = end_job(self, protocol::END_LIMIT);
        match self.exit() {
            Ok(exit) => (exit, result),
            Err(unread) => (None, after_failures(result, vec![unread])),
        }
    }
}

fn start_program() -> Result<Job, StartFailure> {
    let (application, mut command_line) = arguments()?;
    let job = kill_on_close_job()?;
    let handles = standard_handles();
    let mut attributes = Attributes::new(&job, &handles)?;
    // SAFETY: a zeroed structure is valid.
    let mut startup: STARTUPINFOEXW = unsafe { zeroed() };
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    // Hidden like Node.js's windowsHide (SW_HIDE is 0).
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    startup.StartupInfo.wShowWindow = 0;
    // SAFETY: GetStdHandle has no memory effects.
    unsafe {
        startup.StartupInfo.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        startup.StartupInfo.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        startup.StartupInfo.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    }
    startup.lpAttributeList = attributes.list();
    let mut info = PROCESS_INFORMATION::default();
    // SAFETY: NUL-terminated strings; the attribute list and the values it points to are alive.
    let started = unsafe {
        CreateProcessW(
            application.as_ptr(),
            command_line.as_mut_ptr(),
            null(),
            null(),
            i32::from(!handles.is_empty()),
            EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW,
            null(),
            null(),
            &raw const startup.StartupInfo,
            &mut info,
        )
    };
    drop(attributes);
    if started == 0 {
        let error = last_error();
        // SAFETY: the job handle is ours.
        unsafe { CloseHandle(job) };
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
    Ok(Job {
        job,
        process: info.hProcess,
        pid: info.dwProcessId,
    })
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
            // The job object ends the run's tree with its supervisor, so the marker is not looked for.
            let (pid, start) = clean.recorded;
            let result = match Recorded::open(pid) {
                Ok(Some(recorded)) => end_recorded(&recorded, start, protocol::END_LIMIT),
                Ok(None) => Ok(Ended::default()),
                Err(why) => Err(Leftover::uncounted(why, Vec::new())),
            };
            protocol::write_end(&mut control, &result);
            return protocol::leave(&control, 0);
        }
        protocol::StartRequest::Ended => return protocol::leave(&control, 1),
        protocol::StartRequest::Refused(why) => {
            control.write_message(&format!("failed: {why}"));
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
    let mut job = match start_program() {
        Ok(job) => job,
        Err(StartFailure::Failed(why)) => {
            control.write_message(&format!("failed: {why}"));
            return protocol::leave(&control, 1);
        }
        Err(StartFailure::NotStarted(code, why)) => {
            control.write_message(&format!("not-started {code}: {why}"));
            return protocol::leave(&control, 1);
        }
    };
    control.write_message(&format!("ok {}", job.pid));
    release_standard_handles();
    protocol::supervise(&mut control, &mut job, &NoTermination, start_request)
}

#[cfg(test)]
mod stop_tests {
    use super::{JobReach, end_job};
    use crate::leftover::{Cause, Ended, Leftover, StopFailure, StopResult, end_messages};
    use std::cell::Cell;
    use std::time::Duration;

    struct Fake {
        end_works: bool,
        runs_for: Cell<usize>,
        failed_reads: Cell<usize>,
        waited_for_program: Cell<bool>,
        program_ended: Result<bool, StopFailure>,
    }

    impl Fake {
        fn new(end_works: bool, runs_for: usize, failed_reads: usize) -> Self {
            Fake {
                end_works,
                runs_for: Cell::new(runs_for),
                failed_reads: Cell::new(failed_reads),
                waited_for_program: Cell::new(false),
                program_ended: Ok(true),
            }
        }
    }

    impl JobReach for Fake {
        fn terminate(&self) -> Result<(), StopFailure> {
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

        fn wait_for_program(&self) -> Result<bool, StopFailure> {
            self.waited_for_program.set(true);
            self.program_ended.clone()
        }
    }

    fn stop(job: &Fake) -> StopResult {
        end_job(job, Duration::from_millis(200))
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
        assert!(job.waited_for_program.get());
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
        assert!(!job.waited_for_program.get());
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
        assert!(job.waited_for_program.get());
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

#[cfg(test)]
mod recorded_tests {
    use super::{RecordedReach, end_recorded};
    use crate::leftover::{Cause, Ended, Leftover, StopFailure, end_messages};
    use std::cell::Cell;
    use std::time::Duration;

    struct Fake {
        created: Result<u64, StopFailure>,
        wait_fails: bool,
        ended: Cell<bool>,
        ends_when_terminated: bool,
        terminated: Cell<bool>,
    }

    impl RecordedReach for Fake {
        fn created(&self) -> Result<u64, StopFailure> {
            self.created.clone()
        }

        fn ended_within(&self, _limit: Duration) -> Result<bool, StopFailure> {
            if self.wait_fails {
                return Err(StopFailure::RecordedWait { error: 6 });
            }
            Ok(self.ended.get())
        }

        fn terminate(&self) -> Result<(), StopFailure> {
            self.terminated.set(true);
            if self.ends_when_terminated {
                self.ended.set(true);
            }
            Ok(())
        }
    }

    fn fake(created: u64, ends_when_terminated: bool) -> Fake {
        Fake {
            created: Ok(created),
            wait_fails: false,
            ended: Cell::new(false),
            ends_when_terminated,
            terminated: Cell::new(false),
        }
    }

    #[test]
    fn the_recorded_process_is_ended_and_its_end_checked() {
        let recorded = fake(1_000, true);
        assert_eq!(
            end_recorded(&recorded, 1_000, Duration::ZERO),
            Ok(Ended::default())
        );
        assert!(recorded.terminated.get());
    }

    #[test]
    fn another_process_with_the_same_id_is_left_alone() {
        let other = fake(2_000, true);
        assert_eq!(
            end_recorded(&other, 1_000, Duration::ZERO),
            Ok(Ended::default())
        );
        assert!(!other.terminated.get());
    }

    #[test]
    fn a_recorded_process_that_does_not_end_is_reported() {
        let stuck = fake(1_000, false);
        let left = end_recorded(&stuck, 1_000, Duration::ZERO).expect_err("it still runs");
        assert_eq!(
            left,
            Leftover {
                cause: Cause::RecordedNotEnded,
                failures: Vec::new(),
            }
        );
    }

    #[test]
    fn a_wait_that_fails_does_not_tell_that_the_recorded_process_still_runs() {
        let mut recorded = fake(1_000, true);
        recorded.wait_fails = true;
        assert_eq!(
            end_recorded(&recorded, 1_000, Duration::ZERO),
            Err(Leftover {
                cause: Cause::Uncounted(StopFailure::RecordedWait { error: 6 }),
                failures: Vec::new(),
            })
        );
        assert!(!recorded.terminated.get());
    }

    #[test]
    fn the_recorded_not_ended_text_is_pinned() {
        let stuck = fake(1_000, false);
        let result = end_recorded(&stuck, 1_000, Duration::ZERO);
        assert_eq!(
            end_messages(&result).pop().unwrap(),
            "left RECORDED_NOT_ENDED: 1 (the recorded process did not end)"
        );
    }

    #[test]
    fn the_recorded_creation_time_failure_text_is_pinned() {
        let mut recorded = fake(1_000, false);
        recorded.created = Err(StopFailure::RecordedCreation { error: 5 });
        let result = end_recorded(&recorded, 1_000, Duration::ZERO);
        assert_eq!(
            end_messages(&result).pop().unwrap(),
            "left UNCOUNTED: unknown (the recorded process's creation time could not be read: error 5)"
        );
    }
}
