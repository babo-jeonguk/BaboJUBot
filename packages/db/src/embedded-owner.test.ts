import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  attemptAll,
  hasErrorCode,
  isDisconnect,
  orIfMissing,
} from "@babojubot/contracts";
import {
  TestEvidenceFailure,
  only,
  present,
} from "@babojubot/contracts/testing";
import { realClock, type Clock } from "@babojubot/process";
import { callArming } from "@babojubot/process/call-arming";
import {
  acquireListener,
  awaitedLater,
  type StageDeadline,
} from "@babojubot/process/test-cleanup";
import {
  OutputLines,
  entryState,
  lineMatching,
  manualClock,
  stageTierMs,
  watchDiagnostics,
  unreadableByMode,
} from "@babojubot/process/test-support";
import {
  failureOf,
  sameAs,
  testFolders,
  needs,
} from "@babojubot/process/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  EmbeddedPostgresFailure,
  ephemeralCluster,
  startEmbeddedCluster,
  type EmbeddedCluster,
  type EmbeddedOptions,
} from "./embedded.ts";
import { acquireEmbeddedCluster, embeddedReleaseMs } from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 이 시험만 쓰는 임시 폴더를 만드는 단계. */
    OWNER_TEMPORARY_FOLDER: Record<string, never>;
    /** 그 아래 시험용 data 폴더를 만드는 단계. */
    OWNER_DATA_FOLDER: Record<string, never>;
    /** 제품이 안에서 만드는 임시 cluster 폴더와 옵션을 얻는 단계. */
    EPHEMERAL_OPTIONS: Record<string, never>;
    /** 주인 기록 폴더·파일을 쓰고 읽고 그 자리를 보는 단계. */
    OWNER_RECORD_IO: Record<string, never>;
    /** 주인 연결 하나가 연결에 답하거나 닫히기를 기다리는 단계. */
    OWNER_CONNECTION_STATE: Record<string, never>;
    /** 주인 연결의 닫힘을 기다리는 단계. */
    OWNER_CONNECTION_CLOSE: Record<string, never>;
    /** 다른 쪽 연결이 주인 연결에 연결되기를 기다리는 단계. */
    OWNER_PEER_CONNECTED: Record<string, never>;
    /** 다른 쪽 연결의 닫힘을 기다리는 단계. */
    OWNER_PEER_CLOSE: Record<string, never>;
    /** 답 없는 주인 확인이 제 상한을 걸기까지. */
    OWNER_CHECK_ARMED: Record<string, never>;
    /** 소켓을 쥔 프로그램이 준비 줄을 낼 때까지. */
    OWNER_HOLDER_READY: Record<string, never>;
    /** 소켓을 쥔 프로그램이 끝날 때까지. */
    OWNER_HOLDER_EXIT: Record<string, never>;
    /** 소켓을 쥔 프로그램의 표준 출력이 닫힐 때까지. */
    OWNER_HOLDER_STDOUT_CLOSE: Record<string, never>;
  }
}

// 주인 연결은 이 사용자 전용 폴더에만 두고, 다른 프로세스는 기록의 자리로 연결만 해 볼 뿐 지우지 않는다.
// Windows는 named pipe라 파일·경로 한도가 없어 이 파일의 시험은 POSIX에서만 돈다.

/** 시험끼리 같은 자리(제품의 고정 후보 `/tmp`)의 듣기 실패는 경로로 가를 수 없어, 시험은 제품 호출을 `listenCalls.run({ fails }, …)`로 감싸고 대역은 불린 순간 그 호출의 무장을 잡는다. */
const listenCalls = callArming<{
  fails: (handle: string) => Error | undefined;
}>();
const inject = vi.hoisted(() => ({
  /** 이 폴더(`in`) 안의 주인 기록을 붙이는 hard link가 이 오류로 실패한다. */
  recordFails: undefined as { in: string; error: Error } | undefined,
  removeFails: undefined as
    { at: string; error: Error; failedAt: string[] } | undefined,
  /**
   * 주인 연결을 그 자리(경로)에서 듣지 못하게 한다. 오류를 돌려주면 듣기가 그 오류로 실패한다. 그 시험의 폴더 안 자리만 고른다.
   * 시험끼리 같은 자리(제품의 고정 후보 `/tmp`)는 `listenCalls`로 그 시험의 호출에만 건다.
   */
  listenFails: undefined as ((handle: string) => Error | undefined) | undefined,
  /** 이 자리로의 연결은 답도 실패도 오지 않는다. */
  connectHeld: undefined as { at: string; held: net.Socket[] } | undefined,
  /** 제품이 경로에서 듣기를 시도한 자리와 그 결과. 주입한 실패도 여기 남는다. */
  listens: [] as { handle: string; failure?: Error }[],
  /** 제품이 경로에서 실제로 듣기 시작한 자리(듣기가 성공해 알린 뒤에 남긴다). 그 자리가 닫혔는지는 이 목록으로 본다. */
  listened: [] as string[],
  /** 이 폴더(`in`)의 경로에서 들은 서버의 닫기가 실제로 닫힌 뒤 이 오류로 끝나고, 그 경로를 `failedAt`에 남긴다. */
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
      if (typeof handle !== "string") {
        Reflect.apply(super.listen, this, listenArgs);
        return this;
      }
      if (listenArgs.length !== 2 || typeof callback !== "function")
        throw new TestEvidenceFailure({
          code: "UNEXPECTED_CALL",
          what: `listening on ${handle} with ${listenArgs.length} arguments instead of a path and a callback`,
        });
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
        Reflect.apply(callback, undefined, []);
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
  const createServer: typeof real.createServer = (
    first?: net.ServerOpts | ((socket: net.Socket) => void),
    listener?: (socket: net.Socket) => void
  ) =>
    typeof first === "function"
      ? new OwnerServer(first)
      : new OwnerServer(first, listener);
  const connect = (...args: Parameters<typeof real.connect>) => {
    const [options]: unknown[] = args;
    const { connectHeld } = inject;
    if (
      connectHeld === undefined ||
      typeof options !== "object" ||
      options === null ||
      !("path" in options && options.path === connectHeld.at)
    )
      return real.connect(...args);
    const socket = new real.Socket();
    connectHeld.held.push(socket);
    return socket;
  };
  const replaced = { Server: OwnerServer, createServer, connect };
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
  const linkSync: typeof real.linkSync = (existing, target) => {
    const fault = inject.recordFails;
    if (fault?.in === path.dirname(String(target))) throw fault.error;
    return real.linkSync(existing, target);
  };
  return { ...real, linkSync, default: { ...real, linkSync } };
});

const owner = testFolders({ tier: "process" });

beforeEach(() => {
  inject.listens = [];
  inject.listened = [];
});

/** 실패 주입은 소유자의 되돌리기로 건다(놓기가 끈다). */
function injectUntilCleanup<
  K extends
    | "recordFails"
    | "removeFails"
    | "listenFails"
    | "closeFails"
    | "connectHeld",
>(key: K, fault: (typeof inject)[K]) {
  const token = owner.restore(() => {
    inject[key] = undefined;
  }, "the injected failure");
  inject[key] = fault;
  return token;
}

/**
 * 이 시험만 쓰는 임시 폴더를 이 프로세스의 임시 폴더로 두고(제품은 그 아래 `babojubot-<uid>`에 주인 연결을 둔다) `XDG_RUNTIME_DIR`은 비운다.
 * 환경은 그 안에서 띄운 cluster를 멈춘 뒤에 되돌린다(되돌리기를 그보다 먼저 맡긴다).
 */
async function ownTemporaryFolder(name = "babojubot-owner-tmp-") {
  owner.restore(() => {
    vi.unstubAllEnvs();
  }, "restoring the environment");
  const base = await owner.within(owner.make(name), "OWNER_TEMPORARY_FOLDER");
  vi.stubEnv("TMPDIR", base);
  vi.stubEnv("XDG_RUNTIME_DIR", "");
  return { base };
}

const folderIn = (base: string, prefix = "babojubot-pg-") =>
  owner.within(owner.make(prefix, base), "OWNER_DATA_FOLDER");

const ownedEphemeralCluster = () =>
  owner.within(
    owner.acquire(
      () => ephemeralCluster(realClock),
      { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
      "a temporary cluster folder"
    ),
    "EPHEMERAL_OPTIONS"
  );

/** 일부러 실패시키는 정지는 `failedStop: "judged"`로 넘긴다: 정리는 그 폴더에 Postgres가 없고 들었던 주인 연결이 모두 닫힌 것을 확인했을 때만 그 정지를 끝난 것으로 받는다. */
async function startOwned(options: EmbeddedOptions, failedStop?: "judged") {
  const cluster = await acquireEmbeddedCluster(owner, options, {
    failedStop,
    alsoConfirm: ownerConnectionsClosed,
  });
  return { cluster, stop: () => owner.end(cluster) };
}

/** 거절을 기다리는 시작: 거절된 원인을 돌려주고, 그 시작의 판정은 정리에 맡긴다. */
function startRefusedOwned(options: EmbeddedOptions, failedStop?: "judged") {
  return acquireEmbeddedCluster(owner, options, {
    failedStop,
    alsoConfirm: ownerConnectionsClosed,
    refused: true,
  });
}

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
 * 연결되면 "open", 자리가 없거나(ENOENT) 듣는 쪽이 없으면(ECONNREFUSED) "closed"다. 그 밖의 오류나 상한 초과는 확인하지 못한 것이라 시험을 실패시킨다.
 * 연결은 획득으로 등록해 놓기가 끊고 닫힘을 확인하므로, 상태를 읽기 전에 실패해도 정리가 소켓을 놓는다. 자리마다의 확인을 모두 받아 실패를 함께 알린다.
 */
async function listenedStates(): Promise<("open" | "closed")[]> {
  const checks = inject.listened.map(async (handle) => {
    const what = `the owner connection ${handle}`;
    const connection = owner.acquire(
      () => {
        const client = net.connect(handle);
        const closed = new Promise<void>((resolve) =>
          client.once("close", () => resolve())
        );
        return { client, closed };
      },
      ({ client, closed }, deadline) => {
        client.destroy();
        return deadline.within(closed, "OWNER_CONNECTION_CLOSE");
      },
      what
    );
    const state = awaitedLater(
      owner.step("OWNER_CONNECTION_STATE", () =>
        connectionState(connection.client)
      )
    );
    await Promise.allSettled([state]);
    await attemptAll(
      [() => state, () => owner.end(connection)],
      `${what} was not checked`
    );
    return state;
  });
  return collectStates(checks, "the owner connections were not checked");
}

/** 정리 판정의 기한 안에서 주인 연결들의 상태를 본다. 닫히는 소유자에 새 획득을 만들지 않고 주어진 기한만 쓴다. */
async function listenedStatesUnder(deadline: StageDeadline) {
  const checks = inject.listened.map(async (handle) => {
    const what = `the owner connection ${handle}`;
    const client = net.connect(handle);
    const closed = new Promise<void>((resolve) =>
      client.once("close", () => resolve())
    );
    const state = deadline.within(
      connectionState(client),
      "OWNER_CONNECTION_STATE",
      {
        what,
      }
    );
    await Promise.allSettled([state]);
    client.destroy();
    await attemptAll(
      [
        () => state,
        () => deadline.within(closed, "OWNER_CONNECTION_CLOSE", { what }),
      ],
      `${what} was not checked`
    );
    return state;
  });
  return collectStates(checks, "the owner connections were not checked");
}

async function collectStates(
  checks: Promise<"open" | "closed">[],
  what: string
) {
  const settled = await Promise.allSettled(checks);
  await attemptAll(
    settled.map((result) => () => {
      if (result.status === "rejected") throw result.reason;
    }),
    what
  );
  // 위에서 거절이 없음을 확인했으므로 모두 이행한 값이다.
  return settled.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : []
  );
}

/** 시험 본문이 주인 연결의 상태를 본다(`listenedStates`). */
const ownedStates = () => listenedStates();

/** 제품이 들었던 주인 연결이 모두 닫혔는지 판정한다(`listenedStatesUnder`). 하나라도 열려 있으면 끝을 확인하지 못한 것이다. */
async function ownerConnectionsClosed(deadline: StageDeadline) {
  const states = await listenedStatesUnder(deadline);
  if (states.some((state) => state !== "closed"))
    throw new TestEvidenceFailure({
      code: "UNEXPECTED_KIND",
      what: "the owner connections after the stop",
      expected: "all closed",
      actual: states.join(", "),
    });
}

const privateFolder = (base: string) =>
  path.join(base, `babojubot-${present(process.getuid?.(), "this user's id")}`);
describe(
  "the owner connection of an embedded Postgres folder",
  needs("file-path-socket"),
  () => {
    // 주인 연결을 연 뒤 기록을 쓰지 못하면, 이번에 연 연결을 닫고 실패한다. 연결이 남으면 주인이 아닌 프로세스가 주인처럼 보인다.
    it("closes the connection it opened when its owner record cannot be written", async () => {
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
      const refused = await startRefusedOwned({ dataDir, persistent: true });
      expect(refused).toEqual(sameAs(failure));
      await owner.end(recordFailsInjection);
      expect(await ownedStates()).toEqual(["closed"]);
    });

    // 한 프로세스가 같은 폴더를 동시에 두 번 열어도 주인은 하나다. 진 쪽은 제가 연 연결을 닫는다.
    it("keeps a single owner connection when one process opens the same folder twice at once", async () => {
      const { base } = await ownTemporaryFolder();
      const dataDir = await folderIn(base);
      const options = { dataDir, persistent: true };
      const refused: unknown[] = [];
      // 두 시작이 한 획득이라 정리도 켜진 것 하나만 멈춘다.
      const cluster = await acquireEmbeddedCluster(owner, options, {
        start: async () => {
          const opened = await Promise.allSettled(
            [0, 1].map(() => startEmbeddedCluster(options, realClock))
          );
          const started: EmbeddedCluster[] = [];
          for (const each of opened)
            if (each.status === "rejected") refused.push(each.reason);
            else started.push(each.value);
          const [first, ...more] = started;
          if (!first) throw refused[0];
          return {
            ...first,
            stop: () =>
              attemptAll(
                [first, ...more].map(
                  ({ stop }) =>
                    () =>
                      stop()
                ),
                "the clusters of both starts"
              ),
          };
        },
        alsoConfirm: ownerConnectionsClosed,
      });
      expect(refused).toEqual([
        failureOf(EmbeddedPostgresFailure, {
          detail: { code: "EMBEDDED_IN_USE", ownerPid: process.pid },
        }),
      ]);
      const open = async () =>
        (await ownedStates()).filter((state) => state === "open");
      expect(await open()).toEqual(["open"]);
      await owner.end(cluster);
      expect(await open()).toEqual([]);
    });

    // 만들 때 얻은 자격은 시작 하나의 것이다. 거절된 두 번째 시작이 그것을 놓으면 도는 Postgres가 주인 없는 폴더에 남는다.
    it("refuses a second start with the options of a running temporary cluster, and leaves the first its folder", async () => {
      await ownTemporaryFolder();
      const options = await ownedEphemeralCluster();
      const { stop } = await startOwned(options);
      const again = owner.acquire(
        () => startEmbeddedCluster(options, realClock),
        (cluster, deadline) => deadline.within(cluster.stop(), "EMBEDDED_STOP"),
        "a second start that must be refused",
        { cap: stageTierMs.boot, releaseCap: embeddedReleaseMs }
      );
      expect(await owner.rejection(again, "EMBEDDED_START")).toEqual(
        failureOf(EmbeddedPostgresFailure, {
          detail: { code: "EMBEDDED_IN_USE", ownerPid: process.pid },
        })
      );
      expect(await ownedStates()).toEqual(["open"]);
      await stop();
      expect(await ownedStates()).toEqual(["closed"]);
    });

    // 켜는 폴더와 놓고 지우는 폴더는 모두 얻은 자격의 것이라, 옵션의 사본이 달라도 갈리지 않는다.
    it("starts in the folder of the ownership it takes, and removes only that one, when its options name another", async () => {
      const { base } = await ownTemporaryFolder();
      const options = await ownedEphemeralCluster();
      const other = await folderIn(base);
      const cluster = await acquireEmbeddedCluster(owner, options, {
        start: () =>
          startEmbeddedCluster(
            { ...options, dataDir: other, persistent: true },
            realClock
          ),
        alsoConfirm: ownerConnectionsClosed,
      });
      const states = () =>
        owner.step("OWNER_RECORD_IO", async () => ({
          owned: entryState(path.join(options.dataDir, "PG_VERSION")),
          other: await fsp.readdir(other),
        }));
      expect(await states()).toEqual({ owned: "present", other: [] });
      await owner.end(cluster);
      expect(await states()).toEqual({ owned: "absent", other: [] });
      expect(entryState(options.dataDir)).toBe("absent");
      expect(await ownedStates()).toEqual(["closed"]);
    });

    it("leaves a later cluster in the same folder alone when an earlier stop is called again", async () => {
      const { base } = await ownTemporaryFolder();
      const options = { dataDir: await folderIn(base), persistent: true };
      let first: EmbeddedCluster | undefined;
      const earlier = await acquireEmbeddedCluster(owner, options, {
        start: async () =>
          (first = await startEmbeddedCluster(options, realClock)),
      });
      await owner.end(earlier);
      const { stop } = await startOwned(options);
      await owner.step("OWNER_CONNECTION_CLOSE", () =>
        present(first, "the first cluster").stop()
      );
      expect(await ownedStates()).toEqual(["closed", "open"]);
      await stop();
    });

    // 임시 cluster는 Postgres를 멈춘 뒤 폴더 지우기가 실패해도 주인 연결을 닫는다(둘은 서로 독립이다).
    // 남은 폴더는 주인이 없으니 다음 시작의 남은 cluster 정리가 가져가 지운다.
    it("releases its owner connection when removing its temporary folder fails after Postgres stopped", async () => {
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
      await expect(stop()).rejects.toEqual(sameAs(failure));
      await owner.end(removeFailsInjection);
      // 지우기 실패는 그 시험의 임시 cluster 폴더에서 났다(처음 한 번과 다시 시도 세 번).
      expect(removeFails.failedAt).toEqual(
        Array.from({ length: 4 }, () => options.dataDir)
      );
      expect(await ownedStates()).toEqual(["closed"]);
    });

    // 주인 연결의 닫기는 끝날 때까지 기다리고 그 실패를 받는다. 기다리지 않으면 닫기 실패가 사라지고, 내려놓음이 끝난 뒤에도 연결이 열려 있을 수 있다.
    // 영구 cluster의 멈춤은 그 실패로 끝난다(Postgres는 이미 멈췄다).
    it("fails a persistent stop with the owner connection's close failure", async () => {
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
      const closeFailsInjection = injectUntilCleanup("closeFails", closeFails);
      await expect(stop()).rejects.toEqual(
        failureOf(EmbeddedPostgresFailure, {
          detail: { code: "EMBEDDED_OWNER_CLOSE_FAILED" },
          cause: sameAs(failure),
        })
      );
      await owner.end(closeFailsInjection);
      // 닫기 실패는 이 cluster가 연 그 주인 연결에서 났다.
      expect(inject.listened).toHaveLength(1);
      expect(closeFails.failedAt).toEqual(inject.listened);
      expect(await ownedStates()).toEqual(["closed"]);
    });

    // 주인 연결의 닫기에는 시간 상한을 두지 않는다: 그 서버는 받은 연결을 처리기에서 바로 끊으므로(`holdConnection`) 닫기의 끝이 상대에 달려 있지 않다.
    // 상대가 연결한 뒤 자기 쪽을 닫지 않고 쥐고 있어도 멈춤은 끝나고 소켓 파일은 사라진다.
    it("releases its owner connection while another side keeps its end of a connection open", async () => {
      const { base } = await ownTemporaryFolder();
      const dataDir = await folderIn(base);
      const { stop } = await startOwned({ dataDir, persistent: true });
      const handle = only(inject.listened, "the owner connection");
      // 상대 쪽은 끝을 받아도 스스로 닫지 않는다(allowHalfOpen). 상대가 끊어 생긴 오류(끊김)만 답으로 받고, 그 밖의 오류는 시험 실패다.
      // 연결은 소유자에 등록한 뒤 시작하고, 정리는 그것을 끊은 뒤 닫힘을 확인한다(cluster를 멈춘 뒤에: 늦게 얻은 것부터 놓는다).
      let peerFailure: unknown;
      const peer = owner.acquire(
        () => {
          const socket = net.connect({ path: handle, allowHalfOpen: true });
          socket.on("error", (error) => {
            if (!isDisconnect(error)) peerFailure ??= error;
          });
          const closed = new Promise<void>((resolve) =>
            socket.once("close", () => resolve())
          );
          const connected = owner.observe(socket, "connect");
          return { socket, connected, closed };
        },
        ({ socket, closed }, deadline) => {
          socket.destroy();
          return deadline.within(closed, "OWNER_PEER_CLOSE");
        },
        "the other side's connection"
      );
      await owner.wait(peer.connected, "OWNER_PEER_CONNECTED");
      await stop();
      expect(
        await owner.step("OWNER_RECORD_IO", async () => entryState(handle))
      ).toBe("absent");
      expect(peer.socket.destroyed).toBe(false);
      expect(peerFailure).toBeUndefined();
    });

    it("fails a temporary stop with the owner connection's close failure", async () => {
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
      const closeFailsInjection = injectUntilCleanup("closeFails", closeFails);
      await expect(stop()).rejects.toEqual(
        failureOf(EmbeddedPostgresFailure, {
          detail: { code: "EMBEDDED_OWNER_CLOSE_FAILED" },
          cause: sameAs(failure),
        })
      );
      await owner.end(closeFailsInjection);
      // 닫기 실패는 이 cluster가 연 그 주인 연결에서 났다.
      expect(inject.listened).toHaveLength(1);
      expect(closeFails.failedAt).toEqual(inject.listened);
      expect(await ownedStates()).toEqual(["closed"]);
    });

    // 주인 기록을 쓰지 못해 이번에 연 연결을 닫을 때 그 닫기도 실패하면, 원래 실패를 그대로 던지고 닫기 실패는 원인 코드로 남긴다.
    it("keeps the record failure and logs the close failure of the connection it opened", async () => {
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
      const closeFailsInjection = injectUntilCleanup("closeFails", closeFails);
      const logged = watchDiagnostics(owner, "error");
      // 실패를 기대하는 시작도 시작하기 전에 그 멈춤을 맡긴다(잘못 켜지면 정리가 멈춘다).
      const refused = await startRefusedOwned({ dataDir, persistent: true });
      expect(refused).toEqual(sameAs(failure));
      expect(logged.seen()).toEqual([
        {
          event: "db.owner-connection-close-failed",
          fields: { dataDir },
          cause: "EMBEDDED_OWNER_CLOSE_FAILED",
        },
      ]);
      await owner.end(closeFailsInjection);
      // 닫기 실패는 이번에 연 그 연결에서 났다.
      expect(inject.listened).toHaveLength(1);
      expect(closeFails.failedAt).toEqual(inject.listened);
      expect(await ownedStates()).toEqual(["closed"]);
    });

    // 후보 폴더의 검사를 통과해도 실제로 듣기가 실패할 수 있다(소켓을 지원하지 않는 볼륨 등). 그러면 다음 후보(`/tmp`)에서 듣는다.
    it("moves on to the next folder when listening in a candidate fails", async () => {
      const { base } = await ownTemporaryFolder();
      const first = privateFolder(base);
      const next = privateFolder("/tmp");
      const injected: (Error & { code: string })[] = [];
      injectUntilCleanup("listenFails", (handle) => {
        if (path.dirname(handle) !== first) return undefined;
        const failure = Object.assign(
          new Error(`injected: cannot listen at ${handle}`),
          { code: "EOPNOTSUPP" }
        );
        injected.push(failure);
        return failure;
      });
      const dataDir = await folderIn(base);
      const { stop } = await startOwned({ dataDir, persistent: true });
      expect(
        inject.listens.map(({ handle, failure }) => [
          path.dirname(handle),
          failure === undefined
            ? undefined
            : [
                failure === injected[0],
                "code" in failure ? failure.code : undefined,
              ],
        ])
      ).toEqual([
        [first, [true, "EOPNOTSUPP"]],
        [next, undefined],
      ]);
      expect(inject.listened.map((handle) => path.dirname(handle))).toEqual([
        next,
      ]);
      await stop();
    });

    // 모든 후보에서 듣기가 실패하면 후보마다 그 원인을 함께 남기고 실패한다.
    it("names the failure of every folder when listening fails in all of them", async () => {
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
      const refused = await listenCalls.run(
        { fails },
        // 잘못 켜지면 정리가 멈추도록 시작하기 전에 그 멈춤을 맡긴다.
        () =>
          acquireEmbeddedCluster(
            owner,
            { dataDir, persistent: true },
            {
              alsoConfirm: ownerConnectionsClosed,
              what: "an embedded cluster with no owner folder",
              refused: true,
            }
          ),
        owner
      );
      expect(inject.listens.map(({ handle }) => path.dirname(handle))).toEqual(
        candidates
      );
      expect(refused).toEqual(
        failureOf(EmbeddedPostgresFailure, {
          detail: { code: "EMBEDDED_NO_OWNER_FOLDER" },
          cause: failureOf(AggregateError, {
            errors: inject.listens.map(({ failure }) => sameAs(failure)),
          }),
        })
      );
    });

    // 후보 폴더를 쓸 수 없으면(그 자리에 파일이 있음, 쓰기 권한 없음) 그 후보만 건너뛰고 다음 후보(`/tmp`)로 간다.
    it("moves on to the next folder when a candidate is a file", async () => {
      const { base } = await ownTemporaryFolder();
      await owner.step("OWNER_RECORD_IO", async () =>
        fs.writeFileSync(privateFolder(base), "")
      );
      const dataDir = await folderIn(base);
      const { stop } = await startOwned({ dataDir, persistent: true });
      expect(inject.listens.map(({ handle }) => path.dirname(handle))).toEqual([
        privateFolder("/tmp"),
      ]);
      expect(inject.listened.map((handle) => path.dirname(handle))).toEqual([
        privateFolder("/tmp"),
      ]);
      await stop();
    });

    it(
      "moves on to the next folder when a candidate cannot be written",
      needs(unreadableByMode()),
      async () => {
        const { base } = await ownTemporaryFolder();
        // 남이 읽거나 쓸 수 없는(0o077 조건은 맞는) 폴더지만 이 사용자도 쓸 수 없다(0500).
        owner.own(async () => {
          await fsp.chmod(privateFolder(base), 0o700);
        }, "restoring the folder permission");
        await owner.step("OWNER_RECORD_IO", async () => {
          fs.mkdirSync(privateFolder(base), { mode: 0o500 });
        });
        const dataDir = await folderIn(base);
        const { stop } = await startOwned({
          dataDir,
          persistent: true,
        });
        expect(
          inject.listens.map(({ handle }) => path.dirname(handle))
        ).toEqual([privateFolder("/tmp")]);
        expect(inject.listened.map((handle) => path.dirname(handle))).toEqual([
          privateFolder("/tmp"),
        ]);
        await stop();
      }
    );

    // 기록이 가리키는 소켓은 연결만 해 본다. 다른 폴더의, 이름만 같은 죽은 소켓을 지우지 않는다(주인이 죽었다는 판단은 그대로).
    it("never removes a socket that an owner record points to", async () => {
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
      const lines = new OutputLines(holder);
      owner.atClose(() => lines.close());
      const ready = owner.observe(lines, "line", {
        until: lineMatching("ready"),
      });
      const outputEnded = owner.observe(lines, "end");
      const exited = owner.observe(holder, "exit");
      const stdoutClosed = owner.observe(holder.stdout, "close");
      await owner.wait(ready, "OWNER_HOLDER_READY", { unless: outputEnded });
      holder.kill("SIGKILL");
      await Promise.all([
        owner.wait(exited, "OWNER_HOLDER_EXIT"),
        owner.wait(stdoutClosed, "OWNER_HOLDER_STDOUT_CLOSE"),
      ]);
      expect(
        await owner.step("OWNER_RECORD_IO", async () =>
          fs.lstatSync(stale).isSocket()
        )
      ).toBe(true);
      await owner.end(holder);
      const dataDir = await folderIn(base);
      const owners = `${dataDir}.owner`;
      await owner.step("OWNER_RECORD_IO", async () => {
        fs.mkdirSync(owners);
        fs.writeFileSync(
          path.join(owners, "1"),
          JSON.stringify({ pid: holder.pid, persistent: true, handle: stale })
        );
      });
      await startOwned({ dataDir, persistent: true });
      expect(
        await owner.step("OWNER_RECORD_IO", async () =>
          fs.lstatSync(stale).isSocket()
        )
      ).toBe(true);
    });

    const socketIn = (base: string) =>
      path.join(privateFolder(base), `babojubot-owner-${"0".repeat(16)}.sock`);

    /** 듣는 이 없이 `at`에 남은 실제 소켓. 닫기는 처음 들은 자리의 파일만 지우므로 옮긴 파일이 남는다. */
    const leaveSocket = async (at: string) => {
      const heard = path.join(path.dirname(at), "heard.sock");
      const server = await acquireListener(
        owner,
        () => net.createServer(),
        { path: heard },
        "the socket left behind"
      );
      await owner.step("OWNER_RECORD_IO", async () => fs.renameSync(heard, at));
      await owner.end(server);
    };

    // 지금 듣는 쪽이 없는 소켓도 곧 들을 다른 주인의 것일 수 있다. 시작도, 실패한 시작의 정리도, 닫기도 제 것만 치운다.
    it("leaves a socket that nobody listens on, whether it closes or its start fails", async () => {
      const { base } = await ownTemporaryFolder();
      const other = socketIn(base);
      await owner.step("OWNER_RECORD_IO", async () => {
        fs.mkdirSync(privateFolder(base), { mode: 0o700 });
      });
      await leaveSocket(other);
      const errors = watchDiagnostics(owner, "error");
      const options = { dataDir: await folderIn(base), persistent: true };
      const { stop } = await startOwned(options);
      await stop();
      const failure = Object.assign(new Error("injected: no record"), {
        code: "EIO",
      });
      injectUntilCleanup("recordFails", {
        in: `${options.dataDir}.owner`,
        error: failure,
      });
      expect(await startRefusedOwned(options)).toEqual(sameAs(failure));
      expect(await ownedStates()).toEqual(["closed", "closed"]);
      expect(
        await owner.step("OWNER_RECORD_IO", async () =>
          fs.lstatSync(other, { throwIfNoEntry: false })?.isSocket()
        )
      ).toBe(true);
      expect(errors.seen()).toEqual([]);
    });

    /** `handle`에서 듣는다고 적은 주인 기록이 있는 폴더. */
    const recordedAt = async (base: string, handle: string) => {
      const dataDir = await folderIn(base);
      await owner.step("OWNER_RECORD_IO", async () => {
        fs.mkdirSync(privateFolder(base), { mode: 0o700, recursive: true });
        fs.mkdirSync(`${dataDir}.owner`);
        fs.writeFileSync(
          path.join(`${dataDir}.owner`, "1"),
          JSON.stringify({ pid: process.pid, persistent: true, handle })
        );
      });
      return { dataDir, persistent: true };
    };
    const refusedOn = (clock: Clock, options: EmbeddedOptions) =>
      acquireEmbeddedCluster(owner, options, {
        start: () => startEmbeddedCluster(options, clock),
        alsoConfirm: ownerConnectionsClosed,
        refused: true,
      });

    it("gives up on an owner that does not answer at the limit, and does not take its folder", async () => {
      const { base } = await ownTemporaryFolder();
      const handle = socketIn(base);
      const options = await recordedAt(base, handle);
      const held: net.Socket[] = [];
      injectUntilCleanup("connectHeld", { at: handle, held });
      const clock = manualClock();
      const refusal = awaitedLater(refusedOn(clock, options));
      await owner.step("OWNER_CHECK_ARMED", () => clock.whenScheduled(5_000));
      clock.advance(4_999);
      expect(held.map((socket) => socket.destroyed)).toEqual([false]);
      clock.advance(1);
      expect(held.map((socket) => socket.destroyed)).toEqual([true]);
      expect(await refusal).toEqual(
        failureOf(EmbeddedPostgresFailure, {
          detail: { code: "EMBEDDED_OWNER_UNCHECKED" },
          cause: failureOf(EmbeddedPostgresFailure, {
            detail: { code: "EMBEDDED_OWNER_NO_ANSWER" },
          }),
        })
      );
      expect(inject.listened).toEqual([]);
    });

    // 살피는 동안 다른 프로세스가 그 폴더를 가져갔다 놓을 수 있다. 지울지는 얻은 자격의 앞 주인으로 정한다.
    it("keeps a leftover that a persistent owner took while it was looked at", async () => {
      const { base } = await ownTemporaryFolder();
      const handle = socketIn(base);
      const dataDir = path.join(base, "babojubot-pg-left");
      const record = (generation: number, persistent: boolean, at: string) =>
        fs.writeFileSync(
          path.join(`${dataDir}.owner`, String(generation)),
          JSON.stringify({ pid: process.pid, persistent, handle: at })
        );
      await owner.step("OWNER_RECORD_IO", async () => {
        fs.mkdirSync(dataDir);
        fs.mkdirSync(`${dataDir}.owner`);
        record(1, false, handle);
      });
      const held: net.Socket[] = [];
      injectUntilCleanup("connectHeld", { at: handle, held });
      const clock = manualClock();
      const next = owner.acquire(
        () => ephemeralCluster(clock),
        { removeFolders: (made) => [made.dataDir, `${made.dataDir}.owner`] },
        "the next temporary cluster folder"
      );
      await owner.step("OWNER_CHECK_ARMED", () => clock.whenScheduled(5_000));
      const later = path.join(base, `babojubot-owner-${"1".repeat(16)}.sock`);
      await owner.step("OWNER_RECORD_IO", async () => record(2, true, later));
      only(held, "the held check").destroy(
        Object.assign(new Error("injected: nobody listens"), {
          code: "ECONNREFUSED",
        })
      );
      await owner.within(next, "EPHEMERAL_OPTIONS");
      expect(
        await owner.step("OWNER_RECORD_IO", async () => ({
          folder: entryState(dataDir),
          records: orIfMissing(
            () => fs.readdirSync(`${dataDir}.owner`),
            hasErrorCode("ENOENT"),
            []
          ).map((name) =>
            fs.readFileSync(path.join(`${dataDir}.owner`, name), "utf8")
          ),
        }))
      ).toEqual({
        folder: "present",
        records: [
          JSON.stringify({ pid: process.pid, persistent: true, handle: later }),
        ],
      });
    });

    it("drops the limit of its check once the owner answers or is gone", async () => {
      const { base } = await ownTemporaryFolder();
      const handle = socketIn(base);
      const options = await recordedAt(base, handle);
      const listening = await acquireListener(
        owner,
        () => net.createServer((socket) => socket.destroy()),
        { path: handle },
        "the owner that answers"
      );
      const hand = manualClock();
      const limits: number[] = [];
      const clock: Clock = {
        ...hand,
        setTimeout: (callback, ms) => {
          limits.push(ms);
          return hand.setTimeout(callback, ms);
        },
      };
      expect(await refusedOn(clock, options)).toMatchObject({
        code: "EMBEDDED_IN_USE",
      });
      expect(hand.scheduled()).toEqual([]);
      await owner.end(listening);
      const failure = Object.assign(new Error("injected: no record"), {
        code: "EIO",
      });
      injectUntilCleanup("recordFails", {
        in: `${options.dataDir}.owner`,
        error: failure,
      });
      expect(await refusedOn(clock, options)).toEqual(sameAs(failure));
      expect(hand.scheduled()).toEqual([]);
      expect(limits).toEqual([5_000, 5_000]);
    });

    // 소켓 경로 한도(Linux 107, macOS 103)는 바이트다. 글자 수로 재면 한글 경로가 한도를 넘는데도 그 자리에 듣다가 실패한다.
    it("measures the socket path limit in bytes", async () => {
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
    });
  }
);
