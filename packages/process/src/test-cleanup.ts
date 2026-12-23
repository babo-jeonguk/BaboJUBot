// 러너의 정리가 맞지 않는 곳(시험 중간의 정리, node:test, Playwright, 여러 단계를 정리하는 도움)에 쓴다.
// 실패를 묶은 `AggregateError`는 목록을 펼치지 않는 출력(node:test의 TAP)을 위해 메시지에도 모든 실패를 이어 적는다.

import { readFile } from "node:fs/promises";
// node:net·node:http는 형으로만 불러온다(runtime `connect-failure-support.ts` 머리의 대역 경로 제약).
import type net from "node:net";
// 신호는 `node:process`의 `kill`로 보낸다: 시험이 이 모듈 경계에서 대역하고 전역 `process.kill`을 바꾸지 않는다.
import { kill } from "node:process";
import { hasErrorCode } from "@babojubot/contracts";
import type { LifelineWatch } from "./lifeline-support.ts";
import type { Acquire, AcquiredWithin, Acquiring } from "./acquire-types.ts";
import { arrivalsOf, tieredLifelines } from "./lifeline-arrivals.ts";
import { TestResourceMisuse } from "./resource-owner-failure.ts";
import type { TieredOwner } from "./tiered-owner-support.ts";
import { removeFolder } from "./remove-folder.ts";
import { listenAttempt } from "./listen-attempt.ts";
import { reportedPid, type Deadline } from "./test-support.ts";
import { runTree } from "./launch.ts";
import {
  isStageDeadline,
  isUntieredDeadline,
  realWithin,
  type StageDeadline,
} from "./within-support.ts";
import {
  isTieredCall,
  ownerStartWithin,
  ownerWithinFailing,
} from "./owner-within.ts";
import { folderRemoveTimeout } from "./stage-timeout.ts";
import {
  ProcessCheckFailure,
  TestAcquireFailure,
  TreeRunFailure,
} from "./test-cleanup-failure.ts";
import { treeRunEndMs, type TreeLaunch } from "./supervised.ts";
import { outerMarginMs, reportAfter } from "./test-tiers.ts";

export {
  defaultStopTimeoutMs,
  neverAborted,
  ownedStep,
  withOwner,
  type ResourceOwner,
  type ResourceOwnerOptions,
} from "./resource-owner-support.ts";
export type { Acquiring, Observation } from "./acquire-types.ts";
export type { TieredOwner } from "./tiered-owner-support.ts";
export type { StageDeadline } from "./within-support.ts";
// 다른 패키지의 두 얼굴 도움이 소유자의 출처를 같은 판정으로 가른다.
export { isTieredCall } from "./owner-within.ts";
export { ProcessCheckFailure } from "./test-cleanup-failure.ts";
// 도구 스크립트의 기다림: 남이 끝을 소유한 약속은 상한까지만 보고(`observeWithin`), 소유한 일은 상한·멈춤 뒤 끝까지 기다린다(`boundedBy`·`pollFor`).
// 모두 주입 시계로 재고, 제품 트리·명령의 끝 상한으로 기다림의 몫을 센다.
export { boundedBy, ownedUntil, pollFor } from "./script-wait.ts";
export { withinOn as observeWithin } from "./within.ts";
export { commandEndMs } from "./bounded-command.ts";
export { endLimitMs, supervisorStartLimitMs } from "./supervised.ts";
// 소유자(`withOwner`)의 실패. vitest 밖(Playwright e2e)에서도 그 class로 견준다.
export { TestResourceFailure } from "./resource-owner-failure.ts";

export const folderRemoveMs = 10_000;

/**
 * 셀 수 없는 몫이라 시험이 정한 값이다. 덮는 것: 로컬 `mkdtemp`(보통 바로 끝남).
 * @untiered
 */
export const folderMakeMs = 10_000;

/**
 * 안에 이름 있는 상한이 없는 프로그램 한 번(git 한 번, mkfifo·ps·taskkill 등)의 보고 시한이다. 평소 2초 안에 끝난다.
 * 안에 이름 있는 상한이 있거나 하위 프로그램을 띄우면 트리로 돌리고, 시한은 안쪽 상한의 합에 이름 있는 상한이 없는 프로그램 하나마다 이 값을 더한다.
 * @untiered
 */
export const childCommandMs = 30_000;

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

type HolderLifelines = Pick<
  LifelineWatch,
  "hold" | "connected" | "open" | "closed"
>;
type TieredHolderLifelines = Pick<LifelineWatch, "hold" | "open"> & {
  readonly [tieredLifelines]: true;
};

/**
 * 연결이 열려 있음은 본 순간에만 그 번호가 아직 그 프로그램이라는 근거라, 열려 있음을 본 직후 사이에 기다림 없이 그 번호로 끈다.
 * 기다림(연결, 번호 파일, 닫힘)은 부른 쪽이 준 기한 하나를 나눠 쓴다.
 * @untiered
 */
export function lifelineHolder(
  lifelines: HolderLifelines & { readonly [tieredLifelines]?: never },
  name: string,
  pidFile: string,
  then?: string
): { code: string; end: (deadline: Deadline) => Promise<void> };
/** 티어 감시: 정리의 단계 기한으로 연결(`LIFELINE_CONNECT`), 번호 파일(`HOLDER_PID_FILE`), 닫힘(`LIFELINE_CLOSE`)을 기다린다. */
export function lifelineHolder(
  lifelines: TieredHolderLifelines,
  name: string,
  pidFile: string,
  then?: string
): { code: string; end: (deadline: StageDeadline) => Promise<void> };
export function lifelineHolder(
  lifelines: HolderLifelines | TieredHolderLifelines,
  name: string,
  pidFile: string,
  then = ""
) {
  const pidRead = `the pid file of ${name}`;
  return {
    code: `process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ${lifelines.hold(name, then)}`,
    end: async (deadline: Deadline | StageDeadline) => {
      // 기한과 감시는 같은 얼굴이어야 한다: 섞이면 어느 기다림으로 끝을 확인할지 정할 수 없다.
      const arrived = arrivalsOf(lifelines);
      if (arrived && isStageDeadline(deadline)) {
        await deadline.within(arrived.connected(name), "LIFELINE_CONNECT", {
          what: name,
        });
        const pid = reportedPid(
          await deadline.within(readFile(pidFile, "utf8"), "HOLDER_PID_FILE", {
            what: name,
          }),
          pidRead
        );
        if (lifelines.open(name)) killUnlessGone(pid);
        await deadline.within(arrived.closed(name), "LIFELINE_CLOSE", {
          what: name,
        });
        return;
      }
      if (
        arrived ||
        !("connected" in lifelines) ||
        !isUntieredDeadline(deadline)
      )
        throw new TestResourceMisuse({ code: "HOLDER_MISMATCH", name });
      await deadline.within(
        lifelines.connected(name, deadline.remainingMs()),
        `${name} to connect`
      );
      const pid = reportedPid(
        await deadline.within(readFile(pidFile, "utf8"), pidRead),
        pidRead
      );
      if (lifelines.open(name)) killUnlessGone(pid);
      await deadline.within(
        lifelines.closed(name, deadline.remainingMs()),
        `${name} to close`
      );
    },
  };
}

/**
 * 티어 감시에서 이름의 연결이 닫히기를 정리 안에서 기다린다(연결이 온 적이 없으면 그것부터). 본문의 `closed`는 소유자의 관찰이라
 * 닫힌 소유자에서 거절되므로, 정리는 이것으로 정리 기한의 `LIFELINE_CLOSE` 단계에서 잰다.
 */
export function lifelineClosed(
  lifelines: TieredHolderLifelines,
  name: string,
  deadline: StageDeadline
): Promise<void> {
  const arrived = arrivalsOf(lifelines);
  if (!arrived) throw new TestResourceMisuse({ code: "HOLDER_MISMATCH", name });
  return deadline.within(arrived.closed(name), "LIFELINE_CLOSE", {
    what: name,
  });
}

type Closable = {
  destroy(): unknown;
  once(event: "close", listener: () => void): unknown;
};
/** @untiered */
export const listenerListenMs = 10_000;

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

type UntieredListenerOwner = { acquire: Acquire; within: AcquiredWithin };
type TieredListenerOwner = Pick<TieredOwner, "acquire" | "within">;
type ListenerArgs<S> =
  | readonly [
      owner: UntieredListenerOwner,
      create: () => S,
      at: net.ListenOptions,
      what: string,
      options?: { listenMs?: number },
    ]
  | readonly [
      owner: TieredListenerOwner,
      create: () => S,
      at: net.ListenOptions,
      what: string,
    ];

/** @untiered */
export function acquireListener<S extends net.Server>(
  owner: UntieredListenerOwner,
  create: () => S,
  at: net.ListenOptions,
  what: string,
  options?: { listenMs?: number }
): Promise<S>;
/** 티어 소유자: 듣기 시작을 그 획득의 상한(기본 `step`)까지 `LISTEN` 단계로 기다리고, 닫힘은 놓기 기한 안에서 기다린다. */
export function acquireListener<S extends net.Server>(
  owner: TieredListenerOwner,
  create: () => S,
  at: net.ListenOptions,
  what: string
): Promise<S>;
export function acquireListener<S extends net.Server>(
  ...args: ListenerArgs<S>
): Promise<S> {
  const [, create, at, what] = args;
  // 받은 연결은 서버를 만든 순간부터 모은다. 놓기는 얻은 서버(획득의 값)를 받고 그 연결을 먼저 끊는다.
  let connections = new Set<net.Socket>();
  const start = async () => {
    const server = create();
    connections = takenConnections(server);
    await listenAttempt(server, () => server.listen(at));
    return server;
  };
  if (isTieredCall(args)) {
    const [owner] = args;
    return owner.within(
      owner.acquire(
        start,
        (server, deadline) =>
          deadline.within(
            closeListening(server, connections),
            "CLOSABLE_CLOSE"
          ),
        what
      ),
      "LISTEN"
    );
  }
  const [owner, , , , { listenMs = listenerListenMs } = {}] = args;
  const listening = owner.acquire(
    start,
    (server, deadline) =>
      deadline.within(closeListening(server, connections), `${what} to close`),
    what,
    // 정리가 듣기 시도의 끝을 확인하는 시한은 본문이 그것을 기다리는 상한과 같은 값이다.
    { startMs: listenMs }
  );
  return ownerWithinFailing(
    owner,
    listening,
    listenMs,
    `${what} did not start listening`,
    () => new TestAcquireFailure({ code: "LISTEN_TIMEOUT", what, ms: listenMs })
  );
}

type ClosableArgs<T> =
  | readonly [owner: UntieredListenerOwner, create: () => T, what: string]
  | readonly [owner: TieredListenerOwner, create: () => T, what: string];

/**
 * 자원의 `error`는 듣지 않는다: 그 처리는 자원을 쓰는 시험이 맡고, 아무도 듣지 않으면 러너가 실패로 알린다.
 * @untiered
 */
export function acquireClosable<T extends Closable>(
  owner: UntieredListenerOwner,
  create: () => T,
  what: string
): T;
/** 티어 소유자: 놓기가 닫힘을 그 놓기 기한 안에서 `CLOSABLE_CLOSE` 단계로 기다린다. */
export function acquireClosable<T extends Closable>(
  owner: TieredListenerOwner,
  create: () => T,
  what: string
): T;
export function acquireClosable<T extends Closable>(
  ...args: ClosableArgs<T>
): T {
  const [, create, what] = args;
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
  if (isTieredCall(args))
    return args[0].acquire(
      start,
      (resource, deadline) =>
        deadline.within(closing(resource), "CLOSABLE_CLOSE"),
      what
    );
  return args[0].acquire(
    start,
    async (resource, deadline) => {
      await deadline.within(closing(resource), `${what} to close`, {
        code: "CLOSABLE_CLOSE",
      });
    },
    what
  );
}

type UntieredRunOwner = {
  acquire: Acquire;
  within: AcquiredWithin;
  atClose: (end: () => void) => void;
  own: (step: (deadline: Deadline) => Promise<unknown>, what?: string) => void;
};
type TieredRunOwner = Pick<TieredOwner, "acquire" | "within" | "own">;
type UntieredRunOptions = {
  endConfirmedBy?: (deadline: Deadline) => Promise<unknown>;
  startMs?: number;
};
type TieredRunOptions = {
  cap?: number;
  endMs: number;
  endConfirmedBy?: (deadline: StageDeadline) => Promise<unknown>;
};
/** 신호를 받지 않는 호출: 멈출 것이 없어 취소를 선언하지 않는다. */
type TieredCallOptions = {
  cap?: number;
  endConfirmedBy?: (deadline: StageDeadline) => Promise<unknown>;
};
type TieredRunArgs<T> = readonly [
  owner: TieredRunOwner,
  run: (signal: AbortSignal) => Promise<T>,
  what: string,
  options: TieredRunOptions,
];
type TieredCallArgs<T> = readonly [
  owner: TieredRunOwner,
  run: () => Promise<T>,
  what: string,
  options: TieredCallOptions,
];
type RunArgs<T> =
  | readonly [
      owner: UntieredRunOwner,
      run: (signal: AbortSignal) => Promise<T>,
      what: string,
      options?: UntieredRunOptions,
    ]
  | TieredRunArgs<T>
  | TieredCallArgs<T>;

/** 취소의 끝 상한을 준 실행만 신호를 받는다. */
const cancellableRun = <T>(
  args: TieredRunArgs<T> | TieredCallArgs<T>
): args is TieredRunArgs<T> => "endMs" in args[3];

/** 실행의 거절을 받은 끝 확인 단계가 없으면 정리가 그 끝을 확인하지 못한 것으로 정한다. 두 얼굴이 함께 쓰는 판정이다. */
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
 * 끝의 확인 시한(`startMs`, 없으면 소유자의 `stopTimeoutMs`)은 취소 뒤 끝나기까지의 상한 합(`treeRunEndMs`)보다 커야 한다.
 * 실행의 거절은 끝을 확인하지 못한 것이라 정리가 실패하고 폴더를 남긴다. `endConfirmedBy`가 있고 시험이 받은 거절만 그 단계가 끝을 정한다.
 * @untiered
 */
export function acquireRun<T>(
  owner: UntieredRunOwner,
  run: (signal: AbortSignal) => Promise<T>,
  what: string,
  options?: UntieredRunOptions
): Acquiring<T>;
/**
 * 티어 소유자: 정리가 실행을 취소하고 그 끝을 `endMs`(취소 뒤 끝나기까지의 제품·지원 상한 합) 안에 확인한다. 거절의 판정은 옛 얼굴과
 * 같다.
 */
export function acquireRun<T>(
  owner: TieredRunOwner,
  run: (signal: AbortSignal) => Promise<T>,
  what: string,
  options: TieredRunOptions
): Acquiring<T>;
/** 티어 소유자의 신호를 받지 않는 호출: 취소 없이 `cap` 안에 끝을 확인한다. 거절의 판정은 같다. */
export function acquireRun<T>(
  owner: TieredRunOwner,
  run: () => Promise<T>,
  what: string,
  options: TieredCallOptions
): Acquiring<T>;
export function acquireRun<T>(...args: RunArgs<T>): Acquiring<T> {
  if (isTieredCall(args)) {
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
  const [owner, run, what, { endConfirmedBy, startMs } = {}] = args;
  const cancel = new AbortController();
  // 닫는 순간 취소한다. 닫힌 소유자는 여기서 던지므로 실행을 시작하지 않는다.
  owner.atClose(() => cancel.abort());
  if (endConfirmedBy) owner.own(endConfirmedBy, `the end of ${what}`);
  return owner.acquire(() => run(cancel.signal), "ends by itself", what, {
    startMs,
    failedStart: runStartJudgement(what, endConfirmedBy !== undefined),
  });
}

const ownedTreeRunOutputBytes = 1 << 20;

/** @untiered */
export const ownedTreeRunMs = (limitMs: number) => limitMs + treeRunEndMs;

/** 티어 얼굴의 실행 단계 상한: 실행의 상한과 그 뒤 끝을 감싸 실행의 상한이 늘 먼저 끊는다. quick 티어 예산보다 길어 그 티어에서는 등록이 띄우기 전에 거절한다. */
export const ownedTreeRunCapMs = (limitMs: number) =>
  ownedTreeRunMs(limitMs) + outerMarginMs;

/** 티어 얼굴의 취소 뒤 끝 확인 상한: 트리의 끄기와 그 끝 확인을 감싼다. 바이트 출력을 그대로 받는 실행도 같은 값을 쓴다. */
export const ownedTreeRunEndMs = reportAfter(treeRunEndMs);

/** @untiered */
export const ownedTreeRunOwner = (limitMs: number) => ({
  stopTimeoutMs: ownedTreeRunMs(limitMs),
  removeTimeoutMs: folderRemoveMs,
});

type TreeRunLaunch = Omit<TreeLaunch, "stdio"> & {
  limitMs: number;
  maxOutputBytes?: number;
};
type TreeRunArgs =
  | readonly [owner: UntieredRunOwner, launch: TreeRunLaunch, what: string]
  | readonly [owner: TieredRunOwner, launch: TreeRunLaunch, what: string];
type TreeRunResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

/**
 * 하위 프로그램을 띄우거나 안에 이름 있는 상한이 있는 실행에 쓴다. 단일 명령 한 번은 `spawnSync`(`childCommandMs`, SIGKILL)로 띄운다.
 * 끝난 실행의 종료 코드는 판정하지 않고 돌려준다(0이 아닌 끝을 보는 시험이 있다).
 * @untiered
 */
export async function ownedTreeRun(
  owner: UntieredRunOwner,
  launch: TreeRunLaunch,
  what: string
): Promise<TreeRunResult>;
/**
 * 티어 소유자: 실행의 끝을 `TREE_RUN_END` 단계로 `ownedTreeRunCapMs(limitMs)`까지 기다린다. 멈춘 실행은 그 안에서 실행의 상한이 끊는다.
 * 정리는 실행을 취소하고 그 끝을 `treeRunEndMs`에 여유를 더한 시한 안에 확인한다.
 */
export async function ownedTreeRun(
  owner: TieredRunOwner,
  launch: TreeRunLaunch,
  what: string
): Promise<TreeRunResult>;
export async function ownedTreeRun(
  ...args: TreeRunArgs
): Promise<TreeRunResult> {
  const [, launch, what] = args;
  const { maxOutputBytes = ownedTreeRunOutputBytes, ...options } = launch;
  const runTreeWith = (signal: AbortSignal) =>
    runTree({ ...options, signal, maxOutputBytes, overflow: "stop" });
  const run = isTieredCall(args)
    ? await args[0].within(
        acquireRun(args[0], runTreeWith, what, {
          cap: ownedTreeRunCapMs(launch.limitMs),
          endMs: ownedTreeRunEndMs,
        }),
        "TREE_RUN_END"
      )
    : await untieredTreeRun(args[0], runTreeWith, what, launch.limitMs);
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

function untieredTreeRun(
  owner: UntieredRunOwner,
  runTreeWith: (signal: AbortSignal) => ReturnType<typeof runTree>,
  what: string,
  limitMs: number
) {
  const ms = ownedTreeRunMs(limitMs);
  return ownerStartWithin(
    owner,
    (startMs) => acquireRun(owner, runTreeWith, what, { startMs }),
    {
      acquisition: what,
      ms,
      failure: `${what} did not end`,
      expired: () => new TreeRunFailure({ code: "NOT_ENDED", what, ms }),
    }
  );
}
