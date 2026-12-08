// 시험의 정리. 정리 실패가 시험의 원래 실패를 가리지 않고, 한 정리가 실패해도 나머지 정리를 한다(CODING_STANDARDS.md#정리).
// Vitest 시험은 자원을 잡은 직후 `onTestFinished`에 정리를 등록한다. 러너가 등록 역순으로 모두 하고 실패를 따로 알린다.
// 이 파일은 러너의 정리가 맞지 않는 곳에 쓴다: 시험 중간에 끝내야 하는 정리, node:test(본문이 실패하면 `t.after`의 실패를
// 버린다), Playwright 본문과 fixture, 여러 단계를 정리하는 시험 지원 함수.
// 실패는 `AggregateError`로 묶는다. Vitest·Playwright는 목록을 펼쳐 하나씩 보이고, 목록을 펼치지 않는 출력(node:test의 TAP)을
// 위해 메시지에도 모든 실패를 이어 적는다.

import { readFile } from "node:fs/promises";
// node:net·node:http는 형으로만 불러온다(runtime `connect-failure-support.ts` 머리의 대역 경로 제약).
import type net from "node:net";
// 신호는 `node:process`의 `kill`로 보낸다. 시험은 이 모듈 경계에서 대역하고(`vi.mock("node:process")`), 전역 `process.kill`을
// 바꾸지 않는다(#286).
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

// 시험 자원 소유자의 러너 중립 입구(node:test·Playwright·개발 도구). vitest 시험은 `/testing`의 `testFolders`로 같은 소유자를 연다.
export {
  defaultStopTimeoutMs,
  neverAborted,
  ownedStep,
  withOwner,
  type ResourceOwner,
  type ResourceOwnerOptions,
} from "./resource-owner-support.ts";
/** 소유자가 얻은 획득의 형. 획득을 돌려주는 시험 도움(프로바이더 연결 맡기기 등)이 그 형을 그대로 적는다. */
export type { Acquiring } from "./acquire-types.ts";

/** 정리 단계. 동기로 던지든 거절하든 실패로 모은다. 모두 시도하기는 `attemptAll`(`@babojubot/contracts`)이 한다. */
export type CleanupStep = () => unknown;

/**
 * `removeFolderWithin`이 폴더 지우기를 기다리는 기본 상한. 지우기는 Windows의 일시적인 잠김만 몇 번 다시 시도한다(`removeFolder`). 기본
 * 상한으로 지우는 정리를 기다리는 시험이 그 시한을 이름으로 셈한다.
 */
export const folderRemoveMs = 10_000;

/**
 * 시험이 소유자로 폴더 하나(로컬 임시 폴더)를 만드는 일(`make`)을 기다리는 상한. 셀 수 없는 몫이라 시험이 정한 값이다. 덮는 것: 로컬
 * `mkdtemp`(보통 바로 끝남). 시험은 `owner.within(owner.make(…), folderMakeMs, …)`로 기다려, 넘기면 무엇을 기다렸는지 알린다. 소유자의
 * `make`도 이것을 그 획득의 끝 확인 시한(`startMs`)으로 쓴다(본문의 기다림과 같은 이름).
 */
export const folderMakeMs = 10_000;

/**
 * 시험 경로에서 도는 프로그램 한 번의 상한. 시험이 직접 띄운 것이든, 시험이 띄운 도구가 띄운 것이든 같다. 그 프로그램 안에는 이름 있는
 * 상한이 없다. 예: git 한 번, 인수 거절이나 읽기만 하고 끝나는 스크립트, mkfifo·ps·taskkill. 제품 상한이 없어 시험이 정한 보고 시한이다.
 * 동기로 띄우면 SIGKILL로 끝낸다. 평소에는 2초 안에 끝난다.
 *
 * 안에 이름 있는 상한(도구의 git 상한 등)이 있거나 하위 프로그램을 띄우는 프로그램에는 이 값 하나를 시한으로 쓰지 않는다. 그런 실행은
 * 트리로 돌리고(`acquireRun` + `runTree`), 시한은 그 경로에서 차례로 거치는 안쪽 상한의 합에 이 값(그 프로그램 자기 몫)을 더해 센다.
 * 안쪽에 이름 있는 상한이 없는 하위 프로그램은 하나마다 이 값을 더한다(#270 PR 5d+5e 외부 리뷰 3회차 STD-5).
 */
export const childCommandMs = 30_000;

/**
 * 시험 정리가 폴더 하나를 상한 안에서 지운다(`removeFolder`, 다시 시도 포함). 넘기면 어느 폴더를 지우다 멈췄는지 알리고 실패한다.
 * 기본 상한 10초는 기본 다시 시도(3회, 대기 합 0.6초)를 담는다. 다시 시도를 늘리면 그 대기의 합보다 긴 `removeTimeoutMs`를 함께 준다.
 * 나머지 선택(`retries`·`retryDelayMs`·`rm`·`wait`)은 `removeFolder`에 그대로 넘긴다.
 * 한계: 상한은 기다림만 끝낸다. 진행 중인 지우기(`fs.rm`)는 멈출 수단이 없어 그 뒤에도 돌 수 있다. 그래도 정리는 이름 없이 hook
 * 시한까지 매달리지 않고 무엇을 기다렸는지 알린다.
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

/**
 * 폴더와 그 안에서 도는 프로그램의 정리. 폴더를 만든 직후 `cleanUp`을 러너에 등록하고, 프로그램을 띄우면 그
 * 멈춤을 `own`으로 맡긴다. `cleanUp`은 맡긴 멈춤을 역순으로 모두 시도하고, 모두 끝났을 때만 폴더를 지운다. 끝나지 않은 것이
 * 있으면 폴더를 남기고 그 실패를 알린다(살아 있는 프로그램의 폴더는 지우지 못하거나, 지워도 그 프로그램이 남는다).
 * 멈춤과 지우기는 한 번만 한다. 다시 부르거나 동시에 불러도 그 한 실행의 결과를 받으므로, 멈추지 못한 폴더는 다시 불러도 남는다.
 * 실패한 멈춤을 다시 시도하지 않는다. 정리는 러너가 한 번 부르고, 같은 프로그램을 다시 멈추는 일은 그 멈춤 함수가 맡는다.
 * 이 정리는 순서만 맡고 상한을 두지 않는다. 멈춤과 마지막 단계(`remove`)가 각자 상한을 가진다: 폴더를 지우면 `removeFolderWithin`을
 * 넘기고, DB·서버를 닫는 단계는 그 닫기의 상한을 쓴다.
 */
export function folderCleanup(remove: CleanupStep) {
  const stops: CleanupStep[] = [];
  let cleaning: Promise<void> | undefined;
  return {
    /** 폴더를 지우기 전에 끝나야 하는 것. `stop`은 그것을 멈추고 끝날 때까지 기다린다. 정리가 시작된 뒤에는 맡지 않고 던진다. */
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
 * 프로세스가 아직 있는가(신호 0). "프로세스 없음"(ESRCH)만 없는 것으로 보고, 그 밖의 실패는 pid와 원인을 담아 던진다.
 * 권한 거부(EPERM)는 그 번호의 프로세스가 있다는 뜻이지만 시험이 띄운 프로세스인지 알 수 없다(다른 사용자가 번호를 다시 씀).
 * 끝났다고 보면 아직 쓰는 폴더를 지우고, 있다고 보면 대기 상한까지 원인 없이 기다리므로 원인과 함께 바로 실패한다.
 * Windows도 같은 코드를 낸다: 없는 번호와 이미 끝난 프로세스는 ESRCH, 열 권한이 없으면 EPERM이다(libuv `uv_kill`).
 * 거두어지기 전의 좀비는 있는 것으로 답한다(POSIX `kill`). 좀비를 끝난 것으로 볼 곳은 상태를 따로 읽는다(`exited`).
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

/**
 * 시험 정리: 신호(기본 SIGKILL)를 보내고 보냈으면 true. 이미 끝난 대상(ESRCH)은 넘어가 false, 그 밖의 실패는 pid·신호·원인을
 * 담아 던진다. 프로세스 그룹은 음수 번호로 준다. Windows는 SIGKILL·SIGTERM·SIGINT를 강제 종료로 보내고, 이미 끝난 대상은
 * ESRCH로 답한다(libuv `uv_kill`).
 */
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

/**
 * 시험이 나중에 기다리는 Promise를 표시하고 그대로 돌려준다. 기다리기 전에 거절돼도 러너가 그 거절을 처리되지 않은 거절로
 * 알리지 않는다. 거절은 나중에 기다리는 곳이 받는다(그 전에 시험이 실패해 정리로 끝나면 시험의 실패가 보고된다).
 * 시작하자마자 거절될 수 있는 대기(자식 프로그램의 `exit`·`error`, 붙잡은 요청의 응답)를 먼저 만들고 다른 단계를 거쳐 기다릴 때
 * 쓴다. 결과를 끝내 보지 않는 Promise에는 쓰지 않는다. 그런 작업은 기다려 결과를 단언한다(CODING_STANDARDS.md#단언).
 * 받은 Promise의 형을 그대로 돌려준다(소유자의 획득 `Acquiring`은 표시한 뒤에도 소유자의 `within`에 넘길 수 있다).
 */
export function awaitedLater<P extends Promise<unknown>>(promise: P): P {
  promise.catch(() => {});
  return promise;
}

/**
 * 연결 `name`을 쥐고 도는 시험 프로그램의 시작 코드(`code`, 프로그램 안에 넣는 문장)와 정리(`end`). 프로그램은 자기 번호를 `pidFile`에
 * 쓴 뒤 연결하므로, 연결이 보이면 번호가 있다(#286). `then`은 서버가 이름을 받았다고 답한 뒤 프로그램이 실행할 문장이다(`hold`). 시험이 끄지 못한 프로그램은 `end`가 그 번호로 끈다: 연결이 오기를 기다리고(오지
 * 않으면 그 이유로 실패), 번호를 먼저 읽어 확인한 뒤, 연결이 열려 있음을 본 직후(사이에 기다림 없이) 그 번호로 끄고, 끝은 연결의
 * 닫힘으로 본다. 열려 있음은 본 순간에만 그 번호가 아직 그 프로그램이라는 근거라, 그 뒤에 기다림이 끼면 그 사이 프로그램이 끝날 수
 * 있다(#288 외부 리뷰 4회차 STD-6/SPEC-3). 기다림(연결, 번호 파일, 닫힘)은 저마다 상한을 두지 않고 기한 하나(`deadline`)를 나눠 쓴다:
 * `testFolders`의 `own`에 맡기면 소유자가 그 단계에 주는 기한을 받아 그 합이 정리의 상한을 넘지 못하고, 시한이 지나면 그때 기다리던
 * 단계(연결이 오지 않음, 닫히지 않음)가 실패에 남는다(#286 PR 3b-3b-2 외부 리뷰 4회차 STD-1-R4). 기한을 주지 않는 정리(`folderCleanup`의
 * 멈춤, `onTestFinished`)에서는 자기 기한(`holderEndMs`)을 쓴다.
 */
/** 기한을 받지 못한 `lifelineHolder` 정리의 기한. 기한을 주지 않는 정리(`folderCleanup`)의 멈춤에는 상한이 없어 이것이 그 끝이다. */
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

/** 끊기(`destroy`)와 닫힘(`close` 이벤트)이 있는 시험 자원: 소켓, HTTP 요청. */
type Closable = {
  destroy(): unknown;
  once(event: "close", listener: () => void): unknown;
};
/** `ownedClosable`의 정리가 끊은 자원의 닫힘을 기다리는 기본 상한. `testFolders`가 멈춤마다 두는 상한(`stopTimeoutMs`, 10초)보다 짧다. `folderCleanup`의 멈춤에는 따로 상한이 없어 이 상한이 그 기다림의 끝이다. */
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

/**
 * 자원을 끊고(`destroy`) 그 닫힘(`closed`, 자원을 얻은 순간부터 들은 것)을 상한 안에서 확인한다. 닫히지 않으면 `what`과 상한으로
 * 실패한다. `ownedClosable`·`ownClosable`의 정리다.
 */
async function endClosable(
  resource: { destroy(): unknown },
  closed: Promise<void>,
  what: string,
  closeMs = closableCloseMs
): Promise<void> {
  resource.destroy();
  await within(closed, closeMs, `${what} did not close`);
}

/** `ownedListener`·`acquireListener`가 듣기를 기다리는 기본 상한. 그것을 기다리는 시험의 러너 시한이 더한다. */
export const listenerListenMs = 10_000;

/** 서버가 받은 연결. 받는 순간 넣고 닫히면 뺀다. 서버 닫기는 연결이 모두 끝나야 끝나므로 닫기 전에 이것을 끊는다(`closeListening`). */
function takenConnections(server: net.Server): Set<net.Socket> {
  const connections = new Set<net.Socket>();
  server.on("connection", (socket: net.Socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });
  return connections;
}

/**
 * 듣기 시도가 끝난 서버를 닫는다: 받은 연결을 먼저 끊고(`connections`) 닫힘을 확인한다. 듣지 못했거나 이미 닫은 서버는 닫을 것이 없다
 * (`ERR_SERVER_NOT_RUNNING`). 그 밖의 닫기 오류는 거절이다. 듣기 시도가 끝나기 전에 부르지 않는다(`listenAttempt`의 까닭).
 * `ownedListener`와 `acquireListener`의 닫기다.
 */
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

/**
 * 시험이 띄우는 listener(net·http 서버)를 그 시험 자원의 소유자(`testFolders`)가 얻는다. 소유자가 맡는 것은 서버 객체가 아니라 듣기
 * 시도부터 닫힘까지의 수명이다: 등록한 뒤 `create`로 서버를 만들고 받은 연결을 듣기 시작한 다음 `at`에서 듣고, 획득은 듣기 시도가
 * 끝나야(`listenAttempt`: 듣기 시작이면 이행, 듣기 오류면 그 오류로 거절) 끝난다. 놓기는 들은 서버만 받는다: 받은 연결을 끊고 닫힘을
 * 확인한다(`ownedListener`와 같은 닫기, 상한은 소유자가 놓기마다 주는 기한). 듣지 못한 서버는 놓을 것이 없다. 부른 쪽은 듣기를 상한
 * (`listenMs`) 안에서 소유자의 `within`으로 기다린다: 넘기면 그 이유로 실패하고, 그 뒤에 들은 서버는 소유자의 정리가 획득의 끝을
 * 상한(`stopTimeoutMs`) 안에서 확인했을 때 닫는다. 그 뒤에 듣기가 실패하면 부른 쪽이 받지 못한 그 오류로 정리가 실패하고, 정리의 확인
 * 시한 뒤에 실패하면 원인과 함께 소유자의 늦은 실패 자리로 드러낸다(`ownedListener`의 늦은 듣기 오류와 같은 계약). 확인 시한보다 늦게
 * 들은 서버는 소유자 계약대로 어느 정리도 가져가지 않고 남긴다(그 실패는 정리가 이미 알렸다).
 */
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

/**
 * 시험이 만드는 소켓·HTTP 요청을 그 시험 자원의 소유자(`testFolders`)가 얻는다: 등록한 뒤 `create`로 만들고 만든 순간부터 닫힘을 듣는다.
 * 놓기는 끊고(`destroy`) 그 닫힘을 소유자가 준 기한 안에서 확인한다. 시험 중간에 끊으려면 소유자의 `end(자원)`을 부르고, 정리는 같은
 * 끝의 결과를 받는다. 자원의 `error`는 듣지 않는다: 그 처리는 자원을 쓰는 시험이 맡고, 아무도 듣지 않으면 러너가 실패로 알린다.
 * 이미 만든 자원을 받아 뒤에 등록하던 옛 도움(`ownedClosable`)을 대신한다.
 */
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
 * 시험이 시작하는 실행 하나(트리를 끝까지 돌리는 `runTree` 등, 취소 신호를 받고 스스로 끝나는 일)를 그 시험 자원의 소유자가 얻는다.
 * 등록한 뒤 시작하고(닫힌 소유자는 시작하지 않고 던진다), 소유자가 닫히는 순간(`atClose`) 취소한다. 실행은 진행 중인 획득이라 정리가
 * 그 끝을 확인 시한(`stopTimeoutMs`) 안에서 확인한 뒤에야 폴더를 지운다: 본문이 결과를 받기 전에 실패해도 실행이 쓰던 폴더를 끝나기 전에
 * 지우지 않는다. 소유자의 확인 시한은 취소 뒤 실행이 끝나기까지의 상한 합(트리 실행이면 `tree-limits-support.ts`의 `treeRunEndMs`)보다
 * 커야 한다: 작으면 실행이 원인과 함께 끝나기 전에 정리가 확인을 포기한다.
 *
 * 실행의 거절은 "얻지 못함"이 아니라 "끝을 확인하지 못함"이다(트리 실행은 트리의 끝을 확인한 뒤에만 돌려주고, 확인하지 못하면 던진다).
 * 그래서 실행이 거절했으면, 시험이 그 거절을 받았든 아니든, 정리가 실행의 실패를 원인으로 실패하고 폴더를 남긴다. 오류 종류로 가르지
 * 않는다. 시험이 받은 예상 밖 거절은 시험의 실패와 정리의 실패로 두 번 보인다(버리지 않는 쪽). 일부러 끝을 확인하지 못하게 한 실행(가짜
 * 실행기)의 시험은 그 실행의 끝을 실제로 확인하는 단계(`endConfirmedBy`: 실행이 띄운 프로그램을 쥔 holder의 정리 등)를 넘긴다. 소유자가
 * 그 단계를 실행보다 먼저 맡고, 정리가 실행의 끝을 확인한 뒤에 그 단계를 돌린다. 그때는 실행의 거절 대신 그 단계의
 * 결과가 끝을 정한다: 실패하면 정리가 알리고 폴더를 남긴다. 그 단계가 끝을 정하는 것은 시험이 실행의 거절을 기대한 거절로 받았을
 * 때(소유자의 `rejection`, 상한 안)뿐이다. 시험이 받지 않은 거절(정리의 취소로 끝난 실행의 거절, 본문이 다른 일로 실패하는 사이 소유자가
 * 열린 채 거절한 실행)은 그 단계를 넘겼어도 정리가 원인과 함께 알린다(#270 PR 5c-1 외부 리뷰 3회차: 거절의 때로 "받음"을 짐작하지
 * 않는다). 정리가 실행의 끝을 기다리다 시한으로 멈춘 뒤에 실행이 거절하면, 그 원인은 소유자의 늦은 실패 자리로 한 번
 * 드러난다(#270 PR 5a 외부 리뷰 3회차 STD-1-R3). 이 판정은 소유자의 시작 판정(`failedStart`)으로 맡긴다: 판정이 있는 획득은 소유자가
 * 거절을 따로 알리지 않고 판정이 끝을 정하므로, 같은 거절을 두 번 알리지 않고, 시험이 그 거절을 받았다고 표시해도 판정을 건너뛰지 않는다
 * (#270 PR 5c-1 외부 리뷰 3회차 STD-1-R3).
 *
 * 돌려준 Promise는 소유자의 획득이다: 결과는 곧바로 기다리거나 `within`으로 받고, 기대한 거절은 `rejection`으로 받는다.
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
  // 끝을 확인하는 단계는 실행보다 먼저 맡긴다(같은 소유자, 실행 전): 다른 소유자의 단계나 실행 뒤에 맡긴 단계는 넘길 수 없다. 그 단계는
  // 정리의 첫 단계가 실행의 끝을 확인한 뒤에 돈다(진행 중인 획득의 끝을 확인한 뒤에 놓기를 돌린다).
  if (endConfirmedBy) owner.own(endConfirmedBy, `the end of ${what}`);
  return owner.acquire(() => run(cancel.signal), "ends by itself", what, {
    // 실행의 거절은 끝을 확인하지 못한 것이다. 끝을 확인하는 단계를 넘겼고 시험이 그 거절을 기대한 거절로 받았으면(`rejection`) 끝은 그
    // 단계가 정한다. 시험이 받지 않은 거절은 그 단계가 끝을 확인해도 원인과 함께 알린다.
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

/** 끈 까닭마다의 실패 문구(`runTree`의 `stopped`). */
const stoppedBy = {
  limit: "at its limit",
  output: "at its output limit",
  aborted: "by its owner's cancel",
} as const;

/** `ownedTreeRun`이 모으는 출력의 기본 상한(표준 출력·오류 각각). 넘치면 트리를 끄고 실패한다. */
const ownedTreeRunOutputBytes = 1 << 20;

/**
 * `ownedTreeRun` 하나가 돌려주거나 던지기까지의 상한: 실행의 상한(`limitMs`)과 그 뒤 트리 끄기·출력 닫힘(`treeRunEndMs`). 러너 시한과 CI
 * 단계는 이 이름으로 센다. 소유자의 끝 확인 시한(`stopTimeoutMs`)도 이 값 이상이어야 한다(소유자는 그보다 긴 본문 기다림을 받지 않는다).
 */
export const ownedTreeRunMs = (limitMs: number) => limitMs + treeRunEndMs;

/**
 * `ownedTreeRun`을 쓰는 시험의 소유자 시한. `limitMs`는 그 소유자가 돌리는 실행 가운데 가장 긴 상한이다. 진행 중인 실행의 끝 확인은
 * 본문이 그 실행을 기다리는 상한(`ownedTreeRunMs`)과 같은 이름 값이다: 소유자는 끝 확인 시한보다 긴 본문 기다림을 받지 않고, 이 값은
 * 취소 뒤 트리가 끝나는 상한(`treeRunEndMs`)도 덮는다. 폴더는 지우기의 이름 상한(`folderRemoveMs`)으로 지운다.
 */
export const ownedTreeRunOwner = (limitMs: number) => ({
  stopTimeoutMs: ownedTreeRunMs(limitMs),
  removeTimeoutMs: folderRemoveMs,
});

/**
 * 프로그램 하나를 트리로 끝까지 돌리고(`runTree`) 그 결과를 돌려준다. 실행은 시험 자원 소유자가 얻는다(`acquireRun`): 소유자가 닫히면
 * 취소하고, 정리가 그 끝을 확인한 뒤에 폴더를 지운다. 본문은 `ownedTreeRunMs(limitMs)`까지 기다린다. 소유자 시한은
 * `ownedTreeRunOwner`로 정한다. 인수 차례는 `acquireRun`과 같다(소유자, 실행, 이름).
 *
 * 쓰임의 경계(#270 항목 20): 띄운 프로그램이 하위 프로그램을 띄우거나 안에 이름 있는 상한(도구의 git 상한 등)이 있을 때 쓴다. 그때
 * `limitMs`는 그 경로에서 차례로 거치는 안쪽 상한의 합에 프로그램 자기 몫(`childCommandMs`)을 더한 이름 식이다. 그런 것이 없는
 * 단일 명령 한 번은 `spawnSync`(`timeout: childCommandMs`, `killSignal: "SIGKILL"`)로 띄운다.
 *
 * 시작하지 못한 실행은 `<what> did not start: <이유>`(원인은 시작 오류), 상한이나 출력 상한(`maxOutputBytes`, 기본
 * `ownedTreeRunOutputBytes`), 소유자의 취소로 끈 실행은 `<what> was stopped <까닭>: <표준 오류>`로 실패한다. 끝난 실행의 종료 코드는
 * 판정하지 않고 돌려준다(0이 아닌 끝을 보는 시험이 있다).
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
 * 시험이 띄우는 listener(net·http 서버)의 소유. 만든 서버를 받아 곧바로 그 닫기를 `own`(onTestFinished,
 * folderCleanup의 own 가운데 그 listener를 소유하는 정리)에 맡기고, 그다음 `at`에서 듣기를 상한(`listenMs`) 안에서 기다린다.
 * 닫기는 듣기 시도가 끝나기(듣기 시작 또는 듣기 오류)를 본 뒤, 받은 연결을 먼저 끊고(서버 닫기는 연결이 모두 끝나야 끝난다) 닫힘을
 * 확인한다. 그래서 듣기가 상한을 넘겨 늦게 시작해도 맡긴 닫기가 그 서버를 닫는다. 듣지 못했거나 이미 닫은 서버는 닫을 것이 없다
 * (`ERR_SERVER_NOT_RUNNING`, 듣기 시도가 끝난 뒤에만 그렇게 본다). 그 밖의 닫기 오류와 상한은 실패다. 듣지 못하면 그 오류로 거절된다.
 * 듣기 기다림이 상한으로 먼저 끝난 뒤 듣기가 실패하면 그 오류는 시험이 받지 못했으므로 닫기가 그 오류로 실패한다.
 * 돌려주는 `close`는 맡긴 것과 같은 닫기다. 시험 중간에 닫아야 하면(포트를 비우기 등) 그것을 부르고, 정리는 그 닫기의 결과를 받는다.
 * 닫기 사슬은 한 번만 만든다(다시 불러도 다시 닫지 않는다). 부를 때마다 그 사슬을 `closeMs` 안에서 기다리므로 결과는 그때 사슬의
 * 상태다. 상한이 먼저 끝난 뒤 사슬이 실패하면 그 실패를 원인(`cause`)과 함께 `lateFailure`로 한 번 드러낸다(기본: 러너의 잡히지 않은
 * 오류). 그 뒤 상한 안에서 기다린 다른 호출도 같은 실패로 거절할 수 있다(과잉 보고, 버리지 않음).
 * 닫기 전체(듣기 시도의 끝 기다림 포함)의 상한은 기본값이 `testFolders`가 멈춤마다 두는 상한(`stopTimeoutMs`, 10초)보다 짧아, 거기
 * 맡겨도 닫기가 그 이유를 먼저 알린다. `folderCleanup`의 멈춤에는 따로 상한이 없어 이 상한이 그 기다림의 끝이다.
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
  // 듣기 시도의 끝(`listenAttempt`: 듣기 시작이면 이행, 듣기 오류면 그 오류로 거절). 듣기는 닫기를 맡긴 뒤에 시작하고(`own`은 닫기를
  // 맡기기만 하고 부르지 않는다), 시도는 그 같은 동기 구간에서 만든다(닫기는 그 뒤에야 불려 `attempt`를 읽는다). 듣기 기다림이 시도가 끝나기 전에 상한으로 끝났는지는 `listenTimedOut`.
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
