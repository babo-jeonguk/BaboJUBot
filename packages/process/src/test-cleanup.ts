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
import {
  reportedPid,
  within,
  withinDeadline,
  type Deadline,
} from "./test-support.ts";
import { runTree } from "./launch.ts";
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
export type { Acquiring } from "./acquire-types.ts";

export type CleanupStep = () => unknown;

export const folderRemoveMs = 10_000;

/** 셀 수 없는 몫이라 시험이 정한 값이다. 덮는 것: 로컬 `mkdtemp`(보통 바로 끝남). */
export const folderMakeMs = 10_000;

/**
 * 안에 이름 있는 상한이 없는 프로그램 한 번(git 한 번, mkfifo·ps·taskkill 등)의 보고 시한이다. 평소 2초 안에 끝난다.
 * 안에 이름 있는 상한이 있거나 하위 프로그램을 띄우면 트리로 돌리고, 시한은 안쪽 상한의 합에 이 값을 더해 센다.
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
  return within(
    removeFolder(folder, options),
    removeTimeoutMs,
    `removing ${folder} did not finish`
  );
}

/** 순서만 맡고 상한을 두지 않는다: 멈춤과 마지막 단계(`remove`)가 각자 상한을 가진다. */
export function folderCleanup(remove: CleanupStep) {
  const stops: CleanupStep[] = [];
  let cleaning: Promise<void> | undefined;
  return {
    own(stop: CleanupStep) {
      if (cleaning)
        throw new Error("폴더 정리가 시작된 뒤에는 멈출 것을 맡길 수 없다");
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
    throw new Error(`프로세스 ${pid}가 있는지 확인하지 못했다`, {
      cause: error,
    });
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
    throw new Error(`프로세스 ${pid}에 ${signal}을 보내지 못했다`, {
      cause: error,
    });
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
/** `testFolders`의 멈춤 상한(`stopTimeoutMs`, 10초)보다 짧다. 상한 없는 `folderCleanup`의 멈춤에서는 이것이 끝이다. */
const closableCloseMs = 5_000;

/**
 * 시험이 만든 소켓·HTTP 요청을 만든 직후 정리(`own`: `onTestFinished`, 폴더 정리의 `own`)에 맡기고 그대로
 * 돌려준다. 닫힘은 맡는 순간부터 듣고, 정리는 자원을 끊은 뒤(`destroy`) 실제 닫힘(`close`)을 상한(`closeMs`) 안에서 확인한다. 닫히지
 * 않으면 `what`과 상한으로 실패한다. 시험이 답을 상한으로 기다리다 실패해도 요청·소켓은 이 정리가 끝낸다(상한이 기다림만 끝내고
 * 자원을 남기지 않는다). 자원의 `error`는 듣지 않는다: 그 처리는 자원을 쓰는 시험이 맡고, 아무도 듣지 않으면 러너가 실패로 알린다.
 */
export function ownedClosable<T extends Closable>(
  own: (step: () => Promise<void>) => void,
  resource: T,
  what: string,
  closeMs = closableCloseMs
): T {
  ownClosable(own, resource, what, closeMs);
  return resource;
}

/**
 * `ownedClosable`과 같은 소유(만든 직후 `own`에 맡기고 정리가 끊은 뒤 닫힘을 상한 안에서 확인)를 하고, 맡는 순간부터 들은 닫힘(`closed`,
 * 거절하지 않음)을 돌려준다. 만든 뒤에 맡기는 옛 모양이라 새 코드는 등록한 뒤 만드는 `acquireClosable`을 쓴다(CONNECT를 태울 연결도
 * 그것으로 얻는다, `ownedConnect`).
 */
export function ownClosable(
  own: (step: () => Promise<void>) => void,
  resource: Closable,
  what: string,
  closeMs = closableCloseMs
): { closed: Promise<void> } {
  const closed = new Promise<void>((resolve) =>
    resource.once("close", () => resolve())
  );
  own(() => endClosable(resource, closed, what, closeMs));
  return { closed };
}

async function endClosable(
  resource: { destroy(): unknown },
  closed: Promise<void>,
  what: string,
  closeMs = closableCloseMs
): Promise<void> {
  resource.destroy();
  await within(closed, closeMs, `${what} did not close`);
}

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
  return owner.within(listening, listenMs, `${what} did not start listening`);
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
        throw new Error(`${what} was released before its close was heard`);
      resource.destroy();
      await deadline.within(closed, `${what} to close`);
    },
    what
  );
}

/**
 * 소유자의 확인 시한은 취소 뒤 실행이 끝나기까지의 상한 합(`treeRunEndMs`)보다 커야 한다: 작으면 실행이 원인과 함께 끝나기 전에 정리가 확인을 포기한다.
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
  }: { endConfirmedBy?: (deadline: Deadline) => Promise<unknown> } = {}
): Acquiring<T> {
  const cancel = new AbortController();
  // 닫는 순간 취소한다. 닫힌 소유자는 여기서 던지므로 실행을 시작하지 않는다.
  owner.atClose(() => cancel.abort());
  // 끝을 확인하는 단계는 실행보다 먼저 같은 소유자에 맡긴다: 정리의 첫 단계가 실행의 끝을 확인한 뒤에 돈다.
  if (endConfirmedBy) owner.own(endConfirmedBy, `the end of ${what}`);
  return owner.acquire(() => run(cancel.signal), "ends by itself", what, {
    failedStart: async (_failure, _deadline, { received }) => {
      if (endConfirmedBy && received) return;
      throw new Error(
        endConfirmedBy
          ? `${what} failed and the test did not take its failure`
          : `${what} has no step that confirms its end`
      );
    },
  });
}

const stoppedBy = {
  limit: "at its limit",
  output: "at its output limit",
  aborted: "by its owner's cancel",
} as const;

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
  const run = await owner.within(
    acquireRun(
      owner,
      (signal) =>
        runTree({ ...options, signal, maxOutputBytes, overflow: "stop" }),
      what
    ),
    ownedTreeRunMs(launch.limitMs),
    `${what} did not end`
  );
  if (!run.started)
    throw new Error(`${what} did not start: ${run.reason}`, {
      cause: run.error,
    });
  const stderr = run.stderr.toString("utf8");
  if (run.stopped)
    throw new Error(`${what} was stopped ${stoppedBy[run.stopped]}: ${stderr}`);
  return {
    code: run.code,
    signal: run.signal,
    stdout: run.stdout.toString("utf8"),
    stderr,
  };
}

/**
 * 닫기는 듣기 시도가 끝난 것을 본 뒤에 하므로, 듣기가 상한을 넘겨 늦게 시작해도 맡긴 닫기가 그 서버를 닫는다.
 * 닫기 사슬은 한 번만 만든다. 상한이 먼저 끝난 뒤 사슬이 실패하면 원인과 함께 `lateFailure`로 한 번 드러낸다(과잉 보고, 버리지 않음).
 * 기본 닫기 상한은 `stopTimeoutMs`(10초)보다 짧아, 거기 맡겨도 닫기가 그 이유를 먼저 알린다.
 */
export async function ownedListener<S extends net.Server>(
  server: S,
  at: net.ListenOptions,
  own: (close: () => Promise<void>) => void,
  what: string,
  {
    listenMs = listenerListenMs,
    closeMs = closableCloseMs,
    lateFailure = (failure) =>
      queueMicrotask(() => {
        throw failure;
      }),
  }: {
    listenMs?: number;
    closeMs?: number;
    /** 닫기 상한이 먼저 끝난 뒤 닫기가 낸 실패를 받는 곳(기본: 러너의 잡히지 않은 오류). */
    lateFailure?: (failure: Error) => void;
  } = {}
): Promise<{ server: S; close: () => Promise<void> }> {
  const connections = takenConnections(server);
  // 듣기는 닫기를 맡긴 뒤에 시작하고, 시도는 같은 동기 구간에서 만든다(닫기는 그 뒤에야 불려 `attempt`를 읽는다).
  let attemptEnded = false;
  let listenTimedOut = false;
  // 닫기 사슬(한 번만 만듦), 그 끝남(사슬의 finally에서 동기로), 상한 뒤 늦은 실패를 드러내는 처리를 붙였는가(사슬마다 한 번).
  let closing: Promise<void> | undefined;
  let closingEnded = false;
  let lateWatched = false;
  const close = () => {
    closing ??= (async () => {
      const failure = await attempt.then(
        () => undefined,
        (error: unknown) => error
      );
      // 듣기 기다림이 상한으로 먼저 끝나 아무도 받지 못한 늦은 듣기 오류. 기다림이 받은 오류는 시험이 이미 받았다.
      if (failure !== undefined && listenTimedOut) throw failure;
      await closeListening(server, connections);
    })().finally(() => {
      closingEnded = true;
    });
    const ending = closing;
    return within(ending, closeMs, `${what} did not close`).catch(
      (error: unknown) => {
        // 상한이 먼저 끝났으면 사슬은 아직 돈다. 그 뒤의 실패를 버리지 않고 원인과 함께 드러낸다.
        if (!closingEnded && !lateWatched) {
          lateWatched = true;
          ending.catch((late: unknown) =>
            lateFailure(
              new Error(`${what} failed after its close timed out`, {
                cause: late,
              })
            )
          );
        }
        throw error;
      }
    );
  };
  own(close);
  const attempt = awaitedLater(
    listenAttempt(server, () => server.listen(at)).finally(() => {
      attemptEnded = true;
    })
  );
  try {
    await within(attempt, listenMs, `${what} did not start listening`);
  } catch (error) {
    if (!attemptEnded) listenTimedOut = true;
    throw error;
  }
  return { server, close };
}
