import fs from "node:fs";
import path from "node:path";
import { present } from "@babojubot/contracts/testing";
import { realClock } from "@babojubot/process";
import {
  entryState,
  stageTierMs,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import { failureOf, needs, testFolders } from "@babojubot/process/testing";
import { beforeEach, expect, it, vi } from "vitest";
import {
  awaitClusterUse,
  holdClusterUse,
  logName,
  ownerDir,
  prepareClusterUse,
} from "./cluster-use.ts";
import { startEmbeddedCluster } from "./client.ts";
import {
  ClusterReleaseUnconfirmed,
  ClusterSceneFailure,
  acquireClusterFolder,
  ownCluster,
  ownTemporaryClusters,
  type TestCluster,
} from "./testing.ts";
import { unrelatedProgram } from "./unrelated-program-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험용 폴더와 통로를 만들고 읽는 단계. */
    CLUSTER_SCENE_FIXTURE: Record<string, never>;
    /** 실제 Postgres를 띄우는 단계. */
    CLUSTER_SCENE_START: Record<string, never>;
    /** 실제 Postgres를 켠 쪽이 놓는 단계. */
    CLUSTER_SCENE_STOP: Record<string, never>;
  }
}

const ran = vi.hoisted(() => ({
  commands: [] as (readonly string[])[],
  /** 있으면 제품과 도움이 준 상한 대신 놓기를 기다릴 짧은 상한. */
  releaseLimitMs: undefined as number | undefined,
  /** 있으면 이 파일을 읽을 때마다 부른다. 읽기는 진짜로 한다. */
  watchedRead: undefined as { file: string; read: () => void } | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const { beforeCall } = await import("@babojubot/contracts/testing");
  const readFile = beforeCall(real.readFile, ([file]) => {
    const { watchedRead } = ran;
    if (watchedRead && file === watchedRead.file) watchedRead.read();
    return undefined;
  });
  return { ...real, readFile, default: { ...real, readFile } };
});
vi.mock("./cluster-use.ts", async (original) => {
  const real = await original<typeof import("./cluster-use.ts")>();
  const useWithin: typeof real.awaitClusterUse = (dataDir, limitMs) => {
    const { releaseLimitMs = limitMs } = ran;
    return real.awaitClusterUse(dataDir, Math.min(limitMs, releaseLimitMs));
  };
  return { ...real, awaitClusterUse: useWithin };
});
vi.mock("@babojubot/process", async (original) => {
  const real = await original<typeof import("@babojubot/process")>();
  const runCommand: typeof real.runCommand = (...args) => {
    ran.commands.push(args[1]);
    return real.runCommand(...args);
  };
  return { ...real, runCommand };
});
beforeEach(() => {
  ran.commands = [];
  ran.watchedRead = undefined;
});

/** 정지를 보낸 폴더들. */
const stops = () =>
  ran.commands.flatMap(([verb, , dataDir]) =>
    verb === "stop" && dataDir !== undefined ? [dataDir] : []
  );

const owner = testFolders({ tier: "process" });
const fixture = <T>(work: () => T | Promise<T>): Promise<T> =>
  owner.step("CLUSTER_SCENE_FIXTURE", async () => work());

const folder = () =>
  owner.within(owner.make("babojubot-cluster-scene-"), "CLUSTER_SCENE_FIXTURE");

/** Postgres가 돌 수 있는 폴더로 보이게 한다. 통로는 `prepareClusterUse`로 따로 둔다. */
const lookLikeCluster = (dataDir: string) =>
  fixture(() => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(ownerDir(dataDir), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "PG_VERSION"), "18\n");
  });

const unconfirmed = (dataDir: string, why: ClusterReleaseUnconfirmed["why"]) =>
  failureOf(ClusterReleaseUnconfirmed, { dataDir, why });

it("sends no stop to a folder whose Postgres it cannot see, and keeps the folder", async () => {
  const unrelated = await unrelatedProgram(owner);
  const rounds = testedRoundsOn(owner, realClock, "process");
  // 폴더를 지우는 것도 시험 대상 회차의 일이다. 바깥은 그 위 폴더만 갖는다.
  const dataDir = await owner.wait(
    owner.observe(
      acquireClusterFolder(rounds.owner, await folder()),
      "the cluster folder being made"
    ),
    "CLUSTER_SCENE_FIXTURE"
  );
  ownCluster(rounds.owner, dataDir);
  await lookLikeCluster(dataDir);
  await fixture(() =>
    fs.writeFileSync(
      path.join(dataDir, "postmaster.pid"),
      `${unrelated.pid}\n${dataDir}\n0\n1\n`
    )
  );
  expect(await rounds.settle()).toEqual([unconfirmed(dataDir, "no-evidence")]);
  expect(stops()).toEqual([]);
  await unrelated.answers();
  expect(entryState(dataDir)).toBe("present");
});

/** `dataDir`의 통로를 쥔다. */
const holding = (dataDir: string) =>
  owner.within(
    owner.acquire(
      async () => ({
        held: present(await holdClusterUse(dataDir), "the writing end"),
      }),
      async ({ held }) => fs.closeSync(held),
      "the held pipe"
    ),
    "CLUSTER_SCENE_FIXTURE"
  );

/** 통로는 있고 아직 아무도 쥐지 않은 cluster 폴더. */
async function quietCluster(dataDir: string) {
  await lookLikeCluster(dataDir);
  await fixture(() => prepareClusterUse(dataDir));
}

it(
  "replaces the lock file only of a cluster that ended, and stops nothing there afterwards",
  needs("fifo"),
  async () => {
    const unrelated = await unrelatedProgram(owner);
    const dataDir = path.join(await folder(), "data");
    const cluster = ownCluster(owner, dataDir);
    await quietCluster(dataDir);
    const lock = { pid: unrelated.pid, port: 1 };
    const refused = (work: () => Promise<void>) =>
      owner.rejection(
        owner.acquire(work, "ends by itself", "the refused work"),
        "CLUSTER_SCENE_FIXTURE"
      );
    const scene = (code: ClusterSceneFailure["code"]) =>
      failureOf(ClusterSceneFailure, { code, dataDir });

    const running = await holding(dataDir);
    expect(await refused(() => cluster.leaveLock(lock))).toEqual(
      unconfirmed(dataDir, "held")
    );
    expect(entryState(path.join(dataDir, "postmaster.pid"))).toBe("absent");
    await owner.end(running);
    expect(await refused(cluster.stopNow)).toEqual(
      scene("CLUSTER_NOT_RUNNING")
    );
    await fixture(() => cluster.leaveLock(lock));

    await holding(dataDir);
    expect(await refused(cluster.stopNow)).toEqual(scene("CLUSTER_NOT_OWNED"));
    expect(stops()).toEqual([]);
    await unrelated.answers();
  }
);

it(
  "keeps a folder someone holds without a stop when its lock file names another program",
  needs("fifo"),
  async () => {
    const unrelated = await unrelatedProgram(owner);
    const rounds = testedRoundsOn(owner, realClock, "process");
    const dataDir = path.join(await folder(), "data");
    const cluster = ownCluster(rounds.owner, dataDir);
    await quietCluster(dataDir);
    await fixture(() => cluster.leaveLock({ pid: unrelated.pid, port: 1 }));
    await holding(dataDir);
    expect(await rounds.settle()).toEqual([unconfirmed(dataDir, "held")]);
    expect(stops()).toEqual([]);
    await unrelated.answers();
  }
);

it(
  "leaves a dead postmaster's lock only once its own is gone, and sends no stop there while someone still holds the folder",
  needs("fifo"),
  async () => {
    const rounds = testedRoundsOn(owner, realClock, "process");
    const dataDir = path.join(await folder(), "data");
    const cluster = ownCluster(rounds.owner, dataDir);
    await quietCluster(dataDir);
    await holding(dataDir);
    await fixture(() => cluster.leaveDeadLock({ port: 1 }));
    const again = owner.acquire(
      () => cluster.leaveDeadLock({ port: 1 }),
      "ends by itself",
      "the refused lock"
    );
    expect(await owner.rejection(again, "CLUSTER_SCENE_FIXTURE")).toEqual(
      failureOf(ClusterSceneFailure, { code: "CLUSTER_STILL_LOCKED", dataDir })
    );
    expect(await rounds.settle()).toEqual([unconfirmed(dataDir, "held")]);
    expect(stops()).toEqual([]);
  }
);

// 잠금 파일이 없어 `pg_ctl`이 멈출 것을 찾지 못한다.
it(
  "tells both why the stop failed and that the folder is still held",
  needs("fifo"),
  async () => {
    const rounds = testedRoundsOn(owner, realClock, "process");
    const dataDir = path.join(await folder(), "data");
    ownCluster(rounds.owner, dataDir);
    await quietCluster(dataDir);
    await holding(dataDir);
    ran.releaseLimitMs = 100;
    owner.atClose(() => {
      ran.releaseLimitMs = undefined;
    });
    expect(await rounds.settle()).toEqual([
      failureOf(AggregateError, {
        errors: [
          failureOf(ClusterSceneFailure, {
            code: "CLUSTER_NOT_STOPPED",
            dataDir,
            pgCtl: { code: 1, signal: null },
          }),
          unconfirmed(dataDir, "held"),
        ],
      }),
    ]);
  }
);

/** `firstStarted`의 기다림. 상한이나 정리가 멈춘다. */
const firstStartOf = ({ firstStarted }: TestCluster) =>
  owner.acquire(firstStarted, "ends by itself", "the first start", {
    cancel: { endMs: stageTierMs.step },
  });

// 제품은 Postgres를 띄우기 전에 스스로 통로를 쥔다. 잠금 파일을 얻지 못한 Postgres도 로그에 글을 남긴다.
it(
  "waits for the Postgres that took its lock file, not for a held pipe or any text in the log",
  needs("fifo"),
  async () => {
    const dataDir = path.join(await folder(), "data");
    const cluster = ownCluster(owner, dataDir);
    await quietCluster(dataDir);
    await holding(dataDir);
    const log = path.join(dataDir, logName);
    await fixture(() =>
      fs.writeFileSync(log, 'FATAL:  lock file "postmaster.pid" is empty\n')
    );
    let looks = 0;
    const lookedAgain = owner.signal();
    ran.watchedRead = {
      file: log,
      read: () => {
        if (++looks === 2) lookedAgain.fire();
      },
    };
    const started = firstStartOf(cluster);
    await owner.wait(lookedAgain.arrived, "CLUSTER_SCENE_FIXTURE", {
      unless: started,
    });
    await fixture(() =>
      fs.appendFileSync(log, "LOG:  starting PostgreSQL 18.6\n")
    );
    await owner.within(started, "CLUSTER_SCENE_FIXTURE");
  }
);

it("does not take a log it cannot read as a Postgres that has not started yet", async () => {
  const dataDir = path.join(await folder(), "data");
  const cluster = ownCluster(owner, dataDir);
  await fixture(() =>
    fs.mkdirSync(path.join(dataDir, logName), { recursive: true })
  );
  expect(
    await owner.rejection(firstStartOf(cluster), "CLUSTER_SCENE_FIXTURE")
  ).toMatchObject({ code: "EISDIR" });
});

it("claims only a folder that has no cluster yet", async () => {
  const temp = await folder();
  const dataDir = path.join(temp, "babojubot-pg-there");
  await lookLikeCluster(dataDir);
  const there = failureOf(ClusterSceneFailure, {
    code: "CLUSTER_ALREADY_THERE",
    dataDir,
  });
  expect(() => ownCluster(owner, dataDir)).toThrow(there);
  expect(() => ownTemporaryClusters(owner, temp)).toThrow(there);
});

it("stops the Postgres left in a temporary folder even when another one there cannot be confirmed", async () => {
  const temp = await folder();
  const rounds = testedRoundsOn(owner, realClock, "process");
  const clusters = ownTemporaryClusters(rounds.owner, temp);
  const unseen = path.join(temp, "babojubot-pg-a");
  await lookLikeCluster(unseen);
  const dataDir = path.join(temp, "babojubot-pg-b");
  await fixture(() => fs.mkdirSync(dataDir));
  const started = await owner.within(
    owner.acquire(
      () => startEmbeddedCluster({ dataDir, persistent: true }, realClock),
      (cluster, deadline) =>
        deadline.within(cluster.stop(), "CLUSTER_SCENE_STOP"),
      "the Postgres the scene leaves"
    ),
    "CLUSTER_SCENE_START"
  );
  expect(started.port).toBeGreaterThan(0);
  const running = clusters.at(dataDir);
  expect(await fixture(running.look)).toMatchObject({ state: "held" });
  expect(await rounds.settle()).toEqual([unconfirmed(unseen, "no-evidence")]);
  expect(stops()).toEqual([dataDir]);
  expect(await fixture(() => awaitClusterUse(dataDir, 0))).toEqual({
    state: "released",
  });
});
