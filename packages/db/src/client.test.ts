import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { DrizzleQueryError, sql } from "drizzle-orm";
import {
  TestEvidenceFailure,
  only,
  present,
} from "@babojubot/contracts/testing";
import { describe, expect, it, vi } from "vitest";
import { ephemeralCluster, openDatabase } from "./client.ts";
import {
  awaitClusterUse,
  holdClusterUse,
  ownerDir,
  pipeOf,
  logName,
  prepareClusterUse,
} from "./cluster-use.ts";
import {
  clusterReleaseMs,
  earlierReleaseMs,
  EmbeddedPostgresFailure,
  startEmbeddedCluster,
  type EmbeddedCluster,
} from "./embedded.ts";
import { candidatePort } from "./ports.ts";
import {
  realClock,
  type Clock,
  type LaunchedTree,
  type TreeLaunch,
} from "@babojubot/process";
import {
  acquireClusterFolder,
  acquireEmbeddedCluster,
  acquireEmbeddedDatabase,
  acquireTestDatabase,
  backendGone,
  embeddedFailure,
  holdFastStop,
  ownCluster,
  ownTemporaryClusters,
} from "./testing.ts";
import { connectionsClosing } from "./pool-closing-support.ts";
import { lateServerEnd, programsEnded } from "./late-server-end-support.ts";
import { unrelatedProgram } from "./unrelated-program-support.ts";
import {
  ChildEndedBeforeLine,
  databaseChildren,
  exitOf,
  lineReader,
  onlyDisconnect,
} from "./database-child-support.ts";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import {
  entryState,
  manualClock,
  isJsonObject,
  isMaybe,
  isObjectOf,
  isOneOf,
  readJson,
  watchDiagnostics,
  stageTierMs,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import {
  failureOf,
  neverAborted,
  sameAs,
  testFolders,
  needs,
} from "@babojubot/process/testing";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험용 파일·폴더·포트를 만들고 읽고 목록을 내는 단계. */
    CLIENT_FIXTURE_IO: Record<string, never>;
    /** 빌린 트랜잭션이 끝나기를 기다리는 단계. */
    BORROW_TRANSACTION: Record<string, never>;
    /** 트랜잭션이 연결을 빌리기까지. */
    CONNECTION_BORROWED: Record<string, never>;
    /** 닫기가 Postgres 정지에 들어서기까지. */
    STOP_ENTERED: Record<string, never>;
    /** 닫기가 폴더 삭제에 들어서기까지. */
    REMOVE_ENTERED: Record<string, never>;
    /** 닫기가 연결 정리에 들어서기까지. */
    CLIENT_CLOSING_CONNECTIONS: Record<string, never>;
    /** 자식의 출력이 끝나기를 기다리는 단계. */
    CLIENT_CHILD_OUTPUT_END: Record<string, never>;
    /** 죽게 한 Postgres의 끝이 알려지기까지. */
    POSTGRES_ENDED: Record<string, never>;
    /** 새 시작이 앞 Postgres가 놓기를 기다리기 시작하기까지. */
    EARLIER_RELEASE_AWAITED: Record<string, never>;
    /** 끊긴 연결의 트랜잭션 작업 거절을 받는 단계. */
    CUT_CONNECTION_WORK: Record<string, never>;
  }
}

/** 놓기 전까지 그 단계는 끝나지 않는다. `stop`은 그 뒤 `target` 폴더에서 뜬 Postgres의 정지, `remove`는 그 폴더의 다음 지우기다. */
type Hold = {
  target: string;
  reached: () => void;
  released: Promise<void>;
  heldAt: string[];
};
const holds = vi.hoisted(() => ({
  /** 있으면 그 폴더에서 뜬 Postgres의 트리를 받는다. */
  launched: undefined as
    | {
        dataDir: string;
        tree: (tree: LaunchedTree) => void;
      }
    | undefined,
  /** 있으면 그 폴더에서는 Postgres 대신 이 글을 로그에 남기고 실패하는 프로그램이 뜬다. */
  refusing: undefined as { dataDir: string; log: string } | undefined,
  /** 있으면 실행기를 쓸 수 없다는 답. */
  noSupervisor: undefined as Error | undefined,
  /** 있으면 그 뒤 뜬 Postgres의 정지에 제품이 준 유예 대신 쓸 짧은 유예. */
  graceMs: undefined as number | undefined,
  /** 있으면 제품이 준 상한 대신 앞 Postgres가 놓기를 기다릴 짧은 상한. */
  earlierLimitMs: undefined as number | undefined,
  /** 있으면 다음 기다림 한 번은 제품이 준 시계 대신 이 시계로 앞 Postgres가 놓기를 기다린다. */
  earlierClock: undefined as Clock | undefined,
  /** `dataDir`의 시작에, 제품이 통로를 주지 않았으면 대신 물려줄 쓰는 쪽. */
  given: undefined as { dataDir: string; held: number } | undefined,
  stop: undefined as Hold | undefined,
  remove: undefined as Hold | undefined,
  /** 있으면 그 폴더의 Postgres를 맡은 실행기가 `gone`에 끝을 알리지 않고 끝난 것으로 보인다. */
  lost: undefined as { dataDir: string; gone: Promise<void> } | undefined,
  /** 있으면 그 뒤 그 폴더에서 뜬 Postgres의 다음 정지 한 번은 끝난 뒤 `stop`으로 실패한다. */
  unknownEnd: undefined as
    { dataDir: string; stop: Error; told: boolean } | undefined,
}));
vi.mock("pg", async (original) =>
  (await import("./pool-closing-support.ts")).reportingPoolClose(
    await original()
  )
);
vi.mock("@babojubot/process", async (original) => {
  const real = await original<typeof import("@babojubot/process")>();
  const ensureSupervisor: typeof real.ensureSupervisor = async (clock) => {
    if (holds.noSupervisor) throw holds.noSupervisor;
    await real.ensureSupervisor(clock);
  };
  const launchTree = (options: TreeLaunch) => {
    const { stop: hold, graceMs, given: witness, lost, unknownEnd } = holds;
    const args = options.args ?? [];
    const dataDir = args[args.indexOf("-D") + 1];
    if (!options.interruptFirst || dataDir === undefined)
      return real.launchTree(options);
    if (holds.refusing?.dataDir === dataDir)
      return real.launchTree({
        ...options,
        command: [process.execPath],
        args: [
          "-e",
          "process.exitCode = 1; process.stderr.write(process.argv[1]);",
          holds.refusing.log,
        ],
      });
    const tree = real.launchTree(
      witness?.dataDir === dataDir && options.heldUntilStop === undefined
        ? { ...options, stdio: [witness.held, "ignore", "ignore"] }
        : options
    );
    if (holds.launched?.dataDir === dataDir) holds.launched.tree(tree);
    const stop: typeof tree.stop = async (given) => {
      // port를 다시 고르느라 이미 끝난 것은 붙들지 않는다.
      const running =
        (await Promise.race([tree.exited, Promise.resolve()])) === undefined;
      if (hold?.target === dataDir && running) {
        hold.heldAt.push(dataDir);
        hold.reached();
        await hold.released;
      }
      await tree.stop(graceMs === undefined ? given : { ...given, graceMs });
      if (unknownEnd?.dataDir !== dataDir || unknownEnd.told) return;
      unknownEnd.told = true;
      throw unknownEnd.stop;
    };
    const exited =
      lost?.dataDir === dataDir
        ? Promise.race([
            tree.exited,
            lost.gone.then(() => ({ code: null, signal: null })),
          ])
        : tree.exited;
    return { ...tree, exited, stop };
  };
  return { ...real, ensureSupervisor, launchTree };
});
/** 남이 쥔 공유 메모리를 본 Postgres 18의 거절(`sysv_shmem.c`의 `PGSharedMemoryCreate`). */
const sharedMemoryInUse = (dataDir: string) =>
  `2026-01-01 00:00:00.000 UTC [4242] FATAL:  pre-existing shared memory block (key 5432001, ID 7) is still in use
2026-01-01 00:00:00.000 UTC [4242] HINT:  Terminate any old server processes associated with data directory "${dataDir}".
`;
/** 제품이 놓였는지 볼 때마다 본 폴더와 기다릴 상한. */
const seen = vi.hoisted(() => ({
  looks: [] as { dataDir: string; limitMs: number }[],
  /** 볼 때마다 부른다. */
  onLook: undefined as
    ((look: { dataDir: string; limitMs: number }) => void) | undefined,
}));
vi.mock("./cluster-use.ts", async (original) => {
  const real = await original<typeof import("./cluster-use.ts")>();
  const lookedAtUse: typeof real.awaitClusterUse = (
    dataDir,
    limitMs,
    clock
  ) => {
    const { earlierLimitMs = limitMs } = holds;
    seen.looks.push({ dataDir, limitMs });
    seen.onLook?.({ dataDir, limitMs });
    const waitClock = limitMs > 0 ? holds.earlierClock : undefined;
    if (waitClock) holds.earlierClock = undefined;
    return real.awaitClusterUse(
      dataDir,
      Math.min(limitMs, earlierLimitMs),
      waitClock ?? clock
    );
  };
  return { ...real, awaitClusterUse: lookedAtUse };
});
/** 그 폴더를 볼 때마다 준 상한. */
const limitsGivenTo = (dataDir: string) =>
  seen.looks
    .filter((look) => look.dataDir === dataDir)
    .map((look) => look.limitMs);
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const rm: typeof real.rm = async (target, options) => {
    const hold =
      holds.remove && String(target) === holds.remove.target
        ? holds.remove
        : undefined;
    if (hold) {
      holds.remove = undefined;
      hold.heldAt.push(String(target));
      hold.reached();
    }
    await hold?.released;
    return real.rm(target, options);
  };
  return { ...real, rm, default: { ...real, rm } };
});

const owner = testFolders({ tier: "process" });
const { askServer, startedAt, spawnDatabaseHolder, holdDatabase } =
  databaseChildren(owner);

/** 시험용 파일·폴더·포트를 만들고 읽고 목록을 내는 실제 일. */
const fixture = <T>(work: () => T | Promise<T>): Promise<T> =>
  owner.step("CLIENT_FIXTURE_IO", async () => work());
/** 맡은 cluster의 끝을 보거나 정지하는 실제 일. */
const status = <T>(work: () => T | Promise<T>): Promise<T> =>
  owner.step("POSTGRES_STATUS", async () => work());
/** `release`는 여러 번 불러도 된다. 소유자 gate는 정리 첫 단계에서 열리므로 시험이 실패해도 풀린다. */
function holdNext(step: "stop" | "remove", target: string) {
  const reached = owner.signal();
  const released = owner.gate();
  const heldAt: string[] = [];
  holds[step] = {
    target,
    reached: reached.fire,
    released: released.wait(neverAborted),
    heldAt,
  };
  owner.atClose(() => {
    holds[step] = undefined;
  });
  return { reached: reached.arrived, release: released.open, heldAt };
}

describe("embedded Postgres lifetime", () => {
  // 정리 시한이 지나면 서버가 DB를 닫다 어디서 멈췄는지 알린다(apps/server/src/shutdown.ts). 단계마다 그 단계를 붙잡아 둔 동안 알리는 단계를 본다.
  // 이벤트 루프 차례마다 표본으로 읽으면 짧은 단계는 놓치고, 본 단계가 그 단계에서 본 것인지도 모른다.
  it("reports what closing is doing, from the connections to stopping Postgres", async () => {
    const dataDir = await acquireClusterFolder(owner);
    const stop = holdNext("stop", dataDir);
    const handle = await acquireEmbeddedDatabase(owner, {
      dataDir,
      persistent: false,
    });
    const remove = holdNext("remove", dataDir);
    // 닫기는 이 시험의 대상이라 소유자의 `end`로 한 번만 한다.
    // 연결 하나를 트랜잭션으로 빌려 둔다. 놓을 때까지 연결 닫기(pool.end)는 끝나지 않는다. 트랜잭션도 소유자가 얻는다(그 끝을 정리가 확인한다).
    const given = owner.gate();
    const connectionBorrowed = owner.signal();
    expect(handle.progress()).toBe("open");
    const borrowed = owner.acquire(
      () =>
        handle.db.transaction(async () => {
          connectionBorrowed.fire();
          await given.wait(neverAborted);
        }),
      "ends by itself",
      "the borrowing transaction"
    );
    await owner.wait(connectionBorrowed.arrived, "CONNECTION_BORROWED", {
      unless: borrowed,
    });
    const connections = connectionsClosing(owner, handle);
    const closed = awaitedLater(owner.end(handle));
    const closing = owner.observe(closed, "the database closing");
    await owner.wait(connections, "CLIENT_CLOSING_CONNECTIONS", {
      unless: closing,
    });
    expect(handle.progress()).toBe("closing connections");
    given.open();
    await owner.within(borrowed, "BORROW_TRANSACTION");
    await owner.wait(stop.reached, "STOP_ENTERED", { unless: closing });
    expect(handle.progress()).toBe("stopping Postgres");
    expect(stop.heldAt).toEqual([dataDir]);
    stop.release();
    await owner.wait(remove.reached, "REMOVE_ENTERED", { unless: closing });
    expect(handle.progress()).toBe("removing its temporary folder");
    expect(remove.heldAt).toEqual([dataDir]);
    remove.release();
    await closed;
    expect(handle.progress()).toBe("closed");
  });

  it.each([
    { kind: "a temporary", persistent: false, setting: "off" },
    { kind: "a persistent", persistent: true, setting: "on" },
  ])(
    "turns durable disk writes $setting in $kind cluster",
    async ({ persistent, setting }) => {
      const dataDir = await acquireClusterFolder(owner);
      const handle = await acquireEmbeddedDatabase(owner, {
        dataDir,
        persistent,
      });
      const { rows } = await askServer(handle.url, (client) =>
        client.query<{ name: string; setting: string }>(
          "select name, setting from pg_settings where name in ('fsync', 'synchronous_commit', 'full_page_writes') order by name"
        )
      );
      expect(rows).toEqual([
        { name: "fsync", setting },
        { name: "full_page_writes", setting },
        { name: "synchronous_commit", setting },
      ]);
    }
  );

  // 정지를 청하지 않았는데 끝난 것은 종료 코드가 0이어도 알린다.
  it.each([
    { by: "killLeader", exit: { code: null, signal: "SIGKILL" } },
    { by: "interrupt", exit: { code: 0, signal: null } },
  ] as const)(
    "closes and removes a non-persistent dataDir after Postgres ended with $exit though nobody asked for its stop",
    async ({ by, exit }) => {
      const cluster = await clusterFolder();
      const { dataDir } = cluster;
      let launched: LaunchedTree | undefined;
      holds.launched = { dataDir, tree: (made) => (launched = made) };
      owner.atClose(() => {
        holds.launched = undefined;
      });
      const handle = await acquireEmbeddedDatabase(owner, {
        dataDir,
        persistent: false,
      });
      const warned = watchDiagnostics(owner, "error");
      const tree = present(launched, "the tree of the started Postgres");
      tree[by]();
      expect(
        await owner.wait(
          owner.observe(tree.exited, "Postgres's end"),
          "POSTGRES_ENDED"
        )
      ).toEqual(exit);
      // 실행기는 이 프로세스가 정지를 청할 때까지 폴더를 함께 쥔다. 처음 청하는 것은 아래의 닫기다.
      expect(await status(cluster.look)).toEqual({ state: "held" });

      await owner.end(handle);
      expect(await fixture(() => entryState(dataDir))).toBe("absent");
      // 도는 중에 끝난 것은 한 번만 알린다. 다시 켜지 않는다.
      expect(
        warned.seen().filter(({ event }) => event === "db.postgres-ended")
      ).toEqual([
        {
          event: "db.postgres-ended",
          fields: { dataDir, ...exit },
        },
      ]);
    }
  );

  // 실행기가 없으면 켤 수 없다. 까닭은 실행기의 실패 그대로이고, 폴더도 주인 기록도 만들지 않는다.
  it("refuses to start without the supervisor before it touches the folder", async () => {
    const root = await owner.within(
      owner.make("babojubot-unsupervised-"),
      "CLIENT_FIXTURE_IO"
    );
    const refused = new Error("no supervisor");
    holds.noSupervisor = refused;
    owner.atClose(() => {
      holds.noSupervisor = undefined;
    });
    expect(
      await acquireEmbeddedDatabase(
        owner,
        { dataDir: path.join(root, "data"), persistent: true },
        { refused: true }
      )
    ).toBe(refused);
    expect(await fixture(() => fs.readdirSync(root))).toEqual([]);
  });

  it("makes no temporary folder, owner record or owner connection without the supervisor", async () => {
    const root = await owner.within(
      owner.make("babojubot-unsupervised-"),
      "CLIENT_FIXTURE_IO"
    );
    owner.restore(() => {
      vi.unstubAllEnvs();
    }, "restoring the environment");
    // 주인 연결의 소켓 폴더도 이 가운데 하나 아래에 생긴다.
    for (const name of ["TMPDIR", "TEMP", "TMP", "XDG_RUNTIME_DIR"])
      vi.stubEnv(name, root);
    const refused = new Error("no supervisor");
    holds.noSupervisor = refused;
    owner.atClose(() => {
      holds.noSupervisor = undefined;
    });
    expect(
      await owner.rejection(
        owner.acquire(
          () => ephemeralCluster(realClock),
          { removeFolders: ({ dataDir }) => [dataDir, ownerDir(dataDir)] },
          "a temporary cluster that should be refused"
        ),
        "CLUSTER_FOLDER"
      )
    ).toBe(refused);
    expect(await fixture(() => fs.readdirSync(root))).toEqual([]);
  });

  // 임시 cluster는 멈출 때 폴더째 지운다. 이미 있는 cluster를 그렇게 열면 남의 데이터를 지운다.
  it("refuses a temporary start in a folder that already has a cluster, and leaves that cluster to its next owner", async () => {
    const { dataDir } = await clusterFolder();
    const kept = await acquireEmbeddedDatabase(owner, {
      dataDir,
      persistent: true,
    });
    await askServer(kept.url, (client) =>
      client.query("create table kept (value int); insert into kept values (7)")
    );
    await owner.end(kept);
    expect(
      await acquireEmbeddedDatabase(
        owner,
        { dataDir, persistent: false },
        { refused: true }
      )
    ).toEqual(
      failureOf(EmbeddedPostgresFailure, {
        detail: {
          code: "EMBEDDED_INIT_TARGET_CONFLICT",
          phase: "prepare",
          target: "nonempty",
          stage: "not-created",
        },
      })
    );
    const again = await acquireEmbeddedDatabase(owner, {
      dataDir,
      persistent: true,
    });
    const { rows } = await askServer(again.url, (client) =>
      client.query<{ value: number }>("select value from kept")
    );
    expect(rows).toEqual([{ value: 7 }]);
  });

  // 실행기를 잃으면 대표의 끝을 듣지 못한다. Postgres가 끝났다고도, 강제로 끝났다고도 말할 수 없다.
  it.each([{ when: "while the database is open" }, { when: "during a close" }])(
    "says that it does not know whether Postgres runs once its supervisor is gone $when",
    async ({ when }) => {
      const { dataDir } = await clusterFolder();
      const gone = owner.gate();
      holds.lost = { dataDir, gone: gone.wait(neverAborted) };
      owner.atClose(() => {
        holds.lost = undefined;
      });
      const stop = holdNext("stop", dataDir);
      const handle = await acquireEmbeddedDatabase(owner, {
        dataDir,
        persistent: true,
      });
      const logged = watchDiagnostics(owner, "error", "warn");
      const lose = async () => {
        gone.open();
        await present(holds.lost, "the lost supervisor").gone;
      };
      if (when === "while the database is open") await lose();
      const closed = awaitedLater(owner.end(handle));
      const closing = owner.observe(closed, "the database closing");
      if (when === "during a close") {
        await owner.wait(stop.reached, "STOP_ENTERED", { unless: closing });
        await lose();
      }
      stop.release();
      await closed;
      expect(logged.seen()).toEqual([
        { event: "db.postgres-end-unknown", fields: { dataDir } },
      ]);
    }
  );

  // 실행기가 끝을 확인하지 못했다. 아무도 폴더를 쥐지 않는 것은 그 실행이 끝났다는 확인이 아니므로 주인 자격을 내려놓지 않는다.
  it("keeps its folder owned when the supervisor could not confirm the end, even though nothing holds the folder", async () => {
    // 놓지 않은 주인 연결의 자리는 이 시험의 폴더와 함께 지운다.
    const root = await owner.within(
      owner.make("babojubot-kept-"),
      "CLIENT_FIXTURE_IO"
    );
    owner.restore(() => {
      vi.unstubAllEnvs();
    }, "restoring the environment");
    vi.stubEnv("TMPDIR", root);
    vi.stubEnv("XDG_RUNTIME_DIR", "");
    const { dataDir } = await clusterFolder();
    const options = { dataDir, persistent: true };
    const stop = new Error("injected: the stop failed");
    holds.unknownEnd = { dataDir, stop, told: false };
    owner.atClose(() => {
      holds.unknownEnd = undefined;
    });
    const cluster = await acquireEmbeddedCluster(owner, options, {
      failedStop: "judged",
    });
    await expect(owner.end(cluster)).rejects.toEqual(
      failureOf(EmbeddedPostgresFailure, {
        detail: {
          code: "EMBEDDED_END_UNCONFIRMED",
          why: "supervisor-unconfirmed",
        },
        cause: sameAs(stop),
      })
    );
    const refusal = await acquireEmbeddedCluster(owner, options, {
      refused: true,
    });
    expect(await embeddedFailure(Promise.reject(refusal))).toEqual({
      code: "EMBEDDED_IN_USE",
      ownerPid: process.pid,
    });
  });

  // 복제 연결 하나가 정상 종료를 막는다. 유예가 지나면 강제로 끝내고 알리며, 다음 시작이 기록으로 복구한다.
  it("ends Postgres by force once its grace is over, and the next start recovers its data", async () => {
    const { dataDir } = await clusterFolder();
    const options = { dataDir, persistent: true };
    holds.graceMs = 1_000;
    owner.atClose(() => {
      holds.graceMs = undefined;
    });
    const handle = await acquireEmbeddedDatabase(owner, options);
    await askServer(handle.url, (client) =>
      client.query("create table kept (value int); insert into kept values (7)")
    );
    await holdFastStop(owner, handle.url);
    const warned = watchDiagnostics(owner, "warn");
    await owner.end(handle);
    expect(warned.seen().map(({ event }) => event)).toEqual([
      "db.postgres-stop-forced",
    ]);

    const again = await acquireEmbeddedDatabase(owner, options);
    const { rows } = await askServer(again.url, (client) =>
      client.query<{ value: number }>("select value from kept")
    );
    expect(rows).toEqual([{ value: 7 }]);
    await owner.end(again);
  });

  // 끝을 알릴 통로를 만들 수 없는 컴퓨터에서도 뜬다. 다만 정지한 뒤 모두 끝났는지 알 수 없으므로 폴더를 남긴다.
  it(
    "starts without a way to see its end, and then leaves its folder when it stops",
    needs("fifo"),
    async () => {
      const root = await owner.within(
        owner.make("babojubot-unwatched-"),
        "CLIENT_FIXTURE_IO"
      );
      const dataDir = path.join(root, "data");
      // 제품의 통로가 없으므로, 이 시험의 통로를 Postgres에 물려주어 폴더를 놓았는지 본다.
      const witness = path.join(root, "witness");
      await fixture(async () => {
        fs.mkdirSync(dataDir);
        fs.mkdirSync(ownerDir(witness));
        await prepareClusterUse(witness, realClock);
      });
      const written = await owner.within(
        owner.acquire(
          async () => ({
            held: present(await holdClusterUse(witness), "the writing end"),
          }),
          async ({ held }) => fs.closeSync(held),
          "the writing end given to Postgres"
        ),
        "CLIENT_FIXTURE_IO"
      );
      holds.given = { dataDir, held: written.held };
      owner.atClose(() => {
        holds.given = undefined;
      });
      const warned = watchDiagnostics(owner, "error");
      owner.restore(() => {
        vi.unstubAllEnvs();
      }, "restoring the environment");
      // 프로그램이 하나도 없는 폴더다.
      vi.stubEnv("PATH", dataDir);
      const options = { dataDir, persistent: false };
      let cluster: EmbeddedCluster | undefined;
      const owned = await acquireEmbeddedCluster(owner, options, {
        failedStop: "judged",
        start: async () =>
          (cluster = await startEmbeddedCluster(options, realClock)),
      });
      await owner.end(written);
      expect(
        await status(() => awaitClusterUse(witness, 0, realClock))
      ).toMatchObject({
        state: "held",
      });
      const left = { code: "EMBEDDED_END_UNCONFIRMED", why: "no-evidence" };
      expect(
        await embeddedFailure(present(cluster, "the started cluster").stop())
      ).toEqual(left);
      expect(
        await fixture(() => [
          entryState(dataDir),
          entryState(`${dataDir}.owner`),
        ])
      ).toEqual(["present", "present"]);
      expect(warned.seen()).toEqual([
        {
          event: "db.cluster-use-unwatched",
          fields: { dataDir },
          cause: "ENOENT",
        },
      ]);
      // 모두 끝난 것을 이 시험이 따로 본 뒤 아무도 쥐지 않은 통로를 두어, 정리가 폴더가 놓인 것을 보게 한다. 정지는 다시 하지 않고 같은 답을 준다.
      expect(
        await status(() =>
          awaitClusterUse(witness, clusterReleaseMs, realClock)
        )
      ).toEqual({ state: "released" });
      vi.unstubAllEnvs();
      await fixture(() => prepareClusterUse(dataDir, realClock));
      expect(await embeddedFailure(owner.end(owned))).toEqual(left);
    }
  );

  it("lets the process exit promptly when Postgres fails to start", async () => {
    // PG_VERSION이 있어 initdb를 건너뛰지만 cluster가 아니므로 postgres가 바로 끝난다.
    const dataDir = await acquireClusterFolder(owner);
    await fixture(() => fsp.writeFile(path.join(dataDir, "PG_VERSION"), "0\n"));
    const clientModule = fileURLToPath(new URL("./client.ts", import.meta.url));
    const embeddedModule = fileURLToPath(
      new URL("./embedded.ts", import.meta.url)
    );
    const script = `
      const { openDatabase } = await import(${JSON.stringify(clientModule)});
      const { realClock } = await import("@babojubot/process");
      const { EmbeddedPostgresFailure } = await import(${JSON.stringify(embeddedModule)});
      await openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true }, clock: realClock })
        .then(
          () => console.log(JSON.stringify({ opened: true })),
          (error) => {
            if (!(error instanceof EmbeddedPostgresFailure)) throw error;
            console.log(JSON.stringify(error.detail));
          }
        );
    `;
    const child = owner.ownChild(() =>
      spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: ["ignore", "pipe", "inherit"],
      })
    );
    const exitObs = owner.observe(exitOf(child), "the child's exit");
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    // `exit` 때 출력은 아직 열려 있을 수 있어 출력의 끝은 따로 기다린 뒤 읽는다.
    const outputEnded = owner.observe(
      finished(child.stdout),
      "the child's output ending"
    );
    // 시작에 실패한 뒤 프로세스를 붙잡는 것이 없어 스스로(신호 없이 0으로) 끝난다. 붙잡혔다면 이 기다림이 실패한다.
    // embedded-postgres가 등록하던 exit-hook은 pnpm 패치(patches/embedded-postgres@18.6.0-beta.19.patch)가 지운다. 걸린 시간은 재지 않는다.
    expect(await owner.wait(exitObs, "CLIENT_CHILD_EXIT")).toEqual({
      code: 0,
      signal: null,
    });
    await owner.wait(outputEnded, "CLIENT_CHILD_OUTPUT_END");

    // 왜 끝났는지와 Postgres가 남긴 로그의 끝은 구조 필드로 본다.
    expect(JSON.parse(output)).toMatchObject({
      code: "EMBEDDED_EXITED_BEFORE_READY",
      logTail: expect.stringMatching(/[^]/),
    });
  });

  // 종료 신호와 종료 순서는 프로그램이 정한다. DB를 불러오거나 열기만 해도 신호를 가로채 먼저 끝내면
  // 서버가 정리하는 동안 DB가 사라진다(외부 DB여도 프로세스가 바로 끝난다).
  it("leaves stop signals to the program that imports it and opens a database", async () => {
    const dataDir = await acquireClusterFolder(owner);
    const clientModule = fileURLToPath(new URL("./client.ts", import.meta.url));
    const script = `
      const events = ["SIGINT", "SIGTERM", "SIGHUP", "beforeExit", "message"];
      const count = () => Object.fromEntries(events.map((e) => [e, process.listenerCount(e)]));
      const { openDatabase } = await import(${JSON.stringify(clientModule)});
      const { realClock } = await import("@babojubot/process");
      const imported = count();
      const handle = await openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: false }, clock: realClock });
      const opened = count();
      console.log("started");
      await handle.close();
      console.log(JSON.stringify({ imported, opened }));
    `;
    const child = owner.ownChild(() =>
      spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: ["ignore", "pipe", "inherit"],
      })
    );
    const exitObs = owner.observe(exitOf(child), "the child's exit");
    const outputEnded = owner.observe(
      finished(child.stdout),
      "the child's output ending"
    );
    const lines = lineReader(owner, child);
    expect(
      await lines.next("CLIENT_CHILD_READY", { cap: stageTierMs.boot })
    ).toBe("started");
    const finalLine = await lines.next("CLIENT_CHILD_LINE");
    expect(await owner.wait(exitObs, "CLIENT_CHILD_EXIT")).toEqual({
      code: 0,
      signal: null,
    });
    await owner.wait(outputEnded, "CLIENT_CHILD_OUTPUT_END");
    const none = {
      SIGINT: 0,
      SIGTERM: 0,
      SIGHUP: 0,
      beforeExit: 0,
      message: 0,
    };
    expect(JSON.parse(finalLine)).toEqual({ imported: none, opened: none });
  });
});

// 서버가 정리 없이 끝나면 Postgres도 스스로 끝난다(sudden-end.test.ts). 다음 시작은 아직 폴더를 쥔 것을 기다릴 뿐 끄지 않는다.
describe("a Postgres left by a killed process", () => {
  it("is left alone while the process that opened it still runs", async () => {
    const { dataDir } = await clusterFolder();
    const { child, line: url } = await holdDatabase(`
      const handle = await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true }, clock: realClock });
      console.log(handle.url);
    `);
    const running = await startedAt(url);
    const refusal = await acquireEmbeddedDatabase(
      owner,
      { dataDir, persistent: true },
      { refused: true }
    );
    expect(await embeddedFailure(Promise.reject(refusal))).toEqual({
      code: "EMBEDDED_IN_USE",
      ownerPid: child.pid,
    });
    expect(await startedAt(url)).toBe(running);
  });

  // 자식이 Postgres를 띄운 뒤 준비 줄 전에 죽어도 정리는 그 Postgres가 폴더를 놓은 것을 본 뒤에 지운다.
  it("waits until the Postgres of a child that died before its ready line let go of its folder", async () => {
    const dataDir = await acquireClusterFolder(owner);
    const rounds = testedRoundsOn(owner, realClock, "process");
    const cluster = ownCluster(rounds.owner, dataDir);
    const { child, lines } = spawnDatabaseHolder(`
      await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true }, clock: realClock });
      process.send("opened");
    `);
    const opened = owner.signal();
    child.once("message", opened.fire);
    await owner.wait(opened.arrived, "CLIENT_CHILD_READY", {
      cap: stageTierMs.boot,
      unless: owner.observe(exitOf(child), "the child's exit"),
    });
    child.kill("SIGKILL");
    const failure = await lines.next("CLIENT_CHILD_LINE").then(
      () => {
        throw new TestEvidenceFailure({
          code: "EXPECTED_FAILURE",
          what: "the child killed before its ready line",
        });
      },
      (error: unknown) => error
    );
    expect(failure).toEqual(
      failureOf(ChildEndedBeforeLine, { code: null, signal: "SIGKILL" })
    );
    expect(await rounds.settle()).toEqual([]);
    expect(await status(cluster.look)).toEqual({ state: "released" });
  });

  // 주인이 살아 있는지는 기록한 번호가 아니라 주인이 쥔 연결로 본다. 기록한 번호의 프로그램이 돌아도 연결이 없으면 주인이 죽은 것이다.
  // 주인 기록과 연결은 제품이 만든다: 손으로 쓴 기록이면 해석기가 그 기록을 버려도 같은 결과라 인과를 보지 못한다.
  it("takes over a folder whose recorded owner no longer holds its connection, even when its process id belongs to a running program", async () => {
    const { dataDir } = await clusterFolder();
    const { child: holder } = await holdDatabase(`
      await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true }, clock: realClock });
      console.log("ready");
    `);
    const owners = `${dataDir}.owner`;
    // 그 폴더에는 쥔 것을 보는 통로도 있다.
    const generation = only(
      await fixture(() =>
        fs.readdirSync(owners).filter((name) => name !== "alive")
      ),
      "the owner record"
    );
    const recordFile = path.join(owners, generation);
    const record = await fixture(() =>
      readJson(fs.readFileSync(recordFile, "utf8"), isJsonObject, recordFile)
    );
    expect(record).toEqual({
      pid: holder.pid,
      persistent: true,
      handle: expect.any(String),
    });

    // 주인이 죽어 연결이 닫히고, 기록한 번호는 다른 프로그램에 다시 주어졌다(번호 재사용은 OS가 정해 시험이 일으킬 수 없어, 같은
    // 기록의 번호만 지금 도는 무관한 프로그램의 번호로 바꾼다). 주인 연결의 자리는 제품이 쓴 그대로다.
    await owner.end(holder);
    const unrelated = await unrelatedProgram(owner);
    await fixture(() => {
      fs.writeFileSync(
        recordFile,
        JSON.stringify({ ...record, pid: unrelated.pid })
      );
    });
    const handle = await acquireEmbeddedDatabase(owner, {
      dataDir,
      persistent: true,
    });
    const { rows } = await owner.step("DATABASE_QUERY", async () =>
      handle.db.execute(sql`select 1 as one`)
    );
    expect(rows).toEqual([{ one: 1 }]);
    await owner.end(handle);
    await unrelated.answers();
  });

  // 주인 연결의 소켓 경로는 OS 한도(Linux 107, macOS 103) 안이어야 한다. 임시 폴더를 깊게 바꿔도(boot-check처럼) 이 사용자 전용
  // 폴더로 옮겨 시작한다. Windows는 named pipe라 경로 한도가 없다.
  it(
    "keeps its owner connection under the socket path limit when the temporary folder has a long path",
    needs("file-path-socket"),
    async () => {
      const dataDir = await acquireClusterFolder(owner);
      const long = await owner.within(
        owner.make(`babojubot-long-${"x".repeat(90)}-`),
        "CLIENT_FIXTURE_IO"
      );
      owner.own(async () => {
        vi.unstubAllEnvs();
      }, "restoring the environment");
      vi.stubEnv("TMPDIR", long);
      vi.stubEnv("XDG_RUNTIME_DIR", "");
      const handle = await acquireEmbeddedDatabase(owner, {
        dataDir,
        persistent: true,
      });
      const { rows } = await owner.step("DATABASE_QUERY", async () =>
        handle.db.execute(sql`select 1 as one`)
      );
      expect(rows).toEqual([{ one: 1 }]);
      await owner.end(handle);
    }
  );

  // 잠금 파일의 번호가 무관한 프로그램을 가리킬 수 있다(번호 재사용). 그 프로그램을 멈추지 않고 Postgres의 거절을 알린다.
  it("does not stop the running program its lock file names, and refuses to start", async () => {
    const cluster = await clusterFolder();
    const { dataDir } = cluster;
    const options = { dataDir, persistent: true };
    await owner.end(await acquireEmbeddedDatabase(owner, options));
    const unrelated = await unrelatedProgram(owner);
    const port = await fixture(() => candidatePort());
    await fixture(() => cluster.leaveLock({ pid: unrelated.pid, port }));
    const refusal = await acquireEmbeddedDatabase(owner, options, {
      refused: true,
    });
    expect(await embeddedFailure(Promise.reject(refusal))).toEqual({
      code: "EMBEDDED_POSTGRES_UNKNOWN",
      obstruction: "lock",
    });
    await unrelated.answers();
  });

  it(
    "is awaited, and the start refused when something still holds the folder",
    needs("fifo"),
    async () => {
      const { dataDir } = await clusterFolder();
      const options = { dataDir, persistent: true };
      await owner.end(await acquireEmbeddedDatabase(owner, options));
      const holding = await holdingEnd(dataDir);
      seen.looks = [];
      holds.earlierLimitMs = 100;
      owner.atClose(() => {
        holds.earlierLimitMs = undefined;
      });
      const refusal = await owner.rejection(
        owner.acquire(
          () => openDatabase({ embedded: options, clock: realClock }),
          (opened) => opened.close(),
          "a database that must be refused",
          { cap: stageTierMs.boot }
        ),
        "EMBEDDED_START"
      );
      expect(await embeddedFailure(Promise.reject(refusal))).toEqual({
        code: "EMBEDDED_POSTGRES_UNCONFIRMED",
        why: "held",
      });
      expect(limitsGivenTo(dataDir)).toEqual([0, earlierReleaseMs]);
      await owner.end(holding);
      await owner.end(await acquireEmbeddedDatabase(owner, options));
    }
  );

  // Postgres의 프로세스가 모두 끝나도 실행기가 대표를 거두기 전에는 그 번호가 남아 새 Postgres가 거절한다. 그동안은 놓인 것이 아니다.
  it(
    "is still seen to hold its folder until the supervisor has ended its tree, so the next start waits and then keeps the data",
    needs("fifo"),
    async () => {
      const cluster = await clusterFolder();
      const { dataDir } = cluster;
      const options = { dataDir, persistent: true };
      const late = await lateServerEnd(owner);
      const { child: server, line: url } = await holdDatabase(`
        const { prepareSupervisor } = await import("@babojubot/process");
        await prepareSupervisor({ clock: realClock, file: ${JSON.stringify(late.file)} });
        const handle = await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true }, clock: realClock });
        console.log(handle.url);
      `);
      // 잠금 파일의 첫 줄은 대표의 번호다(PostgreSQL `miscinit.c`의 `CreateLockFile`).
      const lock = await fixture(() =>
        fs.readFileSync(path.join(dataDir, "postmaster.pid"), "utf8")
      );
      const leader = Number.parseInt(lock, 10);
      const { rows: programs } = await askServer(url, async (client) => {
        await client.query(
          "create table kept (value int); insert into kept values (7)"
        );
        return client.query<{ pid: number }>(
          "select pid from pg_stat_activity where pid <> pg_backend_pid()"
        );
      });
      await late.endLeader();
      await owner.end(server);
      await programsEnded(owner, {
        leader,
        others: programs.map(({ pid }) => pid),
      });

      // 앞의 것을 기다리는 시한은 시험이 움직인다: 쥐고 있는 동안에는 지나지 않는다.
      const clock = manualClock();
      holds.earlierClock = clock;
      const waits = owner.signal();
      seen.onLook = (look) => {
        if (look.dataDir === dataDir && look.limitMs > 0) waits.fire();
      };
      owner.atClose(() => {
        holds.earlierClock = undefined;
        seen.onLook = undefined;
      });
      const opened = awaitedLater(acquireEmbeddedDatabase(owner, options));
      await owner.wait(waits.arrived, "EARLIER_RELEASE_AWAITED", {
        unless: owner.observe(opened, "the next start"),
      });
      await owner.step("EARLIER_RELEASE_AWAITED", () =>
        clock.whenOnlyScheduled(10)
      );
      expect(await status(cluster.look)).toEqual({ state: "held" });
      late.tellServerEnd();
      await status(cluster.released);
      clock.advance(10);
      const again = await opened;
      const { rows } = await askServer(again.url, (client) =>
        client.query<{ value: number }>("select value from kept")
      );
      expect(rows).toEqual([{ value: 7 }]);
      await owner.end(again);
    }
  );

  // 잠금 파일이 없는 것은 그 폴더를 쥔 Postgres가 없다는 증거가 아니다. 새 통로를 두면 그 Postgres는 쥐지 않아 놓은 것으로 보인다.
  it(
    "gives no new pipe to a folder that already has a database but no way to see who holds it",
    needs("fifo"),
    async () => {
      const cluster = await clusterFolder();
      const options = { dataDir: cluster.dataDir, persistent: true };
      await owner.end(await acquireEmbeddedDatabase(owner, options));
      const pipe = path.join(ownerDir(cluster.dataDir), "alive");
      await fixture(() => fs.rmSync(pipe));
      const readLog = () =>
        fixture(() =>
          fs.readFileSync(path.join(cluster.dataDir, logName), "utf8")
        );
      const earlierLog = await readLog();
      const handle = await acquireEmbeddedDatabase(owner, options);
      expect(await fixture(() => entryState(pipe))).toBe("absent");
      // 볼 수 없는 Postgres가 아직 쓰는 로그일 수 있어 지우지 않고 뒤에 잇는다.
      const log = await readLog();
      expect(log.slice(0, earlierLog.length)).toBe(earlierLog);
      expect(log.length).toBeGreaterThan(earlierLog.length);
      // 띄운 것의 끝을 본 뒤에는 이 폴더에 도는 Postgres가 없으므로 통로를 다시 둔다.
      await owner.end(handle);
      expect(await status(cluster.look)).toEqual({ state: "released" });
    }
  );

  // 잠금 파일 없이 도는 Postgres는 1분 안에 스스로 끝나 실제 장면은 만들지 않는다. 같은 줄을 남기고 끝나는 프로그램이 대신한다.
  it("tells that the shared memory refused the start", async () => {
    const { dataDir } = await clusterFolder();
    holds.refusing = { dataDir, log: sharedMemoryInUse(dataDir) };
    owner.atClose(() => {
      holds.refusing = undefined;
    });
    const refusal = await acquireEmbeddedDatabase(
      owner,
      { dataDir, persistent: true },
      { refused: true }
    );
    expect(await embeddedFailure(Promise.reject(refusal))).toEqual({
      code: "EMBEDDED_POSTGRES_UNKNOWN",
      obstruction: "shared-memory",
    });
  });

  it.each([
    {
      what: "a file",
      put: (place: string) => fs.writeFileSync(place, "not ours"),
    },
    {
      what: "a link",
      put: (place: string) => {
        fs.writeFileSync(`${place}.target`, "not ours");
        fs.symlinkSync(`${path.basename(place)}.target`, place);
      },
    },
  ])(
    "starts again and again beside $what in the place of the pipe, and leaves it",
    needs("fifo"),
    async ({ put }) => {
      const cluster = await clusterFolder();
      const { dataDir } = cluster;
      const options = { dataDir, persistent: true };
      await owner.end(await acquireEmbeddedDatabase(owner, options));
      const place = pipeOf(dataDir);
      const before = await fixture(() => {
        fs.rmSync(place);
        put(place);
        return fs.lstatSync(place);
      });
      await owner.end(await acquireEmbeddedDatabase(owner, options));
      await owner.end(await acquireEmbeddedDatabase(owner, options));
      expect(await fixture(() => fs.lstatSync(place))).toMatchObject({
        ino: before.ino,
        mode: before.mode,
      });
      expect(await fixture(() => fs.readFileSync(place, "utf8"))).toBe(
        "not ours"
      );
      expect(await status(cluster.look)).toEqual({ state: "no-evidence" });
      // 이 시험이 띄운 Postgres는 모두 끝났다. 정리가 그것을 볼 수 있게 통로를 둔다.
      await fixture(async () => {
        fs.rmSync(place);
        await prepareClusterUse(dataDir, realClock);
      });
    }
  );

  // 거절은 다른 Postgres가 그 폴더를 쓴다는 뜻일 수 있다. 여기서 통로를 다시 두면 그것이 놓은 것으로 보인다.
  it(
    "gives no new pipe to a folder whose lock file refused the start",
    needs("fifo"),
    async () => {
      const cluster = await clusterFolder();
      const { dataDir } = cluster;
      const options = { dataDir, persistent: true };
      await owner.end(await acquireEmbeddedDatabase(owner, options));
      const unrelated = await unrelatedProgram(owner);
      const port = await fixture(() => candidatePort());
      await fixture(() => cluster.leaveLock({ pid: unrelated.pid, port }));
      await fixture(() => fs.rmSync(path.join(ownerDir(dataDir), "alive")));
      const refusal = await acquireEmbeddedDatabase(owner, options, {
        refused: true,
      });
      expect(await embeddedFailure(Promise.reject(refusal))).toEqual({
        code: "EMBEDDED_POSTGRES_UNKNOWN",
        obstruction: "lock",
      });
      expect(await status(cluster.look)).toEqual({ state: "no-evidence" });
      // 이 시험이 띄운 Postgres는 모두 끝났다. 정리가 그것을 볼 수 있게 통로를 되돌린다.
      await fixture(() => prepareClusterUse(dataDir, realClock));
    }
  );

  // 끝을 볼 통로가 없는 임시 cluster다. 도는지 모르므로 까닭을 남기고 둔다.
  it("is left with the reason when nothing tells whether it ended", async () => {
    const clusters = await temporaryClusters();
    const held = await holdDatabase(`
      const options = await db.ephemeralCluster(realClock);
      console.log(options.dataDir);
    `);
    const dataDir = held.line;
    await owner.end(held.child);
    // `PG_VERSION`만 있어 Postgres가 뜬 적이 있을 수 있는 폴더다.
    await fixture(() =>
      fs.writeFileSync(path.join(dataDir, "PG_VERSION"), "0\n")
    );
    const warned = watchDiagnostics(owner, "warn");
    await nextTemporaryCluster();
    expect(warned.seen()).toEqual([
      {
        event: "db.temporary-cluster-kept",
        fields: { dataDir },
        cause: "EMBEDDED_END_UNCONFIRMED",
      },
    ]);
    expect(await fixture(() => entryState(dataDir))).toBe("present");
    await fixture(() => fs.rmSync(path.join(dataDir, "PG_VERSION")));
    expect(await status(clusters.at(dataDir).look)).toEqual({
      state: "never-initialised",
    });
  });

  it("is removed by the next temporary cluster when it was temporary", async () => {
    const clusters = await temporaryClusters();
    const dataDir = await killedTemporary(clusters);
    await nextTemporaryCluster();
    expect(
      await fixture(() => [entryState(dataDir), entryState(`${dataDir}.owner`)])
    ).toEqual(["absent", "absent"]);
  });

  // postmaster가 죽어도 그것이 띄운 프로세스는 남아 폴더를 쓸 수 있다. 이 시험이 그 통로를 대신 쥔다.
  it(
    "is kept while something still holds its folder, and removed once that let go",
    needs("fifo"),
    async () => {
      const clusters = await temporaryClusters();
      const dataDir = await killedTemporary(clusters);
      const holding = await holdingEnd(dataDir);
      seen.looks = [];
      const left = () =>
        fixture(() => [entryState(dataDir), entryState(`${dataDir}.owner`)]);
      await nextTemporaryCluster();
      expect(await left()).toEqual(["present", "present"]);
      // 이 시작이 멈춘 것이 아니라 한 번만 본다: 남은 폴더마다 기다리면 새 시작이 그만큼 늦는다.
      expect(limitsGivenTo(dataDir)).toEqual([0]);

      await owner.end(holding);
      await nextTemporaryCluster();
      expect(await left()).toEqual(["absent", "absent"]);
    }
  );

  // 같은 dataDir에 여러 프로세스가 동시에 시작하면 하나만 쓴다. 죽은 주인의 기록을 여럿이 동시에 넘겨받으려 해도 마찬가지다.
  // 진 쪽은 시작 실패를 정리하며 이긴 쪽의 Postgres를 멈추면 안 된다.
  it("lets only one of several processes starting at once use a data folder, even when they all take it over from a dead owner", async () => {
    const { dataDir } = await clusterFolder();
    // 새 폴더에서 셋이 동시에 cluster를 만들고 켜게 한다. 주인이 하나가 아니면 만들기·켜기를 함께 시도해 부딪힌다.
    const gone = owner.ownChild(() =>
      spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
    );
    const goneExit = owner.observe(exitOf(gone), "the program's exit");
    expect(await owner.wait(goneExit, "CLIENT_CHILD_EXIT")).toEqual({
      code: 0,
      signal: null,
    });
    await recordOwner(dataDir, {
      pid: present(gone.pid, "the pid of the ended program"),
      persistent: true,
      handle: endedOwnerHandle(),
    });
    const clientModule = fileURLToPath(new URL("./client.ts", import.meta.url));
    const embeddedModule = fileURLToPath(
      new URL("./embedded.ts", import.meta.url)
    );
    const script = `
      const db = await import(${JSON.stringify(clientModule)});
      const { realClock } = await import("@babojubot/process");
      const { EmbeddedPostgresFailure } = await import(${JSON.stringify(embeddedModule)});
      const writeLine = (value) => new Promise((resolve) => process.stdout.write(JSON.stringify(value) + "\\n", resolve));
      let handle;
      try {
        handle = await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true }, clock: realClock });
      } catch (error) {
        if (!(error instanceof EmbeddedPostgresFailure)) throw error;
        await writeLine({ failure: error.detail });
        process.exit(0);
      }
      await writeLine({ opened: true });
      process.stdin.once("data", async () => {
        const { rows } = await handle.db.$client.query("select 1 as one");
        await writeLine({ query: rows[0].one });
        await handle.close();
        process.exit(0);
      });
    `;
    const spawned = [0, 1, 2].map(() => {
      const child = owner.ownChild(() =>
        spawn(process.execPath, ["--input-type=module", "-e", script], {
          stdio: ["pipe", "pipe", "inherit"],
        })
      );
      child.stdin.on("error", onlyDisconnect);
      return {
        child,
        exit: owner.observe(exitOf(child), "the child's exit"),
        reader: lineReader(owner, child),
      };
    });
    const started = await Promise.all(
      spawned.map(async (one) => ({
        ...one,
        message: readJson(
          await one.reader.next("CLIENT_CHILD_READY", {
            cap: stageTierMs.boot,
          }),
          isObjectOf({ opened: isMaybe(isOneOf(true)) }),
          "the ready line of the child"
        ),
      }))
    );
    const winner = only(
      started.filter(({ message }) => message.opened === true),
      "the process that uses the folder"
    );
    for (const { message, exit } of started.filter((one) => one !== winner)) {
      expect(message).toEqual({
        failure: { code: "EMBEDDED_IN_USE", ownerPid: winner.child.pid },
      });
      expect(await owner.wait(exit, "CLIENT_CHILD_EXIT")).toEqual({
        code: 0,
        signal: null,
      });
    }

    winner.child.stdin.write("query\n");
    expect(JSON.parse(await winner.reader.next("CLIENT_CHILD_LINE"))).toEqual({
      query: 1,
    });
    expect(await owner.wait(winner.exit, "CLIENT_CHILD_EXIT")).toEqual({
      code: 0,
      signal: null,
    });
  });

  // 끝을 확인한 것은 지울 권한이 아니다. 내용이 있어 거절한 폴더는 누구의 것인지 모르므로 다음 시작도 지우지 않는다.
  it("leaves the content of a temporary folder it refused, at this start and the next", async () => {
    const base = await owner.within(
      owner.make("babojubot-ephemeral-"),
      "CLIENT_FIXTURE_IO"
    );
    owner.restore(() => {
      vi.unstubAllEnvs();
    }, "restoring the environment");
    for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, base);
    const options = await owner.within(
      owner.acquire(
        () => ephemeralCluster(realClock),
        { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
        "a temporary cluster folder",
        { cap: stageTierMs.boot }
      ),
      "CLUSTER_FOLDER"
    );
    // 내용이 있는 폴더에는 initdb를 돌리기 전에 만들기를 거절한다.
    await fixture(() => {
      fs.writeFileSync(path.join(options.dataDir, "unrelated"), "kept");
    });
    const refusal = await acquireEmbeddedCluster(owner, options, {
      refused: true,
    });
    expect(await embeddedFailure(Promise.reject(refusal))).toEqual({
      code: "EMBEDDED_INIT_TARGET_CONFLICT",
      phase: "prepare",
      target: "nonempty",
      stage: "not-created",
    });
    const content = () =>
      fixture(() =>
        fs.readFileSync(path.join(options.dataDir, "unrelated"), "utf8")
      );
    expect(await content()).toBe("kept");
    await owner.within(
      owner.acquire(
        () => ephemeralCluster(realClock),
        { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
        "the next temporary cluster folder",
        { cap: stageTierMs.boot }
      ),
      "CLUSTER_FOLDER"
    );
    expect(await content()).toBe("kept");
  });

  it("removes a temporary owner record left without its folder", async () => {
    const dataDir = path.join(
      os.tmpdir(),
      `babojubot-pg-left-${process.pid}-${Date.now()}`
    );
    const leftover = await owner.within(
      owner.acquire(
        async () => {
          fs.mkdirSync(`${dataDir}.owner`);
          return `${dataDir}.owner`;
        },
        "remove folder",
        "the leftover owner record"
      ),
      "CLIENT_FIXTURE_IO"
    );
    await fixture(() => {
      fs.writeFileSync(
        path.join(leftover, "1"),
        JSON.stringify({ released: true })
      );
    });
    await owner.within(
      owner.acquire(
        () => ephemeralCluster(realClock),
        { removeFolders: ({ dataDir: made }) => [made, `${made}.owner`] },
        "a new temporary cluster folder",
        { cap: stageTierMs.boot }
      ),
      "CLUSTER_FOLDER"
    );
    expect(await fixture(() => entryState(`${dataDir}.owner`))).toBe("absent");
  });

  // tmp는 다른 프로그램도 쓴다. 임시 주인 기록 이름을 한 링크가 tmp 밖 폴더를 가리켜도 그 폴더를 건드리면 안 된다.
  it("does not follow a link named like a temporary owner record", async () => {
    const outside = await owner.within(
      owner.make("babojubot-outside-"),
      "CLIENT_FIXTURE_IO"
    );
    const gone = owner.ownChild(() =>
      spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
    );
    const goneExit = owner.observe(exitOf(gone), "the program's exit");
    expect(await owner.wait(goneExit, "CLIENT_CHILD_EXIT")).toEqual({
      code: 0,
      signal: null,
    });
    await fixture(() => {
      fs.writeFileSync(
        path.join(outside, "1"),
        JSON.stringify({
          pid: gone.pid,
          persistent: false,
          handle: endedOwnerHandle(),
        })
      );
    });
    const link = await owner.within(
      owner.acquire(
        async () => {
          const at = path.join(
            os.tmpdir(),
            `babojubot-pg-link-${process.pid}-${Date.now()}.owner`
          );
          fs.symlinkSync(outside, at, "dir");
          return at;
        },
        "remove folder",
        "a link named like a temporary owner record"
      ),
      "CLIENT_FIXTURE_IO"
    );
    await owner.within(
      owner.acquire(
        () => ephemeralCluster(realClock),
        { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
        "a new temporary cluster folder",
        { cap: stageTierMs.boot }
      ),
      "CLUSTER_FOLDER"
    );
    expect(
      await fixture(() => ({
        entries: fs.readdirSync(outside),
        linkIsSymbolic: fs.lstatSync(link).isSymbolicLink(),
      }))
    ).toEqual({ entries: ["1"], linkIsSymbolic: true });
  });
});

/** 끝난 주인이 듣던 자리: 제품이 짓는 이름이고 지금은 아무것도 없다. */
function endedOwnerHandle() {
  const id = randomUUID().replaceAll("-", "");
  return process.platform === "win32"
    ? `\\\\.\\pipe\\babojubot-owner-${id}`
    : path.join(os.tmpdir(), `babojubot-owner-${id.slice(0, 16)}.sock`);
}

async function recordOwner(
  dataDir: string,
  record: { pid: number; persistent: boolean; handle: string }
) {
  await fixture(async () => {
    const dir = `${dataDir}.owner`;
    // 통로는 둔다: 그 폴더를 쥔 것은 기록을 바꿔도 그대로 보인다.
    fs.mkdirSync(dir, { recursive: true });
    for (const name of fs.readdirSync(dir))
      if (name !== "alive") fs.rmSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, "1"), JSON.stringify(record));
  });
}

/** 이 시험이 맡은 새 cluster 폴더. */
const clusterFolder = async () =>
  ownCluster(owner, await acquireClusterFolder(owner));

/** 이 시험과 자식의 임시 폴더를 이 시험의 폴더로 바꾸고 거기서 뜰 임시 cluster를 맡는다. */
async function temporaryClusters() {
  const base = await owner.within(
    owner.make("babojubot-ephemeral-"),
    "CLIENT_FIXTURE_IO"
  );
  owner.restore(() => {
    vi.unstubAllEnvs();
  }, "restoring the environment");
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, base);
  return ownTemporaryClusters(owner, base);
}

/** 임시 cluster를 켠 프로세스를 강제로 끝내고, 그 폴더가 놓인 것을 본다. */
async function killedTemporary(
  clusters: Awaited<ReturnType<typeof temporaryClusters>>
) {
  const held = await holdDatabase(`
    const options = await db.ephemeralCluster(realClock);
    await db.openDatabase({ embedded: options, clock: realClock });
    console.log(options.dataDir);
  `);
  await owner.end(held.child);
  await status(clusters.at(held.line).released);
  return held.line;
}

/** 그 폴더를 쓰던 Postgres의 프로세스 하나가 남은 것처럼 통로를 쥔다. */
const holdingEnd = (dataDir: string) =>
  owner.within(
    owner.acquire(
      async () => ({
        held: present(await holdClusterUse(dataDir), "the writing end"),
      }),
      async ({ held }) => fs.closeSync(held),
      "the held pipe"
    ),
    "CLIENT_FIXTURE_IO"
  );

/** 다음 임시 cluster의 폴더를 만든다: 제품은 그때 주인이 죽은 임시 cluster를 치운다. */
const nextTemporaryCluster = () =>
  owner.within(
    owner.acquire(
      () => ephemeralCluster(realClock),
      { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
      "the next temporary cluster folder",
      { cap: stageTierMs.boot }
    ),
    "CLUSTER_FOLDER"
  );

// 쓰는 중인 연결이 끊기면(Postgres 재시작·종료) 그 일만 실패하고 프로세스는 살아 있어야 한다.
it("fails only the work on a connection cut while in use, without crashing the process", async () => {
  const database = await acquireTestDatabase(owner);
  // 준비(backend 번호 묻기, 끊기, 끊긴 것 확인)는 성공해야 한다. 끊긴 연결에서 낸 마지막 질의만 기대한 실패다.
  let lastQuery: Promise<unknown> | undefined;
  // 끊기는 일(트랜잭션)은 소유자가 얻는다: 본문이 그 거절을 받기 전에 실패해도 정리가 그 끝을 확인한 뒤에 연결을 닫는다.
  const work = owner.acquire(
    () =>
      database.db.transaction(async (tx) => {
        const { rows } = await owner.step("DATABASE_QUERY", async () =>
          tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
        );
        const { pid } = only(rows, "the backend of the transaction");
        const terminated = await askServer(database.url, (client) =>
          client.query<{ pg_terminate_backend: boolean }>(
            "select pg_terminate_backend($1) as pg_terminate_backend",
            [pid]
          )
        );
        expect(terminated.rows).toEqual([{ pg_terminate_backend: true }]);
        // 끊은 backend가 끝날 때까지 기다린 뒤 같은 연결로 쓴다.
        await backendGone(owner, "DATABASE_QUERY", database, pid);
        lastQuery = tx.execute(sql`select 1`);
        await lastQuery;
      }),
    "ends by itself",
    "the work on the cut connection"
  );
  const failure = await owner.rejection(work, "CUT_CONNECTION_WORK");
  // 마지막 질의에 닿지 않았으면 준비가 실패한 것이다. 그 실패가 이 시험의 실패다.
  if (!lastQuery) throw failure;
  // 끊긴 연결의 pg Client는 질의를 받지 않는다(pg 8.23 `lib/client.js` `query`: "Client has encountered a connection error and is
  // not queryable"). drizzle은 그 실패를 질의와 함께 감싸고(drizzle-orm 0.45 `errors.js` `DrizzleQueryError`), transaction은
  // 실패한 뒤 rollback을 부르는데 그것도 같은 이유로 실패해 그 실패로 거절된다(`node-postgres/session.js` `transaction`).
  const lastError = await lastQuery.then(
    () => {
      throw new TestEvidenceFailure({
        code: "EXPECTED_FAILURE",
        what: "the last query on the cut connection",
      });
    },
    (error: unknown) => error
  );
  // 원인은 code 없는 pg의 글뿐이라 drizzle이 감싼 질의와 인자, 원인이 오류임까지 본다. 특정 pg 오류를 주장하는 대신
  // 백엔드 절단 성공과 그 exact pid의 조회 소멸, 같은 트랜잭션 연결로 한 마지막 질의가 이 실패의 근거다.
  expect(
    [lastError, failure].map((error) =>
      error instanceof DrizzleQueryError
        ? {
            query: error.query,
            params: error.params,
            causedByError: error.cause instanceof Error,
          }
        : error
    )
  ).toEqual([
    { query: "select 1", params: [], causedByError: true },
    { query: "rollback", params: [], causedByError: true },
  ]);
});
