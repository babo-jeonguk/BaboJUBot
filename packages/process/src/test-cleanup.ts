// 러너의 정리가 맞지 않는 곳(시험 중간의 정리, node:test, Playwright, 여러 단계를 정리하는 도움)에 쓴다.
// 실패를 묶은 `AggregateError`는 목록을 펼치지 않는 출력(node:test의 TAP)을 위해 메시지에도 모든 실패를 이어 적는다.

import { readFile } from "node:fs/promises";
// node:net·node:http는 형으로만 불러온다(runtime `connect-failure-support.ts` 머리의 대역 경로 제약).
import type net from "node:net";
// 신호는 `node:process`의 `kill`로 보낸다: 시험이 이 모듈 경계에서 대역하고 전역 `process.kill`을 바꾸지 않는다.
import { kill } from "node:process";
import { attemptAll, hasErrorCode } from "@babojubot/contracts";
import type { LifelineWatch } from "./lifeline-support.ts";
import type { Acquire, AcquiredWithin, Acquiring } from "./acquire-types.ts";
import { removeFolder } from "./remove-folder.ts";
import { listenAttempt } from "./listen-attempt.ts";
import { reportedPid, withinDeadline, type Deadline } from "./test-support.ts";
import { runTree } from "./launch.ts";
import { realWithin } from "./within-support.ts";
import { ownerStartWithin, ownerWithinFailing } from "./owner-within.ts";
import {
  FolderCleanupFailure,
  ProcessCheckFailure,
  TestAcquireFailure,
  TreeRunFailure,
} from "./test-cleanup-failure.ts";
import type { ResourceOwner } from "./resource-owner-support.ts";
import type { TreeLaunch } from "./supervised.ts";
import { treeRunEndMs } from "./tree-limits-support.ts";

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
// 스위트 정의(scripts)가 CI 시한 식의 입력 모양을 형으로 받는 입구다. 티어 값과 식은 시험 쪽 입구(test-support)에만 둔다.
export type { SuiteStep } from "./test-tiers.ts";
export { ProcessCheckFailure } from "./test-cleanup-failure.ts";
// 소유자(`withOwner`)의 실패. vitest 밖(Playwright e2e)에서도 그 class로 견준다.
export { TestResourceFailure } from "./resource-owner-failure.ts";

export type CleanupStep = () => unknown;

export const folderRemoveMs = 10_000;

/** 셀 수 없는 몫이라 시험이 정한 값이다. 덮는 것: 로컬 `mkdtemp`(보통 바로 끝남). */
export const folderMakeMs = 10_000;

/**
 * 안에 이름 있는 상한이 없는 프로그램 한 번(git 한 번, mkfifo·ps·taskkill 등)의 보고 시한이다. 평소 2초 안에 끝난다.
 * 안에 이름 있는 상한이 있거나 하위 프로그램을 띄우면 트리로 돌리고, 시한은 안쪽 상한의 합에 이름 있는 상한이 없는 프로그램 하나마다 이 값을 더한다.
 */
export const childCommandMs = 30_000;

/**
 * 기본 상한 10초는 기본 다시 시도(3회, 대기 합 0.6초)를 담는다. 다시 시도를 늘리면 그 합보다 긴 `removeTimeoutMs`를 함께 준다.
 * 상한은 기다림만 끝낸다: 진행 중인 `fs.rm`은 멈출 수단이 없어 그 뒤에도 돌 수 있다.
 */
export function removeFolderWithin(
  folder: string,
  {
    removeTimeoutMs = folderRemoveMs,
    ...options
  }: NonNullable<Parameters<typeof removeFolder>[1]> & {
    removeTimeoutMs?: number;
  } = {}
) {
  return realWithin(
    removeFolder(folder, options),
    removeTimeoutMs,
    () =>
      new FolderCleanupFailure({
        code: "REMOVE_TIMEOUT",
        folder,
        ms: removeTimeoutMs,
      })
  );
}

/** 순서만 맡고 상한을 두지 않는다: 멈춤과 마지막 단계(`remove`)가 각자 상한을 가진다. */
export function folderCleanup(remove: CleanupStep) {
  const stops: CleanupStep[] = [];
  let cleaning: Promise<void> | undefined;
  return {
    own(stop: CleanupStep) {
      if (cleaning) throw new FolderCleanupFailure({ code: "CLOSED" });
      stops.push(stop);
    },
    cleanUp: () =>
      (cleaning ??= (async () => {
        await attemptAll([...stops].reverse());
        await remove();
      })()),
  };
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
 * 기다림(연결, 번호 파일, 닫힘)은 받은 기한 하나를 나눠 쓰고, 기한을 주지 않는 정리에서는 `holderEndMs`를 쓴다.
 */
/** `folderCleanup`의 멈춤에는 상한이 없어 이것이 그 끝이다. */
const holderEndMs = 9_000;
export function lifelineHolder(
  lifelines: Pick<LifelineWatch, "hold" | "connected" | "open" | "closed">,
  name: string,
  pidFile: string,
  then = ""
) {
  return {
    code: `process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ${lifelines.hold(name, then)}`,
    end: (deadline?: Deadline) => {
      const ending = async (limit: Deadline) => {
        await limit.within(
          lifelines.connected(name, limit.remainingMs()),
          `${name} to connect`
        );
        const pid = reportedPid(
          await limit.within(
            readFile(pidFile, "utf8"),
            `the pid file of ${name}`
          ),
          `the pid file of ${name}`
        );
        if (lifelines.open(name)) killUnlessGone(pid);
        await limit.within(
          lifelines.closed(name, limit.remainingMs()),
          `${name} to close`
        );
      };
      return deadline
        ? ending(deadline)
        : withinDeadline(holderEndMs, `the holder ${name} did not end`, ending);
    },
  };
}

type Closable = {
  destroy(): unknown;
  once(event: "close", listener: () => void): unknown;
};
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

export function acquireListener<S extends net.Server>(
  owner: { acquire: Acquire; within: AcquiredWithin },
  create: () => S,
  at: net.ListenOptions,
  what: string,
  { listenMs = listenerListenMs }: { listenMs?: number } = {}
): Promise<S> {
  // 받은 연결은 서버를 만든 순간부터 모은다. 놓기는 얻은 서버(획득의 값)를 받고 그 연결을 먼저 끊는다.
  let connections = new Set<net.Socket>();
  const listening = owner.acquire(
    async () => {
      const server = create();
      connections = takenConnections(server);
      await listenAttempt(server, () => server.listen(at));
      return server;
    },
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

/** 자원의 `error`는 듣지 않는다: 그 처리는 자원을 쓰는 시험이 맡고, 아무도 듣지 않으면 러너가 실패로 알린다. */
export function acquireClosable<T extends Closable>(
  owner: { acquire: Acquire },
  create: () => T,
  what: string
): T {
  // 닫힘은 만든 순간부터 듣는다. 놓기는 획득이 이행한 뒤에만 돌므로 그때는 늘 있다.
  let closed: Promise<void> | undefined;
  return owner.acquire(
    () => {
      const resource = create();
      closed = new Promise<void>((resolve) =>
        resource.once("close", () => resolve())
      );
      return resource;
    },
    async (resource, deadline) => {
      if (!closed)
        throw new TestAcquireFailure({ code: "RELEASED_BEFORE_CLOSE", what });
      resource.destroy();
      await deadline.within(closed, `${what} to close`, {
        code: "CLOSABLE_CLOSE",
      });
    },
    what
  );
}

/**
 * 끝의 확인 시한(`startMs`, 없으면 소유자의 `stopTimeoutMs`)은 취소 뒤 실행이 끝나기까지의 상한 합(`treeRunEndMs`)보다 커야 한다: 작으면 실행이 원인과 함께 끝나기 전에 정리가 확인을 포기한다.
 * 실행의 거절은 "끝을 확인하지 못함"이라 정리가 그 실패로 실패하고 폴더를 남긴다. `endConfirmedBy`를 넘기고 시험이 `rejection`으로 받았을 때만 그 단계가 끝을 정한다.
 */
export function acquireRun<T>(
  owner: {
    acquire: Acquire;
    atClose: (end: () => void) => void;
    own: (
      step: (deadline: Deadline) => Promise<unknown>,
      what?: string
    ) => void;
  },
  run: (signal: AbortSignal) => Promise<T>,
  what: string,
  {
    endConfirmedBy,
    startMs,
  }: {
    endConfirmedBy?: (deadline: Deadline) => Promise<unknown>;
    startMs?: number;
  } = {}
): Acquiring<T> {
  const cancel = new AbortController();
  // 닫는 순간 취소한다. 닫힌 소유자는 여기서 던지므로 실행을 시작하지 않는다.
  owner.atClose(() => cancel.abort());
  // 끝을 확인하는 단계는 실행보다 먼저 같은 소유자에 맡긴다: 정리의 첫 단계가 실행의 끝을 확인한 뒤에 돈다.
  if (endConfirmedBy) owner.own(endConfirmedBy, `the end of ${what}`);
  return owner.acquire(() => run(cancel.signal), "ends by itself", what, {
    startMs,
    failedStart: async (_failure, _deadline, { received }) => {
      if (endConfirmedBy && received) return;
      throw new TestAcquireFailure({
        code: endConfirmedBy ? "RUN_FAILURE_UNTAKEN" : "RUN_NO_END_STEP",
        what,
      });
    },
  });
}

const ownedTreeRunOutputBytes = 1 << 20;

export const ownedTreeRunMs = (limitMs: number) => limitMs + treeRunEndMs;

export const ownedTreeRunOwner = (limitMs: number) => ({
  stopTimeoutMs: ownedTreeRunMs(limitMs),
  removeTimeoutMs: folderRemoveMs,
});

/**
 * 띄운 프로그램이 하위 프로그램을 띄우거나 안에 이름 있는 상한이 있을 때 쓴다. 그런 것이 없는 단일 명령 한 번은 `spawnSync`(`timeout: childCommandMs`, `killSignal: "SIGKILL"`)로 띄운다.
 * 끝난 실행의 종료 코드는 판정하지 않고 돌려준다(0이 아닌 끝을 보는 시험이 있다).
 */
export async function ownedTreeRun(
  owner: Parameters<typeof acquireRun>[0] & Pick<ResourceOwner, "within">,
  launch: Omit<TreeLaunch, "stdio"> & {
    limitMs: number;
    maxOutputBytes?: number;
  },
  what: string
): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  const { maxOutputBytes = ownedTreeRunOutputBytes, ...options } = launch;
  const ms = ownedTreeRunMs(launch.limitMs);
  const run = await ownerStartWithin(
    owner,
    (startMs) =>
      acquireRun(
        owner,
        (signal) =>
          runTree({ ...options, signal, maxOutputBytes, overflow: "stop" }),
        what,
        { startMs }
      ),
    {
      acquisition: what,
      ms,
      failure: `${what} did not end`,
      expired: () => new TreeRunFailure({ code: "NOT_ENDED", what, ms }),
    }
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
