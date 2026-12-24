// 러너의 정리가 맞지 않는 곳(시험 중간의 정리, node:test, Playwright, 여러 단계를 정리하는 도움)에 쓴다.
// 실패를 묶은 `AggregateError`는 목록을 펼치지 않는 출력(node:test의 TAP)을 위해 메시지에도 모든 실패를 이어 적는다.

import { readFile } from "node:fs/promises";
// node:net·node:http는 형으로만 불러온다(runtime `connect-failure-support.ts` 머리의 대역 경로 제약).
import type net from "node:net";
// 신호는 `node:process`의 `kill`로 보낸다: 시험이 이 모듈 경계에서 대역하고 전역 `process.kill`을 바꾸지 않는다.
import { kill } from "node:process";
import { hasErrorCode } from "@babojubot/contracts";
import type { TieredLifelineWatch } from "./lifeline-support.ts";
import type { Acquiring } from "./acquire-types.ts";
import type { Clock } from "./clock.ts";
import { arrivalsFor } from "./lifeline-arrivals.ts";
import type { TieredOwner } from "./tiered-owner-support.ts";
import { removeFolder } from "./remove-folder.ts";
import { listenAttempt } from "./listen-attempt.ts";
import { reportedPid } from "./test-support.ts";
import { runTree } from "./launch.ts";
import { realWithin, type StageDeadline } from "./within-support.ts";
import { folderRemoveTimeout } from "./stage-timeout.ts";
import {
  ProcessCheckFailure,
  TestAcquireFailure,
  TreeRunFailure,
} from "./test-cleanup-failure.ts";
import { treeRunEndMs, type TreeLaunch } from "./supervised.ts";
import { reportAfter } from "./test-tiers.ts";

export { neverAborted } from "./resource-owner-support.ts";
export type { Acquiring, Observation } from "./acquire-types.ts";
export type { TieredOwner } from "./tiered-owner-support.ts";
export type { StageDeadline } from "./within-support.ts";
export { ProcessCheckFailure } from "./test-cleanup-failure.ts";
// 도구 스크립트의 기다림: 남이 끝을 소유한 약속은 상한까지만 보고(`observeWithin`), 소유한 일은 상한·멈춤 뒤 끝까지 기다린다(`boundedBy`·`pollFor`).
// 모두 주입 시계로 재고, 제품 트리·명령의 끝 상한으로 기다림의 몫을 센다.
export { boundedBy, ownedUntil, pollFor } from "./script-wait.ts";
// 서버 상태의 기다림: 조직의 Event를 구독하고 그때마다 다시 읽는다.
export {
  OrganizationStreamFailure,
  readOnEvent,
} from "./organization-events-support.ts";
export { withinOn as observeWithin } from "./within.ts";
export { commandEndMs } from "./bounded-command.ts";
export { endLimitMs, supervisorStartLimitMs } from "./supervised.ts";
// 소유자의 실패. vitest 밖(Playwright e2e)에서도 그 class로 견준다.
export { TestResourceFailure } from "./resource-owner-failure.ts";

export const folderRemoveMs = 10_000;

/**
 * 지우기 하나의 보고(`reported`, 상한에서 시한 실패)와 진짜 끝(`ended`, 멈출 수 없는 `fs.rm`이 실제로 끝날 때). 진짜 끝은 보고가 알리지 못한
 * 상한 뒤 실패만 내고, 기다리지 않는 쪽(상한에서 넘어가는 도구)에서 잡히지 않은 거절이 되지 않는다.
 * 기본 상한 10초는 기본 다시 시도(3회, 대기 합 0.6초)를 담는다. 다시 시도를 늘리면 그 합보다 긴 `removeTimeoutMs`를 함께 준다.
 */
export function folderRemoval(
  folder: string,
  {
    removeTimeoutMs = folderRemoveMs,
    ...options
  }: NonNullable<Parameters<typeof removeFolder>[1]> & {
    removeTimeoutMs?: number;
  } = {}
) {
  const removing = removeFolder(folder, options);
  const reported = realWithin(removing, removeTimeoutMs, () =>
    folderRemoveTimeout(folder, removeTimeoutMs)
  );
  return {
    reported,
    ended: awaitedLater(
      Promise.allSettled([removing, reported]).then(([removal, report]) => {
        // 상한 전 실패는 보고가 받은 그 실패다(상한은 거절을 감싸지 않는다).
        if (
          removal.status === "rejected" &&
          !(report.status === "rejected" && report.reason === removal.reason)
        )
          throw removal.reason;
      })
    ),
  };
}

/** 보고만 기다리는 지우기(`folderRemoval`의 `reported`): 상한에서 알리고 넘어가는 도구와 소유자 자신의 정리가 쓴다. */
export function removeFolderWithin(
  folder: string,
  options: Parameters<typeof folderRemoval>[1] = {}
) {
  return folderRemoval(folder, options).reported;
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

/**
 * EPERM은 그 번호의 프로세스가 있다는 뜻이지만 시험이 띄운 것인지 알 수 없어(다른 사용자가 번호를 다시 씀) 원인과 함께 던진다.
 * Windows도 libuv `uv_kill`이 같은 코드를 낸다. 거두어지기 전의 좀비는 있는 것으로 답한다(좀비를 끝난 것으로 볼 곳은 `exited`).
 */
export function processAlive(pid: number) {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    if (errorCode(error) === "ESRCH") return false;
    throw new ProcessCheckFailure(
      { code: "ALIVE_UNKNOWN", pid },
      { cause: error }
    );
  }
}

/** 프로세스 그룹은 음수 번호로 준다. Windows는 SIGKILL·SIGTERM·SIGINT를 강제 종료로 보내고 이미 끝난 대상은 ESRCH로 답한다(libuv `uv_kill`). */
export function killUnlessGone(
  pid: number,
  signal: NodeJS.Signals = "SIGKILL"
) {
  try {
    kill(pid, signal);
    return true;
  } catch (error) {
    if (errorCode(error) === "ESRCH") return false;
    throw new ProcessCheckFailure(
      { code: "SIGNAL_FAILED", pid, signal },
      { cause: error }
    );
  }
}

export function awaitedLater<P extends Promise<unknown>>(promise: P): P {
  promise.catch(() => {});
  return promise;
}

/**
 * 연결이 열려 있음은 본 순간에만 그 번호가 아직 그 프로그램이라는 근거라, 열려 있음을 본 직후 사이에 기다림 없이 그 번호로 끈다.
 * 기다림은 정리의 단계 기한 하나를 나눠 쓴다: 연결(`LIFELINE_CONNECT`), 번호 파일(`HOLDER_PID_FILE`), 닫힘(`LIFELINE_CLOSE`).
 */
export function lifelineHolder(
  lifelines: Pick<TieredLifelineWatch, "hold" | "open">,
  name: string,
  pidFile: string,
  then = ""
): { code: string; end: (deadline: StageDeadline) => Promise<void> } {
  return {
    code: `process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ${lifelines.hold(name, then)}`,
    end: async (deadline) => {
      const arrived = arrivalsFor(lifelines, name);
      await deadline.within(arrived.connected(name), "LIFELINE_CONNECT", {
        what: name,
      });
      const pid = reportedPid(
        await deadline.within(readFile(pidFile, "utf8"), "HOLDER_PID_FILE", {
          what: name,
        }),
        `the pid file of ${name}`
      );
      if (lifelines.open(name)) killUnlessGone(pid);
      await deadline.within(arrived.closed(name), "LIFELINE_CLOSE", {
        what: name,
      });
    },
  };
}

/**
 * 이름의 연결이 닫히기를 정리 안에서 기다린다(연결이 온 적이 없으면 그것부터). 본문의 `closed`는 소유자의 관찰이라
 * 닫힌 소유자에서 거절되므로, 정리는 이것으로 정리 기한의 `LIFELINE_CLOSE` 단계에서 잰다.
 */
export function lifelineClosed(
  lifelines: Pick<TieredLifelineWatch, "hold" | "open">,
  name: string,
  deadline: StageDeadline
): Promise<void> {
  return deadline.within(
    arrivalsFor(lifelines, name).closed(name),
    "LIFELINE_CLOSE",
    { what: name }
  );
}

type Closable = {
  destroy(): unknown;
  once(event: "close", listener: () => void): unknown;
};

/** 서버 닫기는 연결이 모두 끝나야 끝나므로 닫기 전에 이것을 끊는다. */
function takenConnections(server: net.Server): Set<net.Socket> {
  const connections = new Set<net.Socket>();
  server.on("connection", (socket: net.Socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });
  return connections;
}

/** 듣지 못했거나 이미 닫은 서버는 `ERR_SERVER_NOT_RUNNING`으로 닫을 것이 없다. 듣기 시도가 끝나기 전에 부르지 않는다(`listenAttempt`). */
function closeListening(
  server: net.Server,
  connections: Set<net.Socket>
): Promise<void> {
  for (const socket of connections) socket.destroy();
  return new Promise<void>((resolve, reject) =>
    server.close((error) =>
      error && !hasErrorCode("ERR_SERVER_NOT_RUNNING")(error)
        ? reject(error)
        : resolve()
    )
  );
}

type ListenerOwner = Pick<TieredOwner, "acquire" | "within">;

/** 듣기 시작을 그 획득의 상한(기본 `step`)까지 `LISTEN` 단계로 기다리고, 닫힘은 놓기 기한 안에서 기다린다. */
export function acquireListener<S extends net.Server>(
  owner: ListenerOwner,
  create: () => S,
  at: net.ListenOptions,
  what: string
): Promise<S> {
  // 받은 연결은 서버를 만든 순간부터 모은다. 놓기는 얻은 서버(획득의 값)를 받고 그 연결을 먼저 끊는다.
  let connections = new Set<net.Socket>();
  const start = async () => {
    const server = create();
    connections = takenConnections(server);
    await listenAttempt(server, () => server.listen(at));
    return server;
  };
  return owner.within(
    owner.acquire(
      start,
      (server, deadline) =>
        deadline.within(closeListening(server, connections), "CLOSABLE_CLOSE"),
      what
    ),
    "LISTEN"
  );
}

/**
 * 놓기가 닫힘을 그 놓기 기한 안에서 `CLOSABLE_CLOSE` 단계로 기다린다.
 * 자원의 `error`는 듣지 않는다: 그 처리는 자원을 쓰는 시험이 맡고, 아무도 듣지 않으면 러너가 실패로 알린다.
 */
export function acquireClosable<T extends Closable>(
  owner: ListenerOwner,
  create: () => T,
  what: string
): T {
  // 닫힘은 만든 순간부터 듣는다. 놓기는 획득이 이행한 뒤에만 돌므로 그때는 늘 있다.
  let closed: Promise<void> | undefined;
  const start = () => {
    const resource = create();
    closed = new Promise<void>((resolve) =>
      resource.once("close", () => resolve())
    );
    return resource;
  };
  const closing = async (resource: T) => {
    if (!closed)
      throw new TestAcquireFailure({ code: "RELEASED_BEFORE_CLOSE", what });
    resource.destroy();
    return closed;
  };
  return owner.acquire(
    start,
    (resource, deadline) =>
      deadline.within(closing(resource), "CLOSABLE_CLOSE"),
    what
  );
}

type RunOwner = Pick<TieredOwner, "acquire" | "within" | "own">;
type RunOptions = {
  cap?: number;
  endConfirmedBy?: (deadline: StageDeadline) => Promise<unknown>;
};
type CancellableRun<T> = readonly [
  owner: RunOwner,
  run: (signal: AbortSignal) => Promise<T>,
  what: string,
  options: RunOptions & { endMs: number },
];
type PlainRun<T> = readonly [
  owner: RunOwner,
  run: () => Promise<T>,
  what: string,
  options: RunOptions & { endMs?: never },
];

/** 취소의 끝 상한을 준 실행만 신호를 받는다. 옵션과 콜백을 함께 가른다. */
const cancellableRun = <T>(
  args: CancellableRun<T> | PlainRun<T>
): args is CancellableRun<T> => args[3].endMs !== undefined;

/** 실행의 거절을 받은 끝 확인 단계가 없으면 정리가 그 끝을 확인하지 못한 것으로 정한다. */
const runStartJudgement =
  (what: string, endStepped: boolean) =>
  async (
    _failure: unknown,
    _deadline: unknown,
    { received }: { received: boolean }
  ) => {
    if (endStepped && received) return;
    throw new TestAcquireFailure({
      code: endStepped ? "RUN_FAILURE_UNTAKEN" : "RUN_NO_END_STEP",
      what,
    });
  };

/**
 * 정리가 실행을 취소하고 그 끝을 `endMs`(취소 뒤 끝나기까지의 제품·지원 상한 합) 안에 확인한다.
 * 실행의 거절은 끝을 확인하지 못한 것이라 정리가 실패하고 폴더를 남긴다. `endConfirmedBy`가 있고 시험이 받은 거절만 그 단계가 끝을 정한다.
 */
export function acquireRun<T>(
  owner: RunOwner,
  run: (signal: AbortSignal) => Promise<T>,
  what: string,
  options: RunOptions & { endMs: number }
): Acquiring<T>;
/** 신호를 받지 않는 호출: 멈출 것이 없어 취소 없이 `cap` 안에 끝을 확인한다. 거절의 판정은 같다. */
export function acquireRun<T>(
  owner: RunOwner,
  run: () => Promise<T>,
  what: string,
  options: RunOptions & { endMs?: never }
): Acquiring<T>;
export function acquireRun<T>(
  ...args: CancellableRun<T> | PlainRun<T>
): Acquiring<T> {
  const [owner, , what, { cap, endConfirmedBy }] = args;
  // 끝을 확인하는 단계는 실행보다 먼저 같은 소유자에 맡긴다: 정리의 첫 단계가 실행의 끝을 확인한 뒤에 돈다.
  if (endConfirmedBy) owner.own(endConfirmedBy, `the end of ${what}`);
  const failedStart = runStartJudgement(what, endConfirmedBy !== undefined);
  if (cancellableRun(args)) {
    const [, run, , { endMs }] = args;
    return owner.acquire(run, "ends by itself", what, {
      cap,
      cancel: { endMs },
      failedStart,
    });
  }
  const [, call] = args;
  return owner.acquire(() => call(), "ends by itself", what, {
    cap,
    failedStart,
  });
}

const ownedTreeRunOutputBytes = 1 << 20;

/** 실행 단계의 상한: 실행의 상한과 그 뒤 끝을 감싸 실행의 상한이 늘 먼저 끊는다. quick 티어 예산보다 길어 그 티어에서는 등록이 띄우기 전에 거절한다. */
export const ownedTreeRunCapMs = (limitMs: number) =>
  reportAfter(limitMs + treeRunEndMs);

/** 취소 뒤 끝 확인의 상한: 트리의 끄기와 그 끝 확인을 감싼다. 바이트 출력을 그대로 받는 실행도 같은 값을 쓴다. */
export const ownedTreeRunEndMs = reportAfter(treeRunEndMs);

type TreeRunLaunch = Omit<TreeLaunch, "stdio"> & {
  limitMs: number;
  maxOutputBytes?: number;
  /** 실행의 상한을 재는 시계(기본 실제 시계). */
  clock?: Clock;
};
type TreeRunResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

/**
 * 하위 프로그램을 띄우거나 안에 이름 있는 상한이 있는 실행에 쓴다. 끝난 실행의 종료 코드는 판정하지 않고 돌려준다(0이 아닌 끝을 보는
 * 시험이 있다). 끝을 `TREE_RUN_END` 단계로 `ownedTreeRunCapMs(limitMs)`까지 기다리고, 멈춘 실행은 그 안에서 실행의 상한이 끊는다.
 */
export async function ownedTreeRun(
  owner: RunOwner,
  launch: TreeRunLaunch,
  what: string
): Promise<TreeRunResult> {
  const { maxOutputBytes = ownedTreeRunOutputBytes, ...options } = launch;
  const run = await owner.within(
    acquireRun(
      owner,
      (signal) =>
        runTree({ ...options, signal, maxOutputBytes, overflow: "stop" }),
      what,
      {
        cap: ownedTreeRunCapMs(launch.limitMs),
        endMs: ownedTreeRunEndMs,
      }
    ),
    "TREE_RUN_END"
  );
  if (!run.started)
    throw new TreeRunFailure(
      { code: "NOT_STARTED", what, reason: run.reason },
      { cause: run.error }
    );
  const stderr = run.stderr.toString("utf8");
  if (run.stopped)
    throw new TreeRunFailure({
      code: "STOPPED",
      what,
      stoppedBy: run.stopped,
      stderr,
    });
  return {
    code: run.code,
    signal: run.signal,
    stdout: run.stdout.toString("utf8"),
    stderr,
  };
}
