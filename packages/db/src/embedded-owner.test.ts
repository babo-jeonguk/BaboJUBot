import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { attemptAll, isDisconnect } from "@babojubot/contracts";
import { callArming } from "@babojubot/process/call-arming";
import { awaitedLater, folderMakeMs } from "@babojubot/process/test-cleanup";
import { within, type Deadline } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ephemeralCluster, type EmbeddedOptions } from "./embedded.ts";
import {
  acquireEmbeddedCluster,
  embeddedTestTimeoutMs,
  ephemeralClusterWaitMs,
} from "./testing.ts";

// 내장 DB 폴더 주인의 연결(#268, #275 외부 리뷰 1·2회차). 주인 연결은 이 사용자 전용 폴더에만 두고, 다른 프로세스는 기록의 자리로
// 연결만 해 볼 뿐 지우지 않는다. 연 연결은 실패한 길에서도 닫는다. 소켓 경로 한도는 바이트로 잰다. Windows는 named pipe라
// 파일·경로 한도가 없어 이 파일의 시험은 POSIX에서만 돈다.
/**
 * 시험끼리 같은 자리(제품의 고정 후보 `/tmp`)의 듣기 실패는 경로로 그 시험의 것을 가를 수 없다. 시험은 제품 호출을
 * `listenCalls.run({ fails }, () => 제품 호출, owner)`로 감싸고(끝은 그 시험의 정리가 첫 동기 단계에서 정함), 대역은 불린 순간 그
 * 호출의 무장을 잡는다. 다른 시험의 호출이나 문맥 밖 호출은 무장이 없어 실패하지 않는다(#286).
 */
const listenCalls = callArming<{
  fails: (handle: string) => Error | undefined;
}>();
const inject = vi.hoisted(() => ({
  /** 이 폴더(`in`, 그 시험의 `<dataDir>.owner`) 안의 주인 기록을 붙이는 hard link가 이 오류로 실패한다(#286). */
  recordFails: undefined as { in: string; error: Error } | undefined,
  /** 정확히 이 경로(`at`, 그 시험의 임시 cluster 폴더)를 지우면 이 오류로 실패하고 그 경로를 `failedAt`에 남긴다(#286). */
  removeFails: undefined as
    { at: string; error: Error; failedAt: string[] } | undefined,
  /**
   * 주인 연결을 그 자리(경로)에서 듣지 못하게 한다. 오류를 돌려주면 듣기가 그 오류로 실패한다. 그 시험의 폴더 안 자리만 고른다.
   * 시험끼리 같은 자리(제품의 고정 후보 `/tmp`)는 `listenCalls`로 그 시험의 호출에만 건다.
   */
  listenFails: undefined as ((handle: string) => Error | undefined) | undefined,
  /** 제품이 경로에서 듣기를 시도한 자리와 그 결과. 주입한 실패도 여기 남는다. */
  listens: [] as { handle: string; failure?: Error }[],
  /** 제품이 경로에서 실제로 듣기 시작한 자리(듣기가 성공해 알린 뒤에 남긴다). 그 자리가 닫혔는지는 이 목록으로 본다. */
  listened: [] as string[],
  /**
   * 이 폴더(`in`)의 경로에서 들은 서버의 닫기가 실제로 닫힌 뒤 이 오류로 끝나고, 그 서버가 들은 경로를 `failedAt`에 남긴다(#286).
   * 그 시험이 만든 폴더로 고른다.
   */
  closeFails: undefined as
    { in: string; error: Error; failedAt: string[] } | undefined,
}));
vi.mock("node:net", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:net")>();
  // 대역이 만든 서버만 다르게 답한다(서버 객체의 메서드를 대입으로 바꾸지 않는다). 경로(소켓·pipe)에서 듣는 서버만 본다. 번호로 듣는
  // 서버(빈 port 고르기)는 진짜와 같다.
  class OwnerServer extends real.Server {
    /** 이 서버가 들은 경로. 닫기 결함은 경로에서 들은 서버에만 건다. */
    listenedAt: string | undefined;
    override listen(...listenArgs: unknown[]) {
      const [handle, callback] = listenArgs;
      if (typeof handle !== "string")
        return (super.listen as (...args: unknown[]) => this)(...listenArgs);
      if (listenArgs.length !== 2 || typeof callback !== "function")
        throw new Error(
          `the owner connection was listened in an unexpected way: ${JSON.stringify(listenArgs)}`
        );
      // 기록 칸은 불린 순간 잡는다. 듣기 콜백은 나중에 돌므로 그 안에서 칸을 다시 찾지 않는다(그 사이 beforeEach가 새 칸을 연다).
      const { listened } = inject;
      const failure =
        inject.listenFails?.(handle) ?? listenCalls.current()?.fails(handle);
      inject.listens.push({ handle, ...(failure && { failure }) });
      if (failure) {
        process.nextTick(() => this.emit("error", failure));
        return this;
      }
      this.listenedAt = handle;
      return super.listen(handle, () => {
        listened.push(handle);
        (callback as () => void)();
      });
    }
    /** 경로에서 들은 서버의 닫기는 실제로 닫은 뒤, 부른 순간 그 경로의 폴더에 주입한 실패가 있으면 그 오류로 답한다. */
    override close(done?: (error?: Error) => void) {
      const fault = inject.closeFails;
      const at = this.listenedAt;
      if (at === undefined || fault?.in !== path.dirname(at))
        return super.close(done);
      fault.failedAt.push(at);
      return super.close((error) => done?.(error ?? fault.error));
    }
  }
  const createServer = ((...args: ConstructorParameters<typeof real.Server>) =>
    new OwnerServer(...args)) as typeof real.createServer;
  const replaced = { Server: OwnerServer, createServer };
  return { ...real, ...replaced, default: { ...real, ...replaced } };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const rm: typeof real.rm = async (target, options) => {
    const fault = inject.removeFails;
    if (fault?.at === String(target)) {
      fault.failedAt.push(String(target));
      throw fault.error;
    }
    return real.rm(target, options);
  };
  return { ...real, rm, default: { ...real, rm } };
});
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const linkSync = ((existing, target) => {
    const fault = inject.recordFails;
    if (fault?.in === path.dirname(String(target))) throw fault.error;
    return real.linkSync(existing, target);
  }) as typeof real.linkSync;
  return { ...real, linkSync, default: { ...real, linkSync } };
});

const posix = process.platform !== "win32";

beforeEach(() => {
  inject.listens = [];
  inject.listened = [];
});

/**
 * 시험이 얻는 것(임시 폴더, 그 안의 cluster·폴더, 소켓, 프로그램, 호출 무장)의 소유자. 정리 사슬 하나가 무장을 끝내고, 진행 중인
 * 획득의 끝을 확인한 뒤, 늦게 얻은 것부터 놓고(cluster 멈춤, 주입 끄기, 환경 되돌리기), 모두 확인했을 때만 폴더를 지운다(STD-4).
 */
const owner = testFolders();

/**
 * 실패 주입을 거는 시험은 걸기를 소유자의 획득으로 한다(등록한 뒤 걸고, 놓기가 끈다). 그 뒤에 얻은 것을 놓은 뒤, 그 전에 얻은 것을 놓기
 * 전에 끈다. 시험 중간에 끄려면 돌려받은 값으로 소유자의 `end`를 부른다(정리는 그 결과를 받는다).
 */
function injectUntilCleanup<
  K extends "recordFails" | "removeFails" | "listenFails" | "closeFails",
>(key: K, fault: (typeof inject)[K]) {
  return owner.acquire(
    () => {
      inject[key] = fault;
      return { key };
    },
    async () => {
      inject[key] = undefined;
    },
    "the injected failure"
  );
}

/**
 * 이 시험만 쓰는 임시 폴더를 이 프로세스의 임시 폴더로 둔다(제품은 그 아래 `babojubot-<uid>`에 주인 연결을 둔다). 사용자 실행
 * 폴더(`XDG_RUNTIME_DIR`)는 비워 임시 폴더를 쓰게 한다. 폴더는 소유자에 등록한 뒤 만들고, 그 안에서 얻은 것을 모두 놓은 뒤에만
 * 지운다. 환경은 그 안에서 띄운 cluster를 멈춘 뒤에 되돌린다(되돌리기를 그보다 먼저 맡긴다).
 */
async function ownTemporaryFolder(name = "babojubot-owner-tmp-") {
  const base = await owner.within(
    owner.make(name),
    folderMakeMs,
    "the temporary folder was not made"
  );
  owner.own(async () => {
    vi.unstubAllEnvs();
  }, "restoring the environment");
  vi.stubEnv("TMPDIR", base);
  vi.stubEnv("XDG_RUNTIME_DIR", "");
  return { base };
}

/**
 * 임시 폴더(`base`) 안의 새 폴더. 소유자에 등록한 뒤 만들고, 부르는 쪽이 기다릴 수 있게 만들기를 여기서 `folderMakeMs` 안에서 기다린다.
 */
const folderIn = (base: string, prefix = "babojubot-pg-") =>
  owner.within(
    owner.make(prefix, base),
    folderMakeMs,
    "a folder inside the temporary folder was not made"
  );

/**
 * 제품이 만드는 임시 cluster 폴더(TMPDIR를 시험 폴더로 둔 채라 그 안에 생긴다). 소유자에 등록한 뒤 만들고, 그 폴더를 쓰는 cluster를
 * 멈춘 것을 모두 확인한 뒤에만 그 폴더와 주인 기록 폴더를 지운다(`removeFolders`).
 * 만들기는 `ephemeralClusterWaitMs` 안에서 기다린다.
 */
const ownedEphemeralCluster = () =>
  owner.within(
    owner.acquire(
      () => ephemeralCluster(),
      { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
      "a temporary cluster folder",
      { startMs: ephemeralClusterWaitMs }
    ),
    ephemeralClusterWaitMs,
    "a temporary cluster folder was not made"
  );

/**
 * cluster를 소유자에 등록한 뒤 띄운다(`acquireEmbeddedCluster`). 정지는 소유자의 `end`로 한 번만 하고, 정리는 그 결과를 받는다.
 * 시험이 일부러 실패시키는 정지는 `failedStop: "judged"`로 넘긴다: 정리는 그 폴더에 Postgres가 없고 들었던 주인 연결이 모두
 * 닫힌 것을 확인했을 때만 그 정지를 끝난 것으로 받는다(실패의 종류는 보지 않는다).
 */
async function startOwned(options: EmbeddedOptions, failedStop?: "judged") {
  const cluster = await acquireEmbeddedCluster(owner, options, {
    failedStop,
    alsoConfirm: { confirm: ownerConnectionsClosed, withinMs: ownerAnswerMs },
  });
  return { cluster, stop: () => owner.end(cluster) };
}

/** 주인 연결 하나가 연결 시도에 답하기를 기다리는 상한(`listenedStates`의 본문 기다림). */
const ownerAnswerMs = 10_000;

/** 그 연결이 연결되면 "open", 자리가 없거나 거부되면 "closed"로 답한다. 그 밖의 오류는 그대로 던진다. */
const connectionState = (client: net.Socket) =>
  new Promise<"open" | "closed">((resolve, reject) => {
    client.once("connect", () => resolve("open"));
    client.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED")
        resolve("closed");
      else reject(error);
    });
  });

/**
 * 제품이 들었던 자리마다 지금 연결을 받는지(#286 항목 12). 연결되면 "open", 그 자리가 없거나(ENOENT) 듣는 쪽이 없으면(ECONNREFUSED)
 * "closed"다. 그 밖의 오류나 상한 초과는 닫힘이 아니라 확인하지 못한 것이라 시험을 실패시킨다. 어느 후보 폴더에서 들었든 그 자리를
 * 본다(폴더를 훑지 않는다). 기다림(`wait`)은 본문이면 `ownerAnswerMs` 상한, 정리 판정이면 그 기한이다. 연결은 이 안에서 끝낸다: 답을
 * 받았든 못 받았든 끊고 그 닫힘을 같은 기다림으로 확인한 뒤 두 실패를 함께 알린다(`attemptAll`). 자리마다의 확인은 모두 끝까지 받아
 * 실패를 함께 알린다(하나의 실패가 다른 자리의 실패나 닫힘 확인을 가리지 않는다). 정리 판정(`ownerConnectionsClosed`, 소유자가 이미
 * 닫힌 때)도 이것으로 보므로 소유자에 맡기지 않는다.
 */
async function listenedStates(
  wait: <T>(work: Promise<T>, what: string) => Promise<T> = (work, what) =>
    within(work, ownerAnswerMs, `${what} did not answer`)
) {
  const checks = inject.listened.map(async (handle) => {
    const what = `the owner connection ${handle}`;
    const client = net.connect(handle);
    const closed = new Promise<void>((resolve) =>
      client.once("close", () => resolve())
    );
    const state = awaitedLater(wait(connectionState(client), what));
    await Promise.allSettled([state]);
    client.destroy();
    await attemptAll(
      [() => state, () => wait(closed, `${what} to close`)],
      `${what} was not checked`
    );
    return state;
  });
  const settled = await Promise.allSettled(checks);
  await attemptAll(
    settled.map((result) => () => {
      if (result.status === "rejected") throw result.reason;
    }),
    "the owner connections were not checked"
  );
  // 위에서 거절이 없음을 확인했으므로 모두 이행한 값이다.
  return settled.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : []
  );
}

/**
 * 본문의 확인(`listenedStates`) 하나가 스스로 끝나기까지의 상한: 자리마다(함께 돈다) 상태의 답(`ownerAnswerMs`)과 그 연결의 닫힘
 * 확인(`ownerAnswerMs`)이 차례로 돈다.
 */
const statesEndMs = 2 * ownerAnswerMs;

/**
 * 시험 본문이 주인 연결의 상태를 본다(`listenedStates`). 확인은 연결이라는 실제 일이라, 소유자가 스스로 끝나는 획득으로 얻고 같은
 * 상한(`statesEndMs`)으로 기다린다: 상한을 넘겨도 정리가 그 끝(연결 닫힘 확인까지)을 확인한 뒤에만 폴더를 지운다.
 */
const ownedStates = () =>
  owner.within(
    owner.acquire(
      () => listenedStates(),
      "ends by itself",
      "the owner connections being checked",
      { startMs: statesEndMs }
    ),
    statesEndMs,
    "the owner connections were not checked"
  );

/** 제품이 들었던 주인 연결이 모두 닫혔는지 판정한다(`listenedStates`). 하나라도 열려 있으면 끝을 확인하지 못한 것이다. */
async function ownerConnectionsClosed(deadline: Deadline) {
  const states = await deadline.within(
    listenedStates((work, what) => deadline.within(work, what)),
    "the owner connections to answer"
  );
  if (states.some((state) => state !== "closed"))
    throw new Error(
      `an owner connection is still open: ${JSON.stringify(states)}`
    );
}

const privateFolder = (base: string) =>
  path.join(base, `babojubot-${process.getuid!()}`);
describe.runIf(posix)(
  "the owner connection of an embedded Postgres folder",
  () => {
    // STD-2: 주인 연결을 연 뒤 기록을 쓰지 못하면, 이번에 연 연결을 닫고 실패한다. 연결이 남으면 주인이 아닌 프로세스가 주인처럼 보인다.
    it(
      "closes the connection it opened when its owner record cannot be written",
      async () => {
        const { base } = await ownTemporaryFolder();
        const failure = Object.assign(
          new Error("injected: the owner record could not be written"),
          { code: "EIO" }
        );
        const dataDir = await folderIn(base);
        const recordFailsInjection = injectUntilCleanup("recordFails", {
          in: `${dataDir}.owner`,
          error: failure,
        });
        // 실패를 기대하는 시작도 시작하기 전에 그 멈춤을 맡긴다(잘못 켜지면 정리가 멈춘다).
        await expect(startOwned({ dataDir, persistent: true })).rejects.toBe(
          failure
        );
        await owner.end(recordFailsInjection);
        expect(await ownedStates()).toEqual(["closed"]);
      },
      embeddedTestTimeoutMs
    );

    // 권고: 한 프로세스가 같은 폴더를 동시에 두 번 열어도 주인 연결은 하나만 남는다. 앞 연결을 덮어 잃으면 내려놓을 때 닫지 못한다.
    it(
      "keeps a single owner connection when one process opens the same folder twice at once",
      async () => {
        const { base } = await ownTemporaryFolder();
        const dataDir = await folderIn(base);
        const stops: (() => Promise<void>)[] = [];
        const opened = await Promise.allSettled(
          [0, 1].map(async () => {
            const { stop } = await startOwned({
              dataDir,
              persistent: true,
            });
            stops.push(stop);
          })
        );
        const refused = opened.flatMap((each) =>
          each.status === "rejected" ? [each.reason] : []
        );
        expect(stops).toHaveLength(1);
        expect(refused).toEqual([
          expect.objectContaining({
            message: expect.stringContaining("in use by a running process"),
          }),
        ]);
        expect(await ownedStates()).toEqual(["open"]);
        await stops[0]!();
        expect(await ownedStates()).toEqual(["closed"]);
      },
      embeddedTestTimeoutMs
    );

    // STD-3: 임시 cluster는 Postgres를 멈춘 뒤 폴더 지우기가 실패해도 주인 연결을 닫는다. 폴더 지우기와 연결 닫기는 서로 독립이라,
    // 앞이 실패해도 뒤를 하고 실패는 모아 알린다. 남은 폴더는 주인이 없으니 다음 시작의 남은 cluster 정리가 가져가 지운다.
    it(
      "releases its owner connection when removing its temporary folder fails after Postgres stopped",
      async () => {
        await ownTemporaryFolder();
        const options = await ownedEphemeralCluster();
        const failure = Object.assign(
          new Error("injected: the temporary folder could not be removed"),
          { code: "EBUSY" }
        );
        // 멈춤은 시작하기 전에 정리에 맡긴다. 시험의 멈춤이 기대한 대로 그 실패로 끝나면, 정리는 그 폴더와 주인 연결로 끝을 확인한다.
        const { stop } = await startOwned(options, "judged");
        // 실패를 주입하기 전에 주인 연결이 실제로 열려 있음을 본다.
        expect(await ownedStates()).toEqual(["open"]);
        const removeFails = {
          at: options.dataDir,
          error: failure,
          failedAt: [] as string[],
        };
        const removeFailsInjection = injectUntilCleanup(
          "removeFails",
          removeFails
        );
        await expect(stop()).rejects.toThrow(failure.message);
        await owner.end(removeFailsInjection);
        // 지우기 실패는 그 시험의 임시 cluster 폴더에서 났다.
        expect([...new Set(removeFails.failedAt)]).toEqual([options.dataDir]);
        expect(await ownedStates()).toEqual(["closed"]);
      },
      embeddedTestTimeoutMs
    );

    // #286: 주인 연결의 닫기는 끝날 때까지 기다리고 그 실패를 받는다. 닫기를 기다리지 않으면 닫기 실패가 사라지고, 내려놓음이 끝난
    // 뒤에도 연결이 아직 열려 있을 수 있다. 영구 cluster의 멈춤은 그 실패로 끝난다(Postgres는 이미 멈췄다).
    it(
      "fails a persistent stop with the owner connection's close failure",
      async () => {
        const { base } = await ownTemporaryFolder();
        const dataDir = await folderIn(base);
        const failure = Object.assign(
          new Error("injected: the owner connection could not be closed"),
          { code: "EIO" }
        );
        // 멈춤은 시작하기 전에 정리에 맡긴다. 시험이 멈췄으면 정리는 다시 멈추지 않고 그 멈춤의 결과(주입한 닫기 실패)를 받는다.
        const { stop } = await startOwned(
          { dataDir, persistent: true },
          "judged"
        );
        const closeFails = {
          in: privateFolder(base),
          error: failure,
          failedAt: [] as string[],
        };
        const closeFailsInjection = injectUntilCleanup(
          "closeFails",
          closeFails
        );
        await expect(stop()).rejects.toMatchObject({
          code: "EMBEDDED_OWNER_CLOSE_FAILED",
          cause: failure,
        });
        await owner.end(closeFailsInjection);
        // 닫기 실패는 이 cluster가 연 그 주인 연결에서 났다.
        expect(inject.listened).toHaveLength(1);
        expect(closeFails.failedAt).toEqual(inject.listened);
        expect(await ownedStates()).toEqual(["closed"]);
      },
      embeddedTestTimeoutMs
    );

    // #288 리뷰 2회차 STD-3: 주인 연결의 닫기에는 시간 상한을 두지 않는다. 그 서버는 받은 연결을 처리기에서 바로 끊으므로(`holdConnection`)
    // 닫기의 끝이 상대에 달려 있지 않다. 상대가 연결한 뒤 자기 쪽을 닫지 않고 쥐고 있어도 멈춤은 끝나고 소켓 파일은 사라진다.
    it(
      "releases its owner connection while another side keeps its end of a connection open",
      async () => {
        const { base } = await ownTemporaryFolder();
        const dataDir = await folderIn(base);
        const { stop } = await startOwned({ dataDir, persistent: true });
        expect(inject.listened).toHaveLength(1);
        const handle = inject.listened[0]!;
        // 상대 쪽은 끝을 받아도 스스로 닫지 않는다(allowHalfOpen). 상대가 끊어 생긴 오류(끊김)만 답으로 받고, 그 밖의 오류는 시험 실패다.
        // 연결은 소유자에 등록한 뒤 시작하고, 정리는 그것을 끊은 뒤 닫힘을 확인한다(cluster를 멈춘 뒤에: 늦게 얻은 것부터 놓는다).
        let peerFailure: unknown;
        const { socket: peer } = owner.acquire(
          () => {
            const socket = net.connect({ path: handle, allowHalfOpen: true });
            socket.on("error", (error) => {
              if (!isDisconnect(error)) peerFailure ??= error;
            });
            const closed = new Promise<void>((resolve) =>
              socket.once("close", () => resolve())
            );
            return { socket, closed };
          },
          async ({ socket, closed }) => {
            socket.destroy();
            await closed;
          },
          "the other side's connection"
        );
        await within(
          new Promise<void>((resolve) => peer.once("connect", () => resolve())),
          10_000,
          "the other side did not connect to the owner connection"
        );
        await stop();
        expect(fs.existsSync(handle)).toBe(false);
        expect(peer.destroyed).toBe(false);
        expect(peerFailure).toBeUndefined();
      },
      embeddedTestTimeoutMs
    );

    it(
      "fails a temporary stop with the owner connection's close failure",
      async () => {
        const { base } = await ownTemporaryFolder();
        const options = await ownedEphemeralCluster();
        const failure = Object.assign(
          new Error("injected: the owner connection could not be closed"),
          { code: "EIO" }
        );
        // 멈춤은 시작하기 전에 정리에 맡긴다. 시험이 멈췄으면 정리는 다시 멈추지 않고 그 멈춤의 결과(주입한 닫기 실패)를 받는다.
        const { stop } = await startOwned(options, "judged");
        const closeFails = {
          in: privateFolder(base),
          error: failure,
          failedAt: [] as string[],
        };
        const closeFailsInjection = injectUntilCleanup(
          "closeFails",
          closeFails
        );
        await expect(stop()).rejects.toMatchObject({
          code: "EMBEDDED_OWNER_CLOSE_FAILED",
          cause: failure,
        });
        await owner.end(closeFailsInjection);
        // 닫기 실패는 이 cluster가 연 그 주인 연결에서 났다.
        expect(inject.listened).toHaveLength(1);
        expect(closeFails.failedAt).toEqual(inject.listened);
        expect(await ownedStates()).toEqual(["closed"]);
      },
      embeddedTestTimeoutMs
    );

    // 주인 기록을 쓰지 못해 이번에 연 연결을 닫을 때 그 닫기도 실패하면, 원래 실패를 그대로 던지고 닫기 실패는 원인 코드로 남긴다.
    it(
      "keeps the record failure and logs the close failure of the connection it opened",
      async () => {
        const { base } = await ownTemporaryFolder();
        const failure = Object.assign(
          new Error("injected: the owner record could not be written"),
          { code: "EIO" }
        );
        const dataDir = await folderIn(base);
        injectUntilCleanup("recordFails", {
          in: `${dataDir}.owner`,
          error: failure,
        });
        const closeFails = {
          in: privateFolder(base),
          error: Object.assign(
            new Error("injected: the owner connection could not be closed"),
            { code: "EIO" }
          ),
          failedAt: [] as string[],
        };
        const closeFailsInjection = injectUntilCleanup(
          "closeFails",
          closeFails
        );
        // 되돌리기는 엿보기를 만들기 전에 맡긴다(맡기기가 던지면 바꾼 것이 없다).
        const spied: { logged?: { mockRestore(): void } } = {};
        owner.own(async () => {
          spied.logged?.mockRestore();
        }, "restoring the console");
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});
        spied.logged = logged;
        // 실패를 기대하는 시작도 시작하기 전에 그 멈춤을 맡긴다(잘못 켜지면 정리가 멈춘다).
        await expect(startOwned({ dataDir, persistent: true })).rejects.toBe(
          failure
        );
        expect(logged.mock.calls).toEqual([
          [expect.stringContaining("(EMBEDDED_OWNER_CLOSE_FAILED)")],
        ]);
        await owner.end(closeFailsInjection);
        // 닫기 실패는 이번에 연 그 연결에서 났다.
        expect(inject.listened).toHaveLength(1);
        expect(closeFails.failedAt).toEqual(inject.listened);
        expect(await ownedStates()).toEqual(["closed"]);
      },
      embeddedTestTimeoutMs
    );

    // #286 항목 10: 후보 폴더의 검사를 통과해도 실제로 듣기가 실패할 수 있다(소켓을 지원하지 않는 볼륨 등). 듣기까지가 그 후보의
    // 시도라서, 실패하면 다음 후보(`/tmp`)에서 듣는다.
    it(
      "moves on to the next folder when listening in a candidate fails",
      async () => {
        const { base } = await ownTemporaryFolder();
        const first = privateFolder(base);
        const next = privateFolder("/tmp");
        injectUntilCleanup("listenFails", (handle) =>
          path.dirname(handle) === first
            ? Object.assign(new Error(`injected: cannot listen at ${handle}`), {
                code: "EOPNOTSUPP",
              })
            : undefined
        );
        const dataDir = await folderIn(base);
        const { stop } = await startOwned({ dataDir, persistent: true });
        expect(
          inject.listens.map(({ handle, failure }) => ({
            folder: path.dirname(handle),
            failed: failure !== undefined,
          }))
        ).toEqual([
          { folder: first, failed: true },
          { folder: next, failed: false },
        ]);
        await stop();
      },
      embeddedTestTimeoutMs
    );

    // 모든 후보에서 듣기가 실패하면 후보마다 그 원인을 함께 남기고 실패한다.
    it(
      "names the failure of every folder when listening fails in all of them",
      async () => {
        const { base } = await ownTemporaryFolder();
        // 실패는 제품의 두 후보 폴더에서만 낸다. 둘째 후보 `/tmp`는 제품의 고정 후보라 시험끼리 같은 폴더여서 경로로 이 시험의 것을
        // 가를 수 없으므로, 이 시험의 제품 호출에만 건다.
        const candidates = [privateFolder(base), privateFolder("/tmp")];
        const fails = (handle: string) =>
          candidates.includes(path.dirname(handle))
            ? Object.assign(new Error(`injected: cannot listen at ${handle}`), {
                code: "EOPNOTSUPP",
              })
            : undefined;
        const dataDir = await folderIn(base);
        const refused: unknown = await listenCalls
          .run(
            { fails },
            // 잘못 켜지면 정리가 멈추도록 시작하기 전에 그 멈춤을 맡긴다.
            () => startOwned({ dataDir, persistent: true }),
            owner
          )
          .then(
            () =>
              new Error("the cluster started although no folder could listen"),
            (error: unknown) => error
          );
        expect(
          inject.listens.map(({ handle }) => path.dirname(handle))
        ).toEqual(candidates);
        expect(refused).toMatchObject({ code: "EMBEDDED_NO_OWNER_FOLDER" });
        const cause = (refused as Error).cause;
        // 듣기 실패는 그 자리를 이름에 담는다(Node의 listen 오류도 그렇다). 후보마다 그 실패가 그대로 남는다.
        expect(cause).toBeInstanceOf(AggregateError);
        expect((cause as AggregateError).errors).toEqual(
          inject.listens.map(({ failure }) => failure)
        );
      },
      embeddedTestTimeoutMs
    );

    // SPEC-3: 후보 폴더를 쓸 수 없으면(그 자리에 파일이 있음, 쓰기 권한 없음) 그 후보만 건너뛰고 다음 후보(`/tmp`)로 간다.
    it(
      "moves on to the next folder when a candidate is a file",
      async () => {
        const { base } = await ownTemporaryFolder();
        fs.writeFileSync(privateFolder(base), "");
        const dataDir = await folderIn(base);
        const { stop } = await startOwned({ dataDir, persistent: true });
        await stop();
      },
      embeddedTestTimeoutMs
    );

    it.skipIf(process.getuid?.() === 0)(
      "moves on to the next folder when a candidate cannot be written",
      async () => {
        const { base } = await ownTemporaryFolder();
        // 남이 읽거나 쓸 수 없는(0o077 조건은 맞는) 폴더지만 이 사용자도 쓸 수 없다(0500).
        owner.own(
          () => fsp.chmod(privateFolder(base), 0o700),
          "restoring the folder permission"
        );
        fs.mkdirSync(privateFolder(base), { mode: 0o500 });
        const dataDir = await folderIn(base);
        const { stop } = await startOwned({
          dataDir,
          persistent: true,
        });
        await stop();
      },
      embeddedTestTimeoutMs
    );

    // SPEC-2·STD-1: 기록이 가리키는 소켓은 연결만 해 본다. 다른 폴더의, 이름만 같은 죽은 소켓을 지우지 않는다(주인이 죽었다는 판단은 그대로).
    it(
      "never removes a socket that an owner record points to",
      async () => {
        const { base } = await ownTemporaryFolder();
        const elsewhere = await folderIn(base, "elsewhere-");
        const stale = path.join(
          elsewhere,
          `babojubot-owner-${randomUUID().replaceAll("-", "").slice(0, 16)}.sock`
        );
        // 듣다가 강제로 끝난 프로그램이 남긴 소켓 파일. 듣는 쪽이 없어 연결은 거절된다.
        // 정리에 등록한 뒤 띄운다: 준비 전에 멈추거나 시작하지 못해도 정리가 끄고 닫힘(`close`)을 확인한다. 준비 대기는 시작
        // 실패(`error`)와 끝도 실패로 받는다.
        const holder = owner.ownChild(() =>
          spawn(
            process.execPath,
            [
              "-e",
              `require("node:net").createServer().listen(${JSON.stringify(stale)}, () => console.log("ready"));`,
            ],
            { stdio: ["ignore", "pipe", "inherit"] }
          )
        );
        const ended = awaitedLater(
          new Promise<void>((resolve) => holder.once("exit", () => resolve()))
        );
        await within(
          new Promise<void>((resolve, reject) => {
            holder.stdout!.once("data", () => resolve());
            holder.once("error", reject);
            holder.once("exit", () =>
              reject(new Error("the socket holder ended before it was ready"))
            );
          }),
          30_000,
          "the socket holder did not get ready"
        );
        holder.kill("SIGKILL");
        await within(ended, 10_000, "the socket holder did not end");
        expect(fs.lstatSync(stale).isSocket()).toBe(true);
        const dataDir = await folderIn(base);
        const owners = `${dataDir}.owner`;
        fs.mkdirSync(owners);
        fs.writeFileSync(
          path.join(owners, "1"),
          JSON.stringify({ pid: holder.pid, persistent: true, handle: stale })
        );
        await startOwned({ dataDir, persistent: true });
        expect(fs.lstatSync(stale).isSocket()).toBe(true);
      },
      embeddedTestTimeoutMs
    );

    // SPEC-1: 소켓 경로 한도(Linux 107, macOS 103)는 바이트다. 글자 수로 재면 한글 경로가 한도를 넘는데도 그 자리에 듣다가 실패한다.
    it(
      "measures the socket path limit in bytes",
      async () => {
        const limit = process.platform === "darwin" ? 103 : 107;
        const parent = os.tmpdir();
        // 글자 수로는 한도 안, 바이트로는 한도 밖인 폴더 이름(한 글자 3바이트).
        const letters = limit - parent.length - 60;
        expect(letters).toBeGreaterThan(10);
        const { base } = await ownTemporaryFolder(`${"한".repeat(letters)}-`);
        expect(Buffer.byteLength(base)).toBeGreaterThan(limit);
        const dataDir = await folderIn(base);
        const { stop } = await startOwned({ dataDir, persistent: true });
        await stop();
      },
      embeddedTestTimeoutMs
    );
  }
);
