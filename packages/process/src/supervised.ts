import spawn from "cross-spawn";
import { spawn as spawnChild } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Readable, Writable, Duplex } from "node:stream";
import { failureCode, settled } from "@babojubot/contracts";
import { leaseEnvironment } from "./lease.ts";
import { within } from "./within.ts";
import type { SupervisorProblem } from "./supervisor.ts";

/** 실행기 `protocol.rs`의 `PROTOCOL`과 같아야 한다. */
export const supervisorProtocol = 5;

export type TreeStdio =
  | "pipe"
  | readonly [
      "ignore" | "pipe",
      "ignore" | "pipe" | number,
      "ignore" | "pipe" | number,
    ];

export type TreeLaunch = {
  command: readonly [string, ...string[]];
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdio: TreeStdio;
};

/** 실행기가 어긴 약속. `reason` 문구와 함께 남는다. */
export type ProtocolBreak =
  | { code: "OTHER_PROTOCOL"; protocol: number }
  | { code: "NO_START" } // 첫 메시지에 시작 시각 칸이 없다
  | { code: "MALFORMED"; malformed: MalformedCode }
  | { code: "UNDECODABLE" } // 메시지가 UTF-8이 아니다
  | { code: "OUT_OF_PHASE"; phase: string; message: string };

/** `protocol`은 실행기가 약속을 어겨 시작하지 못했을 때만 있다. */
export type TreeStart =
  | { kind: "running" }
  | {
      kind: "failed";
      reason: string;
      error?: unknown;
      protocol?: ProtocolBreak;
    };

export type TreeExit = { code: number | null; signal: NodeJS.Signals | null };

export type TreeStopCode =
  | "TREE_LEFT" // `left`에 실행기의 답
  | "TREE_END_UNCONFIRMED" // 실행기가 끝을 확인하는 답 없이 끝났다(`protocolFailure`·`controlFailure`)
  | "SUPERVISOR_NO_ANSWER"
  | "SUPERVISOR_EXIT" // 끝은 확인했지만 실행기가 0이 아닌 종료로 끝났다(`supervisorExit`)
  | "SUPERVISOR_START_UNREPORTED"
  | "SUPERVISOR_NOT_ENDED"
  | "PROGRAM_END_UNREPORTED"
  | "MARKER_CLEANUP_UNSUPPORTED"
  | "SUPERVISOR_UNAVAILABLE";
/** 끄기 뒤 프로그램이 남은 이유. 실행기 `protocol.rs`의 `LeftReason`과 시험 벡터로 맞춘다. */
export const leftReasons = [
  "TREE_NOT_ENDED",
  "UNCOUNTED",
  "UNCHECKED", // 확인하지 못해 신호를 받지 않은 프로그램(`unchecked`)
  "PROGRAM_NOT_ENDED",
  "PROGRAM_END_UNREAD",
  "JOB_NOT_EMPTIED",
  "RECORDED_NOT_ENDED",
] as const;
export type LeftReason = (typeof leftReasons)[number];

export class TreeStopFailure extends Error {
  override readonly name = "TreeStopFailure";
  readonly code: TreeStopCode;
  declare readonly left?: string;
  declare readonly leftReason?: LeftReason;
  declare readonly unchecked?: readonly number[];
  declare readonly protocolFailure?: string;
  declare readonly protocolBreak?: ProtocolBreak;
  declare readonly supervisorProblem?: SupervisorProblem;
  declare readonly controlFailure?: string;
  declare readonly supervisorExit?: TreeExit;
  constructor(
    code: TreeStopCode,
    message: string,
    details: {
      left?: string;
      leftReason?: LeftReason;
      unchecked?: readonly number[];
      protocolFailure?: string;
      protocolBreak?: ProtocolBreak;
      supervisorProblem?: SupervisorProblem;
      controlFailure?: string;
      supervisorExit?: TreeExit;
    } = {},
    options?: ErrorOptions
  ) {
    super(message, options);
    this.code = code;
    for (const [key, value] of Object.entries(details))
      if (value !== undefined)
        Object.defineProperty(this, key, { value, enumerable: true });
  }
}

export type LaunchedTree<In = Writable | null, Out = Readable | null> = {
  /** 프로그램이 아니라 감독 실행기의 번호다. 실행기를 띄우지 못했으면 없다. */
  pid: number | undefined;
  lease: string;
  stdin: In;
  stdout: Out;
  stderr: Out;
  started: Promise<TreeStart>;
  /**
   * 감독 실행기가 첫 메시지로 알린 자기 시작 시각. 알리지 못했거나 띄우지 못했으면 `undefined`다.
   * Windows 값은 정수 안전 범위를 넘어 숫자 문자열로 둔다.
   */
  supervisorStart: Promise<string | undefined>;
  /** 대표가 끝났다. 시작하지 못했어도 이행한다. 자손은 `stop()`까지 남는다. */
  exited: Promise<TreeExit>;
  /** 대표의 그룹에 중단(SIGINT)을 보내게 한다. 끄기가 아니다. Windows에는 없다. */
  interrupt(): void;
  /** 사고 재현용: 대표만 강제로 끝낸다. 자손은 남고 `stop()`이 끈다. 끄기 대신 쓰지 않는다. */
  killLeader(): void;
  /** `graceMs`는 SIGTERM 뒤 유예이고 첫 부름의 값만 쓴다(Windows는 바로 끈다). */
  stop(options?: { graceMs?: number }): Promise<void>;
};

export type SupervisorCommand = {
  file: string;
  args: string[];
  options: { argv0?: string; windowsVerbatimArguments?: boolean };
};

/** Windows 명령줄 한 인수를 MSVCRT 규칙으로 감싼다. Node.js(libuv)가 인수를 넘길 때와 같은 결과로 풀린다. */
function quoteWindowsArgument(arg: string) {
  if (arg === "") return '""';
  if (!/[ \t"]/.test(arg)) return arg;
  if (!/["\\]/.test(arg)) return `"${arg}"`;
  let quoted = '"',
    slashes = 0;
  for (const char of arg) {
    if (char === "\\") {
      slashes++;
      continue;
    }
    quoted += "\\".repeat(char === '"' ? slashes * 2 + 1 : slashes) + char;
    slashes = 0;
  }
  return quoted + "\\".repeat(slashes * 2) + '"';
}

/**
 * Windows: cross-spawn이 실제로 띄울 프로그램과 명령줄. `.cmd` 시작 파일은 cmd.exe 경유와 그 인수 처리까지 그대로다.
 * 프로그램을 찾지 못하면 `undefined`다.
 */
export function resolvedCommand(
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; cwd: string }
) {
  type Parsed = {
    command: string;
    args: string[];
    file?: string;
    options: { windowsVerbatimArguments?: boolean };
  };
  const parse = (spawn as unknown as { _parse: (...a: unknown[]) => Parsed })
    ._parse;
  const parsed = parse(command, args, options);
  if (!parsed.file) return undefined;
  const application = parse(parsed.command, [], options).file;
  if (!application) return undefined;
  const verbatim = parsed.options.windowsVerbatimArguments === true;
  return {
    application,
    commandLine: [parsed.command, ...parsed.args]
      .map((arg) => (verbatim ? arg : quoteWindowsArgument(arg)))
      .join(" "),
  };
}

export function windowsLaunch(
  file: string,
  application: string,
  commandLine: string
): SupervisorCommand {
  return {
    file,
    args: [Buffer.from(application, "utf8").toString("hex"), commandLine],
    options: { argv0: `"${file}"`, windowsVerbatimArguments: true },
  };
}

export type SupervisorMessage =
  | {
      kind: "hello";
      protocol: number;
      start?: string;
      withoutStart?: true;
    }
  | { kind: "ok"; pid: number }
  | { kind: "failed"; reason: string }
  | { kind: "not-started"; code: string; reason: string }
  | { kind: "exit"; code: number | null; signal: NodeJS.Signals | null }
  | { kind: "ended" }
  | {
      kind: "left";
      reason: LeftReason;
      unchecked?: number[];
      detail: string;
    };

/** 확인하지 못한 프로그램 번호는 그 이유에만, 그리고 반드시 붙는다. */
function leftAnswer(
  reason: string,
  pids: string | undefined,
  detail: string
): SupervisorMessage | undefined {
  const known = leftReasons.find((each) => each === reason);
  if (known === undefined || (known === "UNCHECKED") !== (pids !== undefined))
    return undefined;
  return {
    kind: "left",
    reason: known,
    ...(pids !== undefined && { unchecked: pids.split(",").map(Number) }),
    detail,
  };
}

export function readSupervisorLine(
  text: string
): SupervisorMessage | undefined {
  const line = text.trimEnd();
  let match: RegExpExecArray | null;
  if ((match = /^babojubot-supervisor (\d+)(?: (\d+|-))?$/.exec(line)))
    return match[2] === undefined
      ? { kind: "hello", protocol: Number(match[1]), withoutStart: true }
      : {
          kind: "hello",
          protocol: Number(match[1]),
          ...(match[2] !== "-" && { start: match[2] }),
        };
  if ((match = /^ok (\d+)$/.exec(line)))
    return { kind: "ok", pid: Number(match[1]) };
  if ((match = /^failed: (.*)$/.exec(line)))
    return { kind: "failed", reason: match[1]! };
  if ((match = /^not-started ([A-Z0-9]+): (.*)$/.exec(line)))
    return { kind: "not-started", code: match[1]!, reason: match[2]! };
  if ((match = /^exit (-?\d+)$/.exec(line)))
    return { kind: "exit", code: Number(match[1]), signal: null };
  if ((match = /^exit-signal (SIG[A-Z0-9]+)$/.exec(line)))
    return { kind: "exit", code: null, signal: match[1] as NodeJS.Signals };
  if (line === "ended") return { kind: "ended" };
  if ((match = /^left ([A-Z_]+)(?: (\d+(?:,\d+)*))?: (.*)$/.exec(line)))
    return leftAnswer(match[1]!, match[2], match[3]!);
  return undefined;
}

/** 실행기는 프로그램을 띄운 직후 시작 응답을 쓴다. */
export const supervisorStartLimitMs = 10_000;
/** 실행기가 마지막 신호 뒤 끝을 기다리는 10초에 여유를 둔 값이다. */
export const supervisorStopLimitMs = 20_000;
export const endLimitMs = 10_000;
/** 실행기 `protocol.rs`의 `DEFAULT_GRACE`와 같다. */
export const stopGraceMs = 2000;

const windows = () => process.platform === "win32";

/** 프로그램이 시작하지 못한 오류. Node.js의 spawn 시작 오류와 같은 모양(`code`·`syscall`·`path`)이다. */
export function startError(options: TreeLaunch, code: string, reason?: string) {
  const [command] = options.command;
  return Object.assign(
    new Error(`spawn ${command} ${code}${reason ? ` (${reason})` : ""}`),
    {
      code,
      errno: code,
      syscall: `spawn ${command}`,
      path: command,
      spawnargs: [...options.command.slice(1), ...options.args],
    }
  );
}

/** 실행기 `protocol.rs`의 `MESSAGE_LIMIT`과 같다. */
const messageLimit = 1024 * 1024;

export function encodeMessage(text: string): Buffer {
  const body = Buffer.from(text, "utf8");
  return Buffer.concat([
    Buffer.from(`${body.length}:`),
    body,
    Buffer.from(","),
  ]);
}

type MalformedCode =
  "LENGTH_OVER_LIMIT" | "NO_LENGTH" | "NO_COLON" | "LEADING_ZERO" | "NO_COMMA";

const malformedReasons: Record<MalformedCode, string> = {
  LENGTH_OVER_LIMIT: "its length is over the limit",
  NO_LENGTH: "it does not start with its length",
  NO_COLON: 'no ":" after its length',
  LEADING_ZERO: "its length has a leading zero",
  NO_COMMA: 'no "," after it',
};

/** 감독 실행기가 보낸 바이트가 netstring 틀을 어겼다. 코드는 감독 실행기 쪽 읽기와 시험 벡터로 맞춘다. */
export class ControlMessageMalformed extends Error {
  override readonly name = "ControlMessageMalformed";
  readonly code: MalformedCode;
  constructor(code: MalformedCode) {
    super(`malformed control message: ${malformedReasons[code]}`);
    this.code = code;
  }
}

export class MessageReader {
  private pending = Buffer.alloc(0);

  push(chunk: Buffer): string[] {
    this.pending = Buffer.concat([this.pending, chunk]);
    const messages: string[] = [];
    const limitDigits = String(messageLimit).length;
    for (;;) {
      let digits = 0;
      while (
        digits < this.pending.length &&
        this.pending[digits]! >= 0x30 &&
        this.pending[digits]! <= 0x39
      )
        digits++;
      if (digits > limitDigits)
        throw new ControlMessageMalformed("LENGTH_OVER_LIMIT");
      if (digits === this.pending.length) return messages;
      if (digits === 0) throw new ControlMessageMalformed("NO_LENGTH");
      if (this.pending[digits] !== 0x3a)
        throw new ControlMessageMalformed("NO_COLON");
      if (digits > 1 && this.pending[0] === 0x30)
        throw new ControlMessageMalformed("LEADING_ZERO");
      const length = Number(this.pending.subarray(0, digits).toString());
      if (length > messageLimit)
        throw new ControlMessageMalformed("LENGTH_OVER_LIMIT");
      const end = digits + 1 + length;
      if (this.pending.length <= end) return messages;
      if (this.pending[end] !== 0x2c)
        throw new ControlMessageMalformed("NO_COMMA");
      const body = this.pending.subarray(digits + 1, end);
      this.pending = this.pending.subarray(end + 1);
      messages.push(new TextDecoder("utf-8", { fatal: true }).decode(body));
    }
  }
}

const transitions = new Map<string, string>(
  readFileSync(
    new URL("../supervisor/protocol-transitions.txt", import.meta.url),
    "utf8"
  )
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((row) => row[0] === "transition")
    .map(([, phase, event, next]) => [`${phase} ${event}`, next!])
);

export function nextPhase(phase: string, event: string): string | undefined {
  return transitions.get(`${phase} ${event}`);
}

/** `abandon`은 실행기를 강제로 끝내고 그 끝만 확인한다(트리의 끝은 확인하지 않는다). 준비의 시험 실행이 시한을 넘겼을 때 쓴다. */
export function superviseTree(
  command: SupervisorCommand,
  options: TreeLaunch,
  lease: string,
  {
    inherited = process.env,
    clean,
  }: {
    inherited?: NodeJS.ProcessEnv;
    clean?: { since?: string; recorded?: { pid: number; start: string } };
  } = {}
): {
  tree: LaunchedTree;
  abandon: () => Promise<void>;
  answered: (limitMs: number) => Promise<void>;
} {
  // 정리만 청할 때 기록의 표식은 견주기만 하므로 모양을 따지지 않는다.
  const { env, leases } = clean
    ? { env: options.env, leases: [] }
    : leaseEnvironment(options.env, lease, inherited);
  const stdio =
    options.stdio === "pipe"
      ? (["pipe", "pipe", "pipe"] as const)
      : options.stdio;
  // Linux·macOS의 실행기는 자기 세션에서 돌아 터미널의 중단(Ctrl-C)을 받지 않고 통로가 끝날 때 트리를 끈다.
  // Windows의 실행기는 Node.js의 묶음 안에 두어 서버가 강제로 끝나면 함께 끝난다.
  const child = spawnChild(command.file, command.args, {
    ...command.options,
    cwd: options.cwd,
    env,
    stdio: [...stdio, "pipe"],
    windowsHide: true,
    detached: !windows(),
  });
  const control = (child.stdio[3] ?? undefined) as Duplex | undefined;
  const pid = child.pid;

  let reportStart!: (start: TreeStart) => void;
  const started = new Promise<TreeStart>((resolve) => {
    let done = false;
    reportStart = (start) => {
      if (done) return;
      done = true;
      resolve(start);
    };
  });
  let reportSupervisorStart!: (start: string | undefined) => void;
  const supervisorStart = new Promise<string | undefined>((resolve) => {
    reportSupervisorStart = resolve;
  });
  let leaderDone = false;
  let reportExit!: (exit: TreeExit) => void;
  const exited = new Promise<TreeExit>((resolve) => {
    reportExit = (exit) => {
      if (leaderDone) return;
      leaderDone = true;
      resolve(exit);
    };
  });
  child.on("error", (error) => {
    // 띄운 뒤의 오류(신호를 보내지 못함 등)는 끝남이 아니다. 끝났는지는 stop()이 확인한다.
    if (pid !== undefined) {
      console.warn(
        `[provider] a supervisor reported an error; stop() checks whether its tree ended (${failureCode(error)})`
      );
      return;
    }
    reportStart({ kind: "failed", reason: error.message, error });
    reportExit({ code: null, signal: null });
  });

  let leftAnswered: Extract<SupervisorMessage, { kind: "left" }> | undefined;
  /** `undefined`는 답 없이 통로가 닫혔다는 뜻이다. */
  let reportEnd!: (end: string | undefined) => void;
  const ended = new Promise<string | undefined>((resolve) => {
    let done = false;
    reportEnd = (end) => {
      if (done) return;
      done = true;
      resolve(end);
    };
  });
  let supervisorExit: TreeExit | undefined;
  let controlFailure: string | undefined;
  let protocolFailure: string | undefined;
  let protocolBreak: ProtocolBreak | undefined;
  const supervisorGone = Promise.all([
    new Promise<void>((resolve) => {
      if (control) control.once("close", () => resolve());
      else resolve();
    }),
    new Promise<void>((resolve) =>
      child.once("exit", (code, signal) => {
        supervisorExit = { code, signal };
        resolve();
      })
    ),
  ]);
  const forceEnd = async () => {
    child.kill("SIGKILL");
    control?.destroy();
    for (const stream of [child.stdin, child.stdout, child.stderr])
      stream?.destroy();
    try {
      await within(
        supervisorGone,
        endLimitMs,
        `process ${pid} (the supervisor) did not end after SIGKILL`
      );
    } catch (error) {
      throw new TreeStopFailure(
        "SUPERVISOR_NOT_ENDED",
        error instanceof Error ? error.message : String(error),
        {},
        { cause: error }
      );
    }
  };
  /** 약속을 어긴 실행기는 믿지 않는다. 그 끝은 stop()이 확인한다. */
  const breakProtocol = (broke: ProtocolBreak, reason: string) => {
    protocolFailure ??= reason;
    protocolBreak ??= broke;
    phase = "done";
    reportStart({ kind: "failed", reason, protocol: broke });
    reportEnd(undefined);
    child.kill("SIGKILL");
    control?.destroy();
  };
  let phase = "hello";
  const reader = new MessageReader();
  /** 틀 없이 한 줄로 판을 알리는 예전 실행기(판 1·2)를 알아보려고 첫 줄까지만 모은다. */
  let opening: Buffer | undefined = Buffer.alloc(0);
  const unframedHello = /^babojubot-supervisor (\d+)\r?\n/;
  control?.on("data", (chunk: Buffer) => {
    if (opening !== undefined) {
      opening = Buffer.concat([opening, chunk]);
      const text = opening.toString("latin1");
      const old = unframedHello.exec(text);
      if (old) {
        breakProtocol(
          { code: "OTHER_PROTOCOL", protocol: Number(old[1]) },
          `the supervisor speaks protocol ${old[1]}, this server needs ${supervisorProtocol}; build it again ("pnpm --filter @babojubot/process run build") or install the matching package`
        );
        return;
      }
      if (
        "babojubot-supervisor ".startsWith(text) ||
        /^babojubot-supervisor \d*$/.test(text)
      )
        return;
      chunk = opening;
      opening = undefined;
    }
    let messages: string[];
    try {
      messages = reader.push(chunk);
    } catch (error) {
      // 읽기는 제 거절과 UTF-8 해독의 실패만 던진다.
      breakProtocol(
        error instanceof ControlMessageMalformed
          ? { code: "MALFORMED", malformed: error.code }
          : { code: "UNDECODABLE" },
        `the supervisor broke the protocol: ${error instanceof Error ? error.message : String(error)}`
      );
      return;
    }
    for (const text of messages) {
      if (phase === "done") return;
      const message = readSupervisorLine(text);
      const next =
        message === undefined ? undefined : nextPhase(phase, message.kind);
      if (message === undefined || next === undefined) {
        breakProtocol(
          { code: "OUT_OF_PHASE", phase, message: text },
          `the supervisor broke the protocol: ${JSON.stringify(text)} is not allowed after phase ${phase}`
        );
        return;
      }
      phase = next;
      switch (message.kind) {
        case "hello": {
          if (message.protocol !== supervisorProtocol) {
            breakProtocol(
              { code: "OTHER_PROTOCOL", protocol: message.protocol },
              `the supervisor speaks protocol ${message.protocol}, this server needs ${supervisorProtocol}; build it again ("pnpm --filter @babojubot/process run build") or install the matching package`
            );
            return;
          }
          // 시작 시각을 알리지 않는 실행기를 쓰면 기록이 시작 시각 없이 남아 복구가 그 프로세스를 확인하지 못한다.
          if (message.withoutStart) {
            breakProtocol(
              { code: "NO_START" },
              `the supervisor does not report its start, which this server records; build it again ("pnpm --filter @babojubot/process run build") or install the matching package`
            );
            return;
          }
          reportSupervisorStart(message.start);
          // 정리만 청한 실행기는 판 다음에 정리의 답만 쓴다. 정리 요청도 표의 사건이다(끄기와 같다).
          if (clean) phase = nextPhase(phase, "clean")!;
          break;
        }
        case "ok":
          reportStart({ kind: "running" });
          break;
        case "failed":
          reportStart({ kind: "failed", reason: message.reason });
          break;
        case "not-started": {
          const error = startError(options, message.code, message.reason);
          reportStart({ kind: "failed", reason: error.message, error });
          break;
        }
        case "exit":
          reportExit({ code: message.code, signal: message.signal });
          break;
        case "ended":
          reportEnd("ended");
          break;
        case "left":
          leftAnswered = message;
          reportEnd(`left: ${message.detail}`);
          break;
      }
    }
  });
  // 통로 실패는 끝이 아니다. 답 없이 닫혔을 때 원인으로 함께 알린다.
  control?.on("error", (error) => {
    controlFailure = failureCode(error);
  });
  void supervisorGone.then(() => {
    reportSupervisorStart(undefined);
    reportStart({
      kind: "failed",
      reason: protocolFailure ?? "the supervisor ended before it reported",
    });
    reportExit({ code: null, signal: null });
    reportEnd(undefined);
  });
  const send = (message: string) => {
    if (control && !control.destroyed && control.writable)
      control.write(encodeMessage(message));
  };
  if (!clean) for (const [name, value] of leases) send(`env ${name}=${value}`);
  if (lease) send(`marker ${lease}`);
  if (clean?.since !== undefined) send(`since ${clean.since}`);
  if (clean?.recorded)
    send(`recorded ${clean.recorded.pid} ${clean.recorded.start}`);
  send(clean ? "clean" : "start");

  const settleSupervisor = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gone = await Promise.race([
      supervisorGone.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), endLimitMs);
      }),
    ]);
    clearTimeout(timer);
    if (!gone) await forceEnd();
  };
  const answered = async (limitMs: number) => {
    let answer: string | undefined;
    let unanswered: unknown;
    try {
      answer = await within(
        ended,
        limitMs,
        "the supervisor did not answer the stop"
      );
    } catch (error) {
      unanswered = error;
    }
    await settleSupervisor();
    if (unanswered)
      throw new TreeStopFailure(
        "SUPERVISOR_NO_ANSWER",
        unanswered instanceof Error ? unanswered.message : String(unanswered),
        {},
        { cause: unanswered }
      );
    if (answer === undefined)
      throw new TreeStopFailure(
        "TREE_END_UNCONFIRMED",
        `the supervisor ended without confirming that its programs ended${protocolFailure ? ` (${protocolFailure})` : ""}${controlFailure ? ` (control channel: ${controlFailure})` : ""}`,
        { protocolFailure, protocolBreak, controlFailure }
      );
    if (answer !== "ended")
      throw new TreeStopFailure(
        "TREE_LEFT",
        `programs of this tree did not end (${answer})`,
        {
          left: leftAnswered?.detail,
          leftReason: leftAnswered?.reason,
          unchecked: leftAnswered?.unchecked,
        }
      );
    if (supervisorExit?.code !== 0)
      throw new TreeStopFailure(
        "SUPERVISOR_EXIT",
        `the supervisor confirmed the end but exited with ${supervisorExit?.signal ?? `code ${supervisorExit?.code}`}`,
        { supervisorExit }
      );
  };
  const stopThroughSupervisor = async (graceMs: number) => {
    // 약속을 어겨 끝난 실행기에는 끄기를 보내지 않고 답 없음으로 판단한다.
    const next = nextPhase(phase, "stop");
    if (next !== undefined) {
      phase = next;
      send(`stop ${graceMs}`);
    }
    await answered(graceMs + supervisorStopLimitMs);
  };
  const programEnd = async (what: string) => {
    try {
      await within(exited, endLimitMs, what);
    } catch (error) {
      throw new TreeStopFailure(
        "PROGRAM_END_UNREPORTED",
        error instanceof Error ? error.message : String(error),
        {},
        { cause: error }
      );
    }
  };
  const stopTree = async (graceMs: number) => {
    if (pid === undefined) {
      await programEnd("a program that did not start did not end");
      return;
    }
    let start: TreeStart;
    try {
      start = await within(
        started,
        supervisorStartLimitMs,
        "the supervisor did not report its start"
      );
    } catch (error) {
      await forceEnd();
      throw new TreeStopFailure(
        "SUPERVISOR_START_UNREPORTED",
        `the supervisor did not report its start within ${supervisorStartLimitMs} ms; it was ended, and whether its programs ended is unknown`,
        {},
        { cause: error }
      );
    }
    if (start.kind === "failed") {
      await settleSupervisor();
      await programEnd("a program that did not start did not end");
      return;
    }
    await stopThroughSupervisor(graceMs);
    await programEnd("the program did not report its end");
  };
  let stopping: Promise<void> | undefined;

  const tree: LaunchedTree = {
    pid,
    lease,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    started,
    supervisorStart,
    exited,
    interrupt: () => {
      if (!leaderDone) send("interrupt");
    },
    killLeader: () => {
      if (!leaderDone) send("kill-leader");
    },
    stop: (stopOptions) => {
      if (!stopping) {
        stopping = stopTree(stopOptions?.graceMs ?? stopGraceMs);
        // 부른 쪽이 결과를 받는다. 끄기를 먼저 시작하고 결과는 나중에 받는 쪽(제품의 정리)도 있어 처리되지 않은 거부로 두지 않는다.
        void settled(stopping);
      }
      return stopping;
    },
  };
  return { tree, abandon: forceEnd, answered };
}
