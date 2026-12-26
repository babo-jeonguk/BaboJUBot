import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { invariantBroken, settled } from "@babojubot/contracts";
import {
  endLimitMs,
  onlyOutsideLeft,
  SpawnStartFailure,
  superviseTree,
  TreeStopFailure,
  type LaunchedTree,
  type RecordedSupervisor,
  type TreeLaunch,
} from "./supervised.ts";
import { ForeignMarker } from "./lease.ts";
import { realClock, type Clock } from "./clock.ts";
import { TimeoutFailure, withinOn } from "./within.ts";
import {
  supervisorLaunch,
  supervisorUnavailable,
  type SupervisorProblem,
  type SupervisorUnavailable,
} from "./supervisor.ts";

export { prepareSupervisor } from "./supervisor.ts";
export type {
  LaunchedTree,
  TreeExit,
  TreeIdentity,
  TreeLaunch,
  TreeRecord,
  TreeStart,
  TreeStdio,
} from "./supervised.ts";

/** 거절의 구조. `reason`은 문구에 그대로 들어가는 원인이다. */
export type TreeLaunchRefusal =
  | {
      code: "SUPERVISOR_UNAVAILABLE";
      problem: SupervisorProblem;
      reason: string;
    }
  | { code: "FOREIGN_MARKER"; variable: string; reason: string };

const refusalMessage = (detail: TreeLaunchRefusal) =>
  detail.code === "SUPERVISOR_UNAVAILABLE"
    ? `감독 실행기를 준비하지 못해 프로그램을 시작하지 않았습니다. 이유: ${detail.reason}`
    : `실행 시도의 표식이 이 제품이 만든 모양이 아니라 프로그램을 시작하지 않았습니다. 이유: ${detail.reason}`;

/** 문구가 실행 시도의 실패 원인으로 그대로 보인다(서버 dispatcher). */
export class TreeLaunchRefused extends Error {
  override readonly name = "TreeLaunchRefused";
  readonly code: TreeLaunchRefusal["code"];
  readonly detail: TreeLaunchRefusal;
  constructor(detail: TreeLaunchRefusal, options?: ErrorOptions) {
    super(refusalMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 띄우기 전에 다른 자원(격리 실행의 중계)을 여는 쪽이 먼저 부른다. */
export function requireSupervisor() {
  const unavailable = supervisorUnavailable();
  if (unavailable !== undefined) throw refusedFor(unavailable);
}

const refusedFor = ({ reason, problem }: SupervisorUnavailable) =>
  new TreeLaunchRefused({ code: "SUPERVISOR_UNAVAILABLE", problem, reason });

function missingProgram(options: TreeLaunch, lease: string): LaunchedTree {
  const error = new SpawnStartFailure(options, "ENOENT");
  const stdio =
    options.stdio === "pipe" ? ["pipe", "pipe", "pipe"] : options.stdio;
  const closedOutput = (kind: unknown) =>
    kind === "pipe" ? Readable.from([]) : null;
  return {
    pid: undefined,
    lease,
    stdin:
      stdio[0] === "pipe"
        ? new Writable({ write: (_chunk, _encoding, done) => done() })
        : null,
    stdout: closedOutput(stdio[1]),
    stderr: closedOutput(stdio[2]),
    started: Promise.resolve({
      kind: "not-started",
      reason: error.message,
      error,
      failure: { code: "NOT_STARTED", errno: "ENOENT" },
    }),
    supervisorStart: Promise.resolve(undefined),
    exited: Promise.resolve({ code: null, signal: null }),
    interrupt: () => {},
    killLeader: () => {},
    stop: () => Promise.resolve(),
  };
}

export function launchTree(
  options: TreeLaunch & { stdio: "pipe" }
): LaunchedTree<Writable, Readable>;
export function launchTree(options: TreeLaunch): LaunchedTree;
export function launchTree(options: TreeLaunch): LaunchedTree {
  const lease = randomUUID();
  const supervised = supervisorLaunch(options.command, options.args, {
    env: options.env,
    cwd: options.cwd,
  });
  if (supervised.kind === "not-found") return missingProgram(options, lease);
  if (supervised.kind === "unavailable") throw refusedFor(supervised);
  try {
    return superviseTree(supervised.launch, options, lease).tree;
  } catch (error) {
    if (error instanceof ForeignMarker)
      throw new TreeLaunchRefused(
        {
          code: "FOREIGN_MARKER",
          variable: error.variable,
          reason: error.message,
        },
        { cause: error }
      );
    throw error;
  }
}

/** 트리가 끝났는데 출력이 닫히지 않았다(트리 밖의 누군가가 쥠). */
export class OutputOpenAfterEnd extends TimeoutFailure {
  override readonly name = "OutputOpenAfterEnd";
  constructor(ms: number) {
    super("the output did not close after the tree ended", ms);
  }
}

export type TreeRun =
  | { started: false; error: unknown; reason: string }
  | {
      started: true;
      code: number | null;
      signal: NodeJS.Signals | null;
      stdout: Buffer;
      stderr: Buffer;
      /** 상한을 넘어 뒤를 버린 스트림. 정확히 상한이면 넘은 것이 아니다. */
      excess: { stdout: boolean; stderr: boolean };
      stopped?: "limit" | "aborted" | "output";
    };

export type TreeRunOptions = Omit<TreeLaunch, "stdio"> & {
  limitMs: number;
  signal?: AbortSignal;
  maxOutputBytes: number;
  overflow: "stop" | "truncate";
  /** 상한을 재는 시계(기본 실제 시계). */
  clock?: Clock;
};

/**
 * 끄기가 끝을 확인하지 못한 실행. 표식과 실행기로 나중에 다시 확인한다. 다시 확인은 남은 것을 끄므로 도는 실행으로는 만들 수 없다:
 * 끄기가 거절됐을 때 `unconfirmedEnd`만 만든다.
 */
class LeftRun {
  readonly #lease: string;
  /** 실행기가 제 시작 시각을 알리지 못했으면 없다. */
  readonly supervisor: RecordedSupervisor | undefined;
  readonly failure: TreeStopFailure;
  constructor(
    lease: string,
    supervisor: RecordedSupervisor | undefined,
    failure: TreeStopFailure
  ) {
    this.#lease = lease;
    this.supervisor = supervisor;
    this.failure = failure;
  }
  get lease() {
    return this.#lease;
  }
}
export type { LeftRun };

/** 답과 정리는 따로 정해진다. 정리를 확인하지 못했으면 온전한 답만 싣는다. */
type TreeOutcome =
  | { cleanup: "confirmed"; answer: TreeRun }
  | { cleanup: "unconfirmed"; left: LeftRun; answer?: TreeRun };

/**
 * 돌려주면 트리는 끝났거나 시작하지 않았다. 거절은 형으로 가른다: `TreeLaunchRefused`는 시작하지 않았고, `OutputOpenAfterEnd`는
 * 트리의 끝을 확인했다. 그 밖의 거절은 모두 끝을 확인하지 못한 것이다.
 */
export async function runTree(options: TreeRunOptions): Promise<TreeRun> {
  const outcome = await collectRun(options);
  if (outcome.cleanup === "unconfirmed") throw outcome.left.failure;
  return outcome.answer;
}

/**
 * `runTree`와 같되, 대표가 스스로 끝나고 출력이 닫혔으면 그룹 밖에 남은 프로그램이 답을 버리지 않는다. 남은 것이 하는 일이 답을 바꿀 수 없는
 * 조회에만 쓴다. 끝을 확인하지 못한 실행은 답이 있든 없든 먼저 `onLeft`가 받는다.
 */
export async function runForAnswer(
  options: TreeRunOptions,
  onLeft: (left: LeftRun) => void
): Promise<TreeRun> {
  const outcome = await collectRun(options);
  if (outcome.cleanup === "confirmed") return outcome.answer;
  onLeft(outcome.left);
  if (outcome.answer === undefined) throw outcome.left.failure;
  return outcome.answer;
}

/** 트리를 끈다. 끝을 확인했으면 `undefined`다. */
export async function unconfirmedEnd(
  tree: Pick<LaunchedTree, "lease" | "pid" | "supervisorStart" | "stop">
): Promise<LeftRun | undefined> {
  try {
    await tree.stop();
    return undefined;
  } catch (error) {
    if (!(error instanceof TreeStopFailure)) throw error;
    const { lease, pid, supervisorStart } = tree;
    // 이미 알린 값만 쓴다. 인사 없이 멈춰 끝나지도 않는 실행기는 영영 알리지 않는다.
    const start = await Promise.race([
      supervisorStart,
      Promise.resolve(undefined),
    ]);
    return new LeftRun(
      lease,
      pid === undefined || start === undefined ? undefined : { pid, start },
      error
    );
  }
}

async function collectRun(options: TreeRunOptions): Promise<TreeOutcome> {
  const { clock = realClock, ...launch } = options;
  const tree = launchTree({ ...launch, stdio: ["ignore", "pipe", "pipe"] });
  let stopped: "limit" | "aborted" | "output" | undefined;
  let requestStop!: () => void;
  const stopRequested = new Promise<void>((resolve) => {
    requestStop = resolve;
  });
  const stopFor = (reason: "limit" | "aborted" | "output") => {
    if (stopped) return;
    stopped = reason;
    requestStop();
    // 결과는 아래에서 같은 stop()을 기다려 받는다.
    void settled(tree.stop());
  };
  const collect = (stream: Readable) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let excess = false;
    stream.on("data", (chunk: Buffer) => {
      const room = options.maxOutputBytes - size;
      if (chunk.length > room) {
        if (room > 0) chunks.push(chunk.subarray(0, room));
        size = options.maxOutputBytes;
        excess = true;
        if (options.overflow === "stop") stopFor("output");
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    const closed = new Promise<void>((resolve) =>
      stream.once("close", resolve)
    );
    return {
      closed,
      bytes: () => Buffer.concat(chunks),
      excess: () => excess,
    };
  };
  const stdout = collect(tree.stdout!);
  const stderr = collect(tree.stderr!);
  const timer = clock.setTimeout(() => stopFor("limit"), options.limitMs);
  const abort = () => stopFor("aborted");
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  try {
    await Promise.race([tree.exited, stopRequested]);
    clock.clearTimeout(timer);
    const left = await unconfirmedEnd(tree);
    if (left && (stopped || !onlyOutsideLeft(left.failure)))
      return { cleanup: "unconfirmed", left };
    // 끄기가 끝났으면 시작 결과와 대표의 끝은 이미 알려졌다.
    const start = await tree.started;
    switch (start.kind) {
      case "not-started":
        return {
          cleanup: "confirmed",
          answer: { started: false, error: start.error, reason: start.reason },
        };
      case "start-unknown":
        return invariantBroken(
          "a tree whose start is unknown was stopped as if it had ended"
        );
      case "running":
        break;
    }
    const exit = await tree.exited;
    // 트리가 끝났으니 출력이 닫히지 않으면 트리 밖의 누군가가 쥔 것이다.
    try {
      await withinOn(
        realClock,
        Promise.all([stdout.closed, stderr.closed]).then(() => undefined),
        endLimitMs,
        () => new OutputOpenAfterEnd(endLimitMs)
      );
    } catch (error) {
      tree.stdout!.destroy();
      tree.stderr!.destroy();
      // 그룹 밖에 남은 것이 쥐었다. 트리의 끝을 확인한 것이 아니다.
      if (left) return { cleanup: "unconfirmed", left };
      throw error;
    }
    const answer: TreeRun = {
      started: true,
      code: exit.code,
      signal: exit.signal,
      stdout: stdout.bytes(),
      stderr: stderr.bytes(),
      excess: { stdout: stdout.excess(), stderr: stderr.excess() },
      ...(stopped ? { stopped } : {}),
    };
    return left
      ? { cleanup: "unconfirmed", left, answer }
      : { cleanup: "confirmed", answer };
  } finally {
    clock.clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  }
}
