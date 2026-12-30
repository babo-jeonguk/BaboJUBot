import { spawn as spawnChild, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Duplex, Readable, Writable } from "node:stream";
import {
  failureCode,
  failureMessage,
  invariantBroken,
  settled,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { leaseEnvironment } from "./lease.ts";
import { pauseOn, TimeoutFailure, withinOn, type Timers } from "./within.ts";
import type { SupervisorProblem } from "./supervisor.ts";

/** 실행기 `protocol.rs`의 `PROTOCOL`과 같아야 한다. */
export const supervisorProtocol = 8;

type Port = "ignore" | "pipe" | number;
export type TreeStdio = "pipe" | readonly [Port, Port, Port];

/** 띄울 프로그램과 그 끄기. 표준 입출력은 `TreeStreamsGiven`이 정한다. */
export type TreeProgram = {
  command: readonly [string, ...string[]];
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  record?: TreeRecord;
  /** 없으면 끄기는 트리 전체의 SIGTERM으로 시작한다. */
  interruptFirst?: InterruptFirst;
  /** Windows에서 관리자 권한을 뺀 토큰으로 띄운다. 토큰을 만들지 못하면 띄우지 않는다. */
  withoutAdministrator?: boolean;
  /** 실행기의 답과 끝을 기다리는 상한을 잰다. */
  clock: Timers;
};

/**
 * 프로그램의 표준 입출력. `heldUntilStop`이면 실행기도 그 자리를 함께 쥐고, 끄기에 답하고 끝날 때 놓는다: 그래서 그 자리가 놓였는지
 * 보는 쪽은 실행기가 트리를 끝내는 동안 놓인 것으로 보지 않는다. 쥘 수 없으면 프로그램을 띄우지 않는다.
 */
type TreeStreamsGiven =
  | { stdio: TreeStdio; output?: OutputFile; heldUntilStop?: undefined }
  /** POSIX: `fifo`는 이름 있는 통로의 쓰는 쪽이다. */
  | {
      heldUntilStop: "input";
      fifo: number;
      output?: OutputFile;
      stdio?: undefined;
    }
  /** Windows: 쥔 동안 `output`의 이름이 바뀌지 않는다. */
  | { heldUntilStop: "output"; output: OutputFile; stdio?: undefined };

/** 표준 출력과 표준 오류를 실행기가 연 이 파일(절대 경로) 끝에 잇는다. Windows에서는 쥔 프로그램이 있는 동안 파일의 이름이 바뀌지 않는다. */
type OutputFile = string;

export type TreeLaunch = TreeProgram & TreeStreamsGiven;

/** 표준 입력, 표준 출력, 표준 오류의 자리. */
export function portsOf(given: TreeStreamsGiven): Exclude<TreeStdio, "pipe"> {
  switch (given.heldUntilStop) {
    case undefined:
      return given.stdio === "pipe" ? ["pipe", "pipe", "pipe"] : given.stdio;
    case "input":
      return [given.fifo, "ignore", "ignore"];
    case "output":
      return ["ignore", "ignore", "ignore"];
  }
}

/**
 * 제 자식을 스스로 차례로 끝내는 프로그램의 끄기: 대표의 그룹에만 중단(SIGINT)을 보내고, 유예가 지나면 트리를 강제로 끝낸다.
 * 이 트리의 실행기는 SIGTERM을 받아도 서버가 있는 동안 끄지 않는다.
 */
export type InterruptFirst = {
  /** 서버를 잃은 실행기의 유예. 서버가 청한 끄기는 `stop`의 유예를 쓴다. */
  lostGraceMs: number;
  /** Windows에는 SIGINT가 없어, 이름이 `prefix`와 대표의 번호인 pipe에 이 바이트를 쓴다. */
  windowsPipe: { prefix: string; byte: number };
};

/** 읽지 못했거나 그 체제에 없는 값은 `undefined`다. */
export type TreeIdentity = {
  /** 감독 실행기의 번호. */
  pid: number;
  lease: string;
  start: string | undefined;
  boot: string | undefined;
};

/** 기록하는 실행은 `save`가 돌아온 뒤에만 프로그램을 띄운다. `save`가 던지면 띄우지 않고 `RECORD_UNSAVED`로 끝낸다. */
export type TreeRecord = {
  /** 기록이 있는 폴더(`recordFile`). 서버를 잃은 실행기는 제 트리의 끝을 확인하면 그 기록을 지운다. */
  folder: string;
  save: (identity: TreeIdentity) => void;
};

/** 실행마다 다른 표식이 이름이라, 다른 실행의 기록을 덮거나 지울 수 없다. 실행기는 제 표식의 기록만 지운다. */
export const recordFile = (folder: string, lease: string) =>
  path.resolve(folder, `${lease}.json`);

/** 실행기가 알리는 부팅 식별자의 모양(UUID). */
const bootId = "[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}";
export const bootIdPattern = new RegExp(`^${bootId}$`);

/** 실행기가 어긴 약속. `reason` 문구와 함께 남는다. */
export type ProtocolBreak =
  | { code: "OTHER_PROTOCOL"; protocol: number }
  | { code: "MALFORMED"; malformed: MalformedCode }
  | { code: "UNKNOWN_MESSAGE"; message: string } // 읽을 수 없는 메시지(모르는 이유의 답 포함)
  | { code: "OUT_OF_PHASE"; phase: string; message: string };

/** 프로그램을 띄우지 않았음이 확인된 까닭. */
export type NotStarted =
  | { code: "NOT_STARTED"; errno: string } // 프로그램이 시작하지 못했다
  | { code: "SUPERVISOR_SPAWN_FAILED"; failure: string } // 띄우기 오류의 code나 class 이름
  | { code: "SUPERVISOR_FAILED" } // 실행기가 `failed:`로 답했다
  | { code: "STREAM_NOT_HELD"; refused: HoldRefusal }
  | StartWithheld;

/** 기록하는 실행에 서버가 시작을 청하지 않은 까닭. */
type StartWithheld =
  | { code: "RECORD_UNSAVED"; failure: string } // 기록 쓰기 오류의 code나 class 이름
  | { code: "STOPPED_BEFORE_START" };

/** 프로그램을 띄웠는지 모르는 까닭. */
export type StartUnknown =
  | { code: "SUPERVISOR_ENDED" } // 보고 없이 끝났다
  | { code: "PROTOCOL_BROKEN"; protocol: ProtocolBreak };

export type StartFailure = NotStarted | StartUnknown;

/** `start-unknown`이면 프로그램이 남았을 수 있어 `stop()`이 거절한다. */
export type TreeStart =
  | {
      kind: "running";
      /** 띄운 프로그램의 번호. 프로그램이 스스로 적은 번호와 견주기만 한다. 신호에 쓰지 않는다. */
      leaderPid: number;
    }
  | {
      kind: "not-started";
      reason: string;
      error?: unknown;
      failure: NotStarted;
    }
  | {
      kind: "start-unknown";
      reason: string;
      error?: undefined;
      failure: StartUnknown;
    };

/** 실행기가 적은 신호의 이름 그대로다. Node가 모르는 이름일 수 있다(실행기가 이름을 모르는 신호는 `SIGUNKNOWN`). */
export type TreeSignal = `SIG${string}`;
export type TreeExit = { code: number | null; signal: TreeSignal | null };

export type TreeStopCode =
  | "TREE_LEFT" // `left`에 실행기의 답
  | "TREE_END_UNCONFIRMED" // 실행기가 끝을 확인하는 답 없이 끝났다(`protocolFailure`·`controlFailure`)
  | "SUPERVISOR_NO_ANSWER"
  | "SUPERVISOR_EXIT" // 답은 받았지만 실행기가 0이 아닌 종료로 끝났다(`supervisorExit`)
  | "SUPERVISOR_START_UNREPORTED"
  | "SUPERVISOR_NOT_ENDED"
  | "PROGRAM_END_UNREPORTED"
  | "SUPERVISOR_UNAVAILABLE";
/** 끌 때까지 쥘 자리를 쥐지 못한 까닭. 실행기 `protocol.rs`의 `HoldRefused`와 시험 벡터로 맞춘다. */
export const holdRefusals = [
  "HOLD_UNSUPPORTED",
  "HOLD_NOT_A_PIPE",
  "HOLD_NOT_WRITABLE",
  "HOLD_FAILED",
] as const;
export type HoldRefusal = (typeof holdRefusals)[number];

/** 끄기 뒤 프로그램이 남은 이유. 실행기 `protocol.rs`의 `LeftReason`과 시험 벡터로 맞춘다. */
export const leftReasons = [
  "TREE_NOT_ENDED",
  "UNCOUNTED",
  "UNCHECKED", // 우리 것일 수 있는 프로그램을 확인하지 못해 신호하지 않았다(`unchecked`)
  "PROGRAM_NOT_ENDED",
  "PROGRAM_END_UNREAD",
  "JOB_NOT_EMPTIED",
] as const;
export type LeftReason = (typeof leftReasons)[number];

/** 트리는 끝났지만 끄는 길에서 실패한 일. 실행기 `leftover.rs`의 `Step`과 시험 벡터로 맞춘다. */
export const stepFailures = [
  "CHANNEL_FAILED",
  "MESSAGE_REFUSED",
  "SIGNAL_REFUSED",
  "LOOK_FAILED",
] as const;
export type StepFailure = (typeof stepFailures)[number];

/** 이 트리의 것으로 확인된 남은 프로그램. `name`은 실행 파일 이름이고 읽지 못했으면 없다. */
export type LeftProgram = {
  place: "group" | "outside";
  pid: number;
  name?: string;
};

/** 대표의 그룹 안과 밖에 남은 수. `listed`에는 그 앞쪽 몇 개만 있다(실행기의 `PROGRAMS_LISTED`). */
export type ProgramsLeft = {
  group: number;
  outside: number;
  listed: readonly LeftProgram[];
};

type TreeStopDetails = {
  left?: string;
  leftReason?: LeftReason;
  programs?: ProgramsLeft;
  /** 우리 것일 수 있지만 확인하지 못한 프로그램의 수. */
  unchecked?: number;
  /** 트리는 끝났지만 그 길에서 실패한 일과, 그 까닭을 적은 실행기의 글. */
  failed?: readonly StepFailure[];
  failedDetail?: string;
  protocolFailure?: string;
  protocolBreak?: ProtocolBreak;
  supervisorProblem?: SupervisorProblem;
  controlFailure?: string;
  supervisorExit?: TreeExit;
};

/** 끄기 실패의 식별 값. 사람용 글(`left`·`failedDetail`·`protocolFailure`)을 빼서 JSON으로 다닌다. */
export type TreeStopProblem = { code: TreeStopCode } & Omit<
  TreeStopDetails,
  "left" | "failedDetail" | "protocolFailure"
>;

export class TreeStopFailure extends Error {
  override readonly name = "TreeStopFailure";
  readonly code: TreeStopCode;
  declare readonly left?: string;
  declare readonly leftReason?: LeftReason;
  declare readonly programs?: ProgramsLeft;
  declare readonly unchecked?: number;
  declare readonly failed?: readonly StepFailure[];
  declare readonly failedDetail?: string;
  declare readonly protocolFailure?: string;
  declare readonly protocolBreak?: ProtocolBreak;
  declare readonly supervisorProblem?: SupervisorProblem;
  declare readonly controlFailure?: string;
  declare readonly supervisorExit?: TreeExit;
  constructor(
    code: TreeStopCode,
    message: string,
    details: TreeStopDetails = {},
    options?: ErrorOptions
  ) {
    super(message, options);
    this.code = code;
    for (const [key, value] of Object.entries(details))
      if (value !== undefined)
        Object.defineProperty(this, key, { value, enumerable: true });
  }
}

/** 대표와 그 그룹의 끝은 확인했고, 남았거나 확인하지 못한 것은 그룹 밖에만 있다. */
export function onlyOutsideLeft({ leftReason, programs }: TreeStopFailure) {
  switch (leftReason) {
    case "UNCHECKED":
      return true;
    case "TREE_NOT_ENDED":
      return programs?.group === 0;
    case undefined:
    case "UNCOUNTED":
    case "PROGRAM_NOT_ENDED":
    case "PROGRAM_END_UNREAD":
    case "JOB_NOT_EMPTIED":
      return false;
  }
}

/**
 * 이 트리의 것으로 아는 프로그램은 대표까지 모두 끝났고, 남은 것은 우리 것인지 확인하지 못한 프로그램뿐이다. 그래서 대표가 하던 일은
 * 더 이어지지 않는다. 도는 실행기가 제 트리를 끈 답에만 쓴다: 실행기를 잃은 실행의 정리는 대표의 그룹을 보지 못한다.
 */
export function knownProgramsEnded({ leftReason }: TreeStopFailure) {
  switch (leftReason) {
    case "UNCHECKED":
      return true;
    case undefined:
    case "TREE_NOT_ENDED":
    case "UNCOUNTED":
    case "PROGRAM_NOT_ENDED":
    case "PROGRAM_END_UNREAD":
    case "JOB_NOT_EMPTIED":
      return false;
  }
}

/** 모든 필드를 빠짐없이 적게 하는 형: 끄기 실패에 필드가 늘면 `stopProblemOf`가 형 검사에서 걸린다. */
type EveryField<T> = { [K in keyof Required<T>]: T[K] };

/** 없는 필드는 `undefined`로 두어 JSON에서 빠진다. */
export function stopProblemOf(failure: TreeStopFailure): TreeStopProblem {
  const problem: EveryField<TreeStopProblem> = {
    code: failure.code,
    leftReason: failure.leftReason,
    programs: failure.programs,
    unchecked: failure.unchecked,
    failed: failure.failed,
    protocolBreak: failure.protocolBreak,
    supervisorProblem: failure.supervisorProblem,
    controlFailure: failure.controlFailure,
    supervisorExit: failure.supervisorExit,
  };
  return problem;
}

/** 실제로 열린 통로. 띄우지 못했으면 하나도 없다. */
export type TreeStreams = {
  stdin?: Writable | undefined;
  stdout?: Readable | undefined;
  stderr?: Readable | undefined;
};

export type SupervisedTree = {
  /** 프로그램이 아니라 감독 실행기의 번호다. 실행기를 띄우지 못했으면 없다. */
  pid: number | undefined;
  lease: string;
  started: Promise<TreeStart>;
  /**
   * 감독 실행기가 첫 메시지로 알린 자기 시작 시각. 알리지 못했거나 띄우지 못했으면 `undefined`다.
   * Windows 값은 정수 안전 범위를 넘어 숫자 문자열로 둔다.
   */
  supervisorStart: Promise<string | undefined>;
  /** 대표가 끝났다. 시작하지 못했거나 시작했는지 모를 때도 이행한다. 자손은 `stop()`까지 남는다. */
  exited: Promise<TreeExit>;
  /** 대표의 그룹에 중단(SIGINT)을 보내게 한다. 끄기가 아니다. 시작 전에 불러도 시작한 뒤에 닿는다. Windows에는 없다. */
  interrupt(): void;
  /** 사고 재현용: 대표만 강제로 끝낸다. 자손은 남고 `stop()`이 끈다. 끄기 대신 쓰지 않는다. */
  killLeader(): void;
  /** `graceMs`는 첫 신호 뒤 유예이고 첫 부름의 값만 쓴다(Windows는 `interruptFirst`가 없으면 바로 끈다). */
  stop(options?: { graceMs?: number }): Promise<void>;
};

export type SupervisorCommand = {
  file: string;
  args: string[];
  options: { argv0?: string; windowsVerbatimArguments?: boolean };
};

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

/** 실행기가 첫 메시지로 알리는 값 하나: 값, 읽지 못한 까닭, 그 체제에는 없음. */
export type Told =
  | { kind: "value"; value: string }
  | { kind: "unread"; code: string }
  | { kind: "nothing" };

export type SupervisorMessage =
  | { kind: "hello"; start: Told; boot: Told }
  /** 다른 판의 첫 메시지. 판 번호 뒤는 그 판의 것이라 읽지 않는다. */
  | { kind: "other-protocol"; protocol: number }
  | { kind: "ok"; pid: number }
  | { kind: "failed"; reason: string; refused?: HoldRefusal }
  | { kind: "not-started"; code: string; reason: string }
  | { kind: "exit"; code: number | null; signal: TreeSignal | null }
  | EndedMessage
  | ({ kind: "left-program" } & LeftProgram)
  | LeftMessage;

/**
 * `ended`는 트리의 끝을 확인한 답이다. `supervisor-gone`은 Windows의 정리만 한다: 기록된 실행기가 사라져 그것만 쥐던 job이 트리를
 * 끝내지만, 그 끝을 볼 수 있는 쪽이 없다.
 */
export const endAnswers = ["ended", "supervisor-gone"] as const;
export type EndConfirmed = (typeof endAnswers)[number];

type EndedMessage = {
  kind: EndConfirmed;
  failed?: {
    steps: readonly [StepFailure, ...StepFailure[]];
    detail: string;
  };
};

type LeftMessage = { kind: "left"; detail: string } & (
  | { reason: Exclude<LeftReason, "TREE_NOT_ENDED" | "UNCHECKED"> }
  | {
      reason: "TREE_NOT_ENDED";
      group: number;
      outside: number;
      unchecked: number;
    }
  | { reason: "UNCHECKED"; unchecked: number }
);

/** 수는 그 이유에 정해진 개수만큼, 그리고 반드시 붙는다. */
function leftAnswer(
  reason: string,
  counts: readonly number[],
  detail: string
): LeftMessage | undefined {
  if (!counts.every(Number.isSafeInteger)) return undefined;
  const known = leftReasons.find((each) => each === reason);
  switch (known) {
    case undefined:
      return undefined;
    case "TREE_NOT_ENDED": {
      const [group, outside, unchecked, ...more] = counts;
      return group !== undefined &&
        outside !== undefined &&
        unchecked !== undefined &&
        more.length === 0
        ? { kind: "left", reason: known, group, outside, unchecked, detail }
        : undefined;
    }
    case "UNCHECKED": {
      const [unchecked, ...more] = counts;
      return unchecked !== undefined && more.length === 0
        ? { kind: "left", reason: known, unchecked, detail }
        : undefined;
    }
    case "UNCOUNTED":
    case "PROGRAM_NOT_ENDED":
    case "PROGRAM_END_UNREAD":
    case "JOB_NOT_EMPTIED":
      return counts.length === 0
        ? { kind: "left", reason: known, detail }
        : undefined;
  }
}

const valueOf = (told: Told) =>
  told.kind === "value" ? told.value : undefined;

function readTold(text: string): Told {
  if (text === "-") return { kind: "nothing" };
  return text.startsWith("-:")
    ? { kind: "unread", code: text.slice(2) }
    : { kind: "value", value: text };
}

const helloCells = new RegExp(
  `^ (\\d+|-(?::[A-Z0-9_]+)?) (${bootId}|-(?::[A-Z0-9_]+)?)$`
);

function firstMessage(
  protocol: number,
  rest: string
): SupervisorMessage | undefined {
  if (protocol !== supervisorProtocol)
    return { kind: "other-protocol", protocol };
  const [, start, boot] = helloCells.exec(rest) ?? [];
  return start !== undefined && boot !== undefined
    ? { kind: "hello", start: readTold(start), boot: readTold(boot) }
    : undefined;
}

function endedAnswer(
  kind: EndConfirmed,
  named: string,
  detail: string
): EndedMessage | undefined {
  const [first, ...rest] = named
    .split(",")
    .map((step) => stepFailures.find((each) => each === step));
  return first !== undefined && rest.every((step) => step !== undefined)
    ? { kind, failed: { steps: [first, ...rest], detail } }
    : undefined;
}

/** 끄기의 답. `undefined`면 답 없이 통로가 닫혔다. */
type EndAnswer = EndedMessage | LeftMessage;

type LineReader = (line: string) => SupervisorMessage | undefined;

/** 메시지마다 하나다. 한 줄에 맞는 모양은 많아야 하나라 차례는 뜻이 없다. */
const lineReaders: readonly LineReader[] = [
  (line) => {
    const [, protocol, rest = ""] =
      /^babojubot-supervisor (\d+)( .*)?$/.exec(line) ?? [];
    return protocol === undefined
      ? undefined
      : firstMessage(Number(protocol), rest);
  },
  (line) => {
    const [, pid] = /^ok (\d+)$/.exec(line) ?? [];
    return pid === undefined ? undefined : { kind: "ok", pid: Number(pid) };
  },
  (line) => {
    const [, reason] = /^failed: (.*)$/.exec(line) ?? [];
    return reason === undefined ? undefined : { kind: "failed", reason };
  },
  (line) => {
    const [, code, reason] = /^failed ([A-Z_]+): (.*)$/.exec(line) ?? [];
    const refused = holdRefusals.find((each) => each === code);
    return refused === undefined || reason === undefined
      ? undefined
      : { kind: "failed", reason, refused };
  },
  (line) => {
    const [, code, reason] = /^not-started ([A-Z0-9]+): (.*)$/.exec(line) ?? [];
    return code === undefined || reason === undefined
      ? undefined
      : { kind: "not-started", code, reason };
  },
  (line) => {
    const [, code] = /^exit (-?\d+)$/.exec(line) ?? [];
    return code === undefined
      ? undefined
      : { kind: "exit", code: Number(code), signal: null };
  },
  (line) => {
    const [, name] = /^exit-signal SIG([A-Z0-9]+)$/.exec(line) ?? [];
    return name === undefined
      ? undefined
      : { kind: "exit", code: null, signal: `SIG${name}` };
  },
  (line) => {
    const kind = endAnswers.find((each) => each === line);
    return kind && { kind };
  },
  (line) => {
    const [, word, steps, detail] =
      /^([a-z-]+) ([A-Z_]+(?:,[A-Z_]+)*): (.*)$/.exec(line) ?? [];
    const kind = endAnswers.find((each) => each === word);
    return kind === undefined || steps === undefined || detail === undefined
      ? undefined
      : endedAnswer(kind, steps, detail);
  },
  (line) => {
    const [, place, pid, name] =
      /^left-program (group|outside) (\d+)(?: (.+))?$/s.exec(line) ?? [];
    return pid === undefined
      ? undefined
      : {
          kind: "left-program",
          place: place === "group" ? "group" : "outside",
          pid: Number(pid),
          ...(name !== undefined && { name }),
        };
  },
  (line) => {
    const [, reason, counts, detail] =
      /^left ([A-Z_]+)((?: \d+)*): (.*)$/.exec(line) ?? [];
    return reason === undefined || counts === undefined || detail === undefined
      ? undefined
      : leftAnswer(reason, counts.split(" ").slice(1).map(Number), detail);
  },
];

export function readSupervisorLine(
  text: string
): SupervisorMessage | undefined {
  const line = text.trimEnd();
  for (const read of lineReaders) {
    const message = read(line);
    if (message) return message;
  }
  return undefined;
}

/** 실행기는 프로그램을 띄운 직후 시작 응답을 쓴다. */
export const supervisorStartLimitMs = 10_000;
/** 실행기가 유예 뒤 끝을 기다리는 10초와 다시 보는 2초(`protocol.rs`의 `stop_limit`)에 여유를 둔 값이다. */
export const supervisorStopLimitMs = 20_000;
export const endLimitMs = 10_000;
/** 실행기 `protocol.rs`의 `DEFAULT_GRACE`와 같다. */
export const stopGraceMs = 2000;
/** 실행기 `protocol.rs`의 `stop_limit`과 같다. 끄기의 모든 단계가 이 마감 하나를 함께 쓴다: 시작한 끄기는 서버를 잃어도 이 안에 끝난다. */
export const supervisorEndMs = (graceMs: number) => graceMs + 12_000;
/** 실행기 `protocol.rs`의 `OWN_END_LIMIT`과 같다: 서버를 잃은 실행기가 제 트리를 끝내는 상한. */
export const supervisorOwnEndMs = supervisorEndMs(stopGraceMs);
export const trialLimitMs = 15_000;

const windows = () => process.platform === "win32";

/** 프로그램이 시작하지 못한 오류. Node.js의 spawn 시작 오류와 같은 필드(`code`·`syscall`·`path`)를 갖는다. */
export class SpawnStartFailure extends Error {
  override readonly name = "SpawnStartFailure";
  readonly code: string;
  readonly errno: string;
  readonly syscall: string;
  readonly path: string;
  readonly spawnargs: readonly string[];
  constructor(options: TreeProgram, code: string, reason?: string) {
    const [command] = options.command;
    super(`spawn ${command} ${code}${reason ? ` (${reason})` : ""}`);
    this.code = code;
    this.errno = code;
    this.syscall = `spawn ${command}`;
    this.path = command;
    this.spawnargs = [...options.command.slice(1), ...options.args];
  }
}

const withheldReasons: Record<StartWithheld["code"], string> = {
  RECORD_UNSAVED: "its record could not be saved",
  STOPPED_BEFORE_START: "it was stopped before it started",
};

export class StartWithheldFailure extends Error {
  override readonly name = "StartWithheldFailure";
  readonly code: StartWithheld["code"];
  constructor(code: StartWithheld["code"], options?: ErrorOptions) {
    super(`the program was not started: ${withheldReasons[code]}`, options);
    this.code = code;
  }
}

function savingFailure(record: TreeRecord, identity: TreeIdentity) {
  try {
    record.save(identity);
    return undefined;
  } catch (cause) {
    return new StartWithheldFailure("RECORD_UNSAVED", { cause });
  }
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
  | "LENGTH_OVER_LIMIT"
  | "NO_LENGTH"
  | "NO_COLON"
  | "LEADING_ZERO"
  | "NO_COMMA"
  | "NOT_UTF8";

const malformedReasons: Record<MalformedCode, string> = {
  LENGTH_OVER_LIMIT: "its length is over the limit",
  NO_LENGTH: "it does not start with its length",
  NO_COLON: 'no ":" after its length',
  LEADING_ZERO: "its length has a leading zero",
  NO_COMMA: 'no "," after it',
  NOT_UTF8: "it is not UTF-8",
};

/** 감독 실행기가 보낸 바이트가 netstring 틀을 어겼다. 코드는 감독 실행기 쪽 읽기와 시험 벡터로 맞춘다. */
export class ControlMessageMalformed extends Error {
  override readonly name = "ControlMessageMalformed";
  readonly code: MalformedCode;
  constructor(code: MalformedCode, options?: ErrorOptions) {
    super(`malformed control message: ${malformedReasons[code]}`, options);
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
      const afterDigits = this.pending.findIndex(
        (byte) => byte < 0x30 || byte > 0x39
      );
      const digits = afterDigits < 0 ? this.pending.length : afterDigits;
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
      try {
        messages.push(new TextDecoder("utf-8", { fatal: true }).decode(body));
      } catch (error) {
        throw new ControlMessageMalformed("NOT_UTF8", { cause: error });
      }
    }
  }
}

/** 이 패키지가 가진 전이 표가 깨졌다. 실행기가 보낸 것이 아니다. */
export class SupervisorProtocolDefinitionError extends Error {
  override readonly name = "SupervisorProtocolDefinitionError";
  readonly code = "SUPERVISOR_PROTOCOL_INVALID";
  readonly line: number;
  constructor(line: number) {
    super(`line ${line} of the supervisor's transitions is not a transition`);
    this.line = line;
  }
}

/** `transition <단계> <사건> <다음 단계>` 줄만 읽는다. 다른 종류의 줄은 시험의 자료다. */
export function readTransitions(text: string): ReadonlyMap<string, string> {
  const read = new Map<string, string>();
  for (const [index, line] of text.split("\n").entries()) {
    const [kind, phase, event, next, ...more] = line.trim().split(/\s+/);
    if (kind !== "transition") continue;
    if (
      phase === undefined ||
      event === undefined ||
      next === undefined ||
      more.length > 0
    )
      throw new SupervisorProtocolDefinitionError(index + 1);
    read.set(`${phase} ${event}`, next);
  }
  return read;
}

const transitions = readTransitions(
  readFileSync(
    new URL("../supervisor/protocol-transitions.txt", import.meta.url),
    "utf8"
  )
);

export function nextPhase(phase: string, event: string): string | undefined {
  return transitions.get(`${phase} ${event}`);
}

/** 답은 받았지만 그 길에서 실패한 일. 확인한 것만 적는다. */
function tellFailedSteps(
  answer: EndConfirmed,
  { steps }: NonNullable<EndedMessage["failed"]>
) {
  const options = { fields: { failed: steps } };
  switch (answer) {
    case "ended":
      diagnostic(
        "warn",
        "process.tree-ended-after-failures",
        "a tree ended, but steps on the way to its end failed",
        options
      );
      return;
    case "supervisor-gone":
      diagnostic(
        "warn",
        "process.supervisor-gone-after-failures",
        "a lost run's supervisor is gone, but steps on the way to its end failed",
        options
      );
      return;
  }
}

/** 정리만 청한 실행기는 첫 메시지 다음에 정리의 답만 쓴다. */
const cleaningPhase =
  nextPhase("starting", "clean") ??
  invariantBroken("the supervisor's transitions have no cleaning phase");

/** 실행기를 띄웠는데 청한 통로가 없다. 띄우지 못한 것과 다르다. */
export class TreePipeError extends Error {
  override readonly name = "TreePipeError";
  readonly code = "TREE_PIPE_UNAVAILABLE";
  readonly port: keyof TreeStreams | "control";
  constructor(port: keyof TreeStreams | "control") {
    super(`the supervisor was started without its ${port} pipe`);
    this.port = port;
  }
}

/** 띄우지 못하면(EMFILE 등) Node는 통로를 하나도 만들지 않아, 형과 달리 `stdio`가 없다. */
function openedPipes({ stdio = [] }: { stdio?: ChildProcess["stdio"] | [] }) {
  const [stdin, stdout, stderr, control] = stdio;
  return {
    streams: {
      stdin: stdin instanceof Writable ? stdin : undefined,
      stdout: stdout instanceof Readable ? stdout : undefined,
      stderr: stderr instanceof Readable ? stderr : undefined,
    },
    control: control instanceof Duplex ? control : undefined,
  };
}

/** 기록된 실행기의 번호와, 그 실행기가 스스로 알린 시작 시각. */
export type RecordedSupervisor = { pid: number; start: string };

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
    /** 프로그램을 띄우지 않고, 서버와 함께 죽은 이 실행기의 실행이 남긴 것만 정리한다. */
    clean?: RecordedSupervisor;
  } = {}
): {
  tree: SupervisedTree;
  streams: TreeStreams;
  /** 실행기가 알린 이 부팅의 식별자. 없거나 읽지 못한 체제면 `undefined`다. */
  boot: Promise<string | undefined>;
  abandon: () => Promise<void>;
  /** 정리의 답. 끝내지 못했거나 답이 없으면 던진다. */
  answered: (limitMs: number) => Promise<EndConfirmed>;
} {
  // 정리만 청할 때 기록의 표식은 견주기만 하므로 모양을 따지지 않는다.
  const { env, leases } = clean
    ? { env: options.env, leases: [] }
    : leaseEnvironment(options.env, lease, inherited);
  const [stdin, stdout, stderr] = portsOf(options);
  // Linux·macOS의 실행기는 자기 세션에서 돌아 터미널의 중단(Ctrl-C)을 받지 않고 통로가 끝날 때 트리를 끈다.
  // Windows의 실행기는 Node.js의 묶음 안에 두어 서버 프로세스가 어떻게 끝나든 함께 끝난다.
  const child = spawnChild(command.file, command.args, {
    ...command.options,
    cwd: options.cwd,
    env,
    stdio: [stdin, stdout, stderr, "pipe"],
    windowsHide: true,
    detached: !windows(),
  });
  const { streams, control } = openedPipes(child);
  const pid = child.pid;

  // 넷 다 처음 알린 것이 남는다.
  const { promise: started, resolve: reportStart } =
    Promise.withResolvers<TreeStart>();
  const { promise: supervisorStart, resolve: reportSupervisorStart } =
    Promise.withResolvers<string | undefined>();
  const { promise: boot, resolve: reportBoot } = Promise.withResolvers<
    string | undefined
  >();
  const { promise: exited, resolve: resolveExit } =
    Promise.withResolvers<TreeExit>();
  const programsLeft: LeftProgram[] = [];
  let leaderDone = false;
  const reportExit = (exit: TreeExit) => {
    leaderDone = true;
    resolveExit(exit);
  };
  child.on("error", (error) => {
    // 띄운 뒤의 오류(신호를 보내지 못함 등)는 끝남이 아니다. 끝났는지는 stop()이 확인한다.
    if (pid !== undefined) {
      diagnostic(
        "warn",
        "process.supervisor-reported-error",
        "a supervisor reported an error; stop() checks whether its tree ended",
        { cause: error }
      );
      return;
    }
    reportStart({
      kind: "not-started",
      reason: error.message,
      error,
      failure: { code: "SUPERVISOR_SPAWN_FAILED", failure: failureCode(error) },
    });
    reportExit({ code: null, signal: null });
  });

  /** `undefined`는 답 없이 통로가 닫혔다는 뜻이다. */
  const { promise: ended, resolve: reportEnd } = Promise.withResolvers<
    EndAnswer | undefined
  >();
  let supervisorExit: TreeExit | undefined;
  let controlFailure: string | undefined;
  let protocolFailure: string | undefined;
  let protocolBreak: ProtocolBreak | undefined;
  /** 실행기가 청을 거절한 까닭(`failed:`). */
  let refusal: string | undefined;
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
  const within = <T>(promise: Promise<T>, ms: number, what: string) =>
    withinOn(options.clock, promise, ms, () => new TimeoutFailure(what, ms));
  const forceEnd = async () => {
    child.kill("SIGKILL");
    control?.destroy();
    for (const stream of Object.values(streams)) stream?.destroy();
    try {
      await within(
        supervisorGone,
        endLimitMs,
        `process ${pid} (the supervisor) did not end after SIGKILL`
      );
    } catch (error) {
      throw new TreeStopFailure(
        "SUPERVISOR_NOT_ENDED",
        failureMessage(error),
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
    reportStart({
      kind: "start-unknown",
      reason,
      failure: { code: "PROTOCOL_BROKEN", protocol: broke },
    });
    reportEnd(undefined);
    child.kill("SIGKILL");
    control?.destroy();
  };
  /** 실행기는 시작을 청하기 전에 통로가 닫히면 아무것도 띄우지 않고 끝난다. */
  const withholdStart = (failure: StartWithheld, error: Error) => {
    phase = "done";
    reportStart({
      kind: "not-started",
      reason: error.message,
      error,
      failure,
    });
    control?.destroy();
  };
  /** 기록하는 실행은 실행기의 첫 메시지를 받아야 기록할 수 있다. 그 전에는 시작을 청하지 않는다. */
  const startAfterRecord = (
    record: TreeRecord,
    supervisor: number,
    told: Pick<TreeIdentity, "start" | "boot">
  ) => {
    const unsaved = savingFailure(record, { pid: supervisor, lease, ...told });
    if (unsaved)
      withholdStart(
        { code: "RECORD_UNSAVED", failure: failureCode(unsaved.cause) },
        unsaved
      );
    else send("start");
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
      // 읽기는 제 거절만 던진다. 다른 것은 이 읽기의 결함이다.
      if (!(error instanceof ControlMessageMalformed)) throw error;
      breakProtocol(
        { code: "MALFORMED", malformed: error.code },
        `the supervisor broke the protocol: ${error.message}`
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
          message === undefined
            ? { code: "UNKNOWN_MESSAGE", message: text }
            : { code: "OUT_OF_PHASE", phase, message: text },
          `the supervisor broke the protocol: ${JSON.stringify(text)} is not allowed after phase ${phase}`
        );
        return;
      }
      phase = next;
      switch (message.kind) {
        case "other-protocol":
          breakProtocol(
            { code: "OTHER_PROTOCOL", protocol: message.protocol },
            `the supervisor speaks protocol ${message.protocol}, this server needs ${supervisorProtocol}; build it again ("pnpm --filter @babojubot/process run build") or install the matching package`
          );
          return;
        case "hello": {
          const unread = [message.start, message.boot].flatMap((told) =>
            told.kind === "unread" ? [told.code] : []
          );
          // 읽지 못한 값은 기록에 없어서, 그 기록은 다음 시작의 복구가 확인하지 못하고 남긴다.
          if (unread.length > 0)
            diagnostic(
              "warn",
              "process.supervisor-identity-unread",
              "a supervisor could not read its start or this boot's id, which a restart needs to check what the run left",
              { fields: { unread } }
            );
          const identity = {
            start: valueOf(message.start),
            boot: valueOf(message.boot),
          };
          reportSupervisorStart(identity.start);
          reportBoot(identity.boot);
          if (options.record && pid !== undefined)
            startAfterRecord(options.record, pid, identity);
          if (clean) phase = cleaningPhase;
          break;
        }
        case "ok":
          reportStart({ kind: "running", leaderPid: message.pid });
          break;
        case "failed":
          refusal = message.reason;
          reportStart({
            kind: "not-started",
            reason: message.reason,
            failure: message.refused
              ? { code: "STREAM_NOT_HELD", refused: message.refused }
              : { code: "SUPERVISOR_FAILED" },
          });
          break;
        case "not-started": {
          const error = new SpawnStartFailure(
            options,
            message.code,
            message.reason
          );
          reportStart({
            kind: "not-started",
            reason: error.message,
            error,
            failure: { code: "NOT_STARTED", errno: message.code },
          });
          break;
        }
        case "exit":
          reportExit({ code: message.code, signal: message.signal });
          break;
        case "ended":
        case "supervisor-gone":
          reportEnd(message);
          break;
        case "left-program":
          programsLeft.push({
            place: message.place,
            pid: message.pid,
            ...(message.name !== undefined && { name: message.name }),
          });
          break;
        case "left":
          reportEnd(message);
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
    reportBoot(undefined);
    reportStart({
      kind: "start-unknown",
      reason: protocolFailure ?? "the supervisor ended before it reported",
      failure: protocolBreak
        ? { code: "PROTOCOL_BROKEN", protocol: protocolBreak }
        : { code: "SUPERVISOR_ENDED" },
    });
    reportExit({ code: null, signal: null });
    reportEnd(undefined);
  });
  const missing = (
    [
      ["stdin", stdin === "pipe" && !streams.stdin],
      ["stdout", stdout === "pipe" && !streams.stdout],
      ["stderr", stderr === "pipe" && !streams.stderr],
      ["control", !control],
    ] as const
  ).find(([, absent]) => absent);
  // 띄운 뒤라 던지지 않는다. 실행기를 끝내면 시작도 끝도 확인하지 못한 것으로 알려지고, `stop()`이 이 원인으로 거절한다.
  if (pid !== undefined && missing) {
    const problem = new TreePipeError(missing[0]);
    controlFailure = problem.code;
    diagnostic(
      "error",
      "process.supervisor-pipe-unavailable",
      "a supervisor was started without a pipe it needs; it is ended",
      { fields: { port: problem.port }, cause: problem }
    );
    child.kill("SIGKILL");
    control?.destroy();
  }
  const send = (message: string) => {
    if (control && !control.destroyed && control.writable)
      control.write(encodeMessage(message));
  };
  // 시작까지의 말은 한 번에 쓴다: 실행기가 앞의 말을 거절하고 닫은 뒤 쓰면, 쓰기의 실패가 이미 온 거절의 까닭까지 버린다.
  control?.cork();
  if (!clean) for (const [name, value] of leases) send(`env ${name}=${value}`);
  if (lease) send(`marker ${lease}`);
  if (clean) send(`recorded ${clean.pid} ${clean.start}`);
  if (options.interruptFirst) {
    const { lostGraceMs, windowsPipe } = options.interruptFirst;
    send(`stop-by interrupt ${lostGraceMs}`);
    if (windows())
      send(`interrupt-pipe ${windowsPipe.byte} ${windowsPipe.prefix}`);
  }
  if (options.output !== undefined) send(`output ${options.output}`);
  if (options.heldUntilStop !== undefined)
    send(`hold-for-stop ${options.heldUntilStop}`);
  if (options.withoutAdministrator && windows()) send("restricted");
  if (options.record)
    send(`record ${recordFile(options.record.folder, lease)}`);
  else send(clean ? "clean" : "start");
  control?.uncork();

  const settleSupervisor = async () => {
    const waited = new AbortController();
    const gone = await Promise.race([
      supervisorGone.then(() => true),
      pauseOn(options.clock, endLimitMs, waited.signal).then(() => false),
    ]);
    waited.abort();
    if (!gone) await forceEnd();
  };
  /** 끝을 알린 답도 실행기가 정상으로 끝나야 받는다. */
  const confirmed = ({ kind, failed }: EndedMessage): EndConfirmed => {
    if (supervisorExit?.code !== 0)
      throw new TreeStopFailure(
        "SUPERVISOR_EXIT",
        `the supervisor answered "${kind}" but exited with ${supervisorExit?.signal ?? `code ${supervisorExit?.code}`}${failed ? ` (${failed.detail})` : ""}`,
        {
          supervisorExit,
          failed: failed?.steps,
          failedDetail: failed?.detail,
        }
      );
    if (failed !== undefined) tellFailedSteps(kind, failed);
    return kind;
  };
  const answered = async (limitMs: number): Promise<EndConfirmed> => {
    let answer: EndAnswer | undefined;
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
        failureMessage(unanswered),
        {},
        { cause: unanswered }
      );
    if (answer === undefined)
      throw new TreeStopFailure(
        "TREE_END_UNCONFIRMED",
        `the supervisor ended without confirming that its programs ended${refusal ? ` (${refusal})` : ""}${protocolFailure ? ` (${protocolFailure})` : ""}${controlFailure ? ` (control channel: ${controlFailure})` : ""}`,
        { protocolFailure, protocolBreak, controlFailure, supervisorExit }
      );
    switch (answer.kind) {
      case "left":
        throw new TreeStopFailure(
          "TREE_LEFT",
          `programs of this tree did not end (left: ${answer.detail})`,
          {
            left: answer.detail,
            leftReason: answer.reason,
            ...(answer.reason === "UNCHECKED" && {
              unchecked: answer.unchecked,
            }),
            ...(answer.reason === "TREE_NOT_ENDED" && {
              programs: {
                group: answer.group,
                outside: answer.outside,
                listed: programsLeft,
              },
              unchecked: answer.unchecked,
            }),
          }
        );
      case "ended":
      case "supervisor-gone":
        return confirmed(answer);
    }
  };
  /** 제 트리를 끄는 실행기의 답이다. 실행기가 사라졌다는 답은 정리에만 있고, 전이 표가 그 밖의 자리에서 거절한다. */
  const treeEnded = async (limitMs: number) => {
    const answer = await answered(limitMs);
    switch (answer) {
      case "ended":
        return;
      case "supervisor-gone":
        return invariantBroken(
          "a supervisor told of its own tree that its supervisor is gone"
        );
    }
  };
  const stopThroughSupervisor = async (graceMs: number) => {
    // 약속을 어겨 끝난 실행기에는 끄기를 보내지 않고 답 없음으로 판단한다.
    const next = nextPhase(phase, "stop");
    if (next !== undefined) {
      phase = next;
      send(`stop ${graceMs}`);
    }
    await treeEnded(graceMs + supervisorStopLimitMs);
  };
  const programEnd = async (what: string) => {
    try {
      await within(exited, endLimitMs, what);
    } catch (error) {
      throw new TreeStopFailure(
        "PROGRAM_END_UNREPORTED",
        failureMessage(error),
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
    if (options.record && phase === "hello")
      withholdStart(
        { code: "STOPPED_BEFORE_START" },
        new StartWithheldFailure("STOPPED_BEFORE_START")
      );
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
    switch (start.kind) {
      case "not-started":
        await settleSupervisor();
        await programEnd("a program that did not start did not end");
        return;
      case "start-unknown":
        // 끝의 답 없이 끝난 실행기라 확인하지 못한 끝으로 거절한다.
        await treeEnded(supervisorStopLimitMs);
        return;
      case "running":
        await stopThroughSupervisor(graceMs);
        await programEnd("the program did not report its end");
        return;
    }
  };
  /** 시작의 답을 받은 뒤에 보낸다: 그 전에 쓰면 거절하고 닫은 실행기에 대한 쓰기의 실패가 이미 온 거절의 까닭을 버린다. */
  const tellLeader = (message: "interrupt" | "kill-leader") =>
    void started.then(({ kind }) => {
      if (kind === "running" && !leaderDone) send(message);
    });
  let stopping: Promise<void> | undefined;

  const tree: SupervisedTree = {
    pid,
    lease,
    started,
    supervisorStart,
    exited,
    interrupt: () => tellLeader("interrupt"),
    killLeader: () => tellLeader("kill-leader"),
    stop: (stopOptions) => {
      if (!stopping) {
        stopping = stopTree(stopOptions?.graceMs ?? stopGraceMs);
        // 부른 쪽이 결과를 받는다. 끄기를 먼저 시작하고 결과는 나중에 받는 쪽(제품의 정리)도 있어 처리되지 않은 거부로 두지 않는다.
        void settled(stopping);
      }
      return stopping;
    },
  };
  return { tree, streams, boot, abandon: forceEnd, answered };
}
