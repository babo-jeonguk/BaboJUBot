import fs from "node:fs";
import path from "node:path";
import { present } from "@babojubot/contracts/testing";
import { realClock, type Clock } from "@babojubot/process";
import {
  entryState,
  manualClock,
  stageTierMs,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import { failureOf, needs, testFolders } from "@babojubot/process/testing";
import { beforeEach, expect, it, vi } from "vitest";
import {
  holdClusterUse,
  logName,
  ownerDir,
  prepareClusterUse,
} from "./cluster-use.ts";
import {
  ClusterReleaseUnconfirmed,
  ClusterSceneFailure,
  acquireClusterFolder,
  ownCluster,
  ownTemporaryClusters,
  type TestCluster,
} from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험용 폴더와 통로를 만들고 읽는 단계. */
    CLUSTER_SCENE_FIXTURE: Record<string, never>;
    /** 아직 쥔 것을 보고 다시 볼 때를 시계에 걸기까지. */
    CLUSTER_SCENE_LOOK_AGAIN: Record<string, never>;
  }
}

const ran = vi.hoisted(() => ({
  /** 있으면 제품과 도움이 준 상한 대신 놓기를 기다릴 짧은 상한. */
  releaseLimitMs: undefined as number | undefined,
  /** 있으면 제품과 도움이 준 시계 대신 놓기를 기다릴 시계. */
  clock: undefined as Clock | undefined,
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
  const useWithin: typeof real.awaitClusterUse = (dataDir, limitMs, clock) => {
    const { releaseLimitMs = limitMs, clock: waitClock = clock } = ran;
    return real.awaitClusterUse(
      dataDir,
      Math.min(limitMs, releaseLimitMs),
      waitClock
    );
  };
  return { ...real, awaitClusterUse: useWithin };
});
beforeEach(() => {
  ran.releaseLimitMs = undefined;
  ran.clock = undefined;
  ran.watchedRead = undefined;
});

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

it("keeps a folder when it cannot see what holds it", async () => {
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
  expect(await rounds.settle()).toEqual([unconfirmed(dataDir, "no-evidence")]);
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
  await fixture(() => prepareClusterUse(dataDir, realClock));
}

const refused = (work: () => Promise<void>) =>
  owner.rejection(
    owner.acquire(work, "ends by itself", "the refused work"),
    "CLUSTER_SCENE_FIXTURE"
  );

it(
  "replaces the lock file only of a folder that was let go",
  needs("fifo"),
  async () => {
    const dataDir = path.join(await folder(), "data");
    const cluster = ownCluster(owner, dataDir);
    await quietCluster(dataDir);
    const lockFile = path.join(dataDir, "postmaster.pid");
    const leave = () => cluster.leaveLock({ pid: process.pid, port: 1 });

    const running = await holding(dataDir);
    expect(await refused(leave)).toEqual(unconfirmed(dataDir, "held"));
    expect(entryState(lockFile)).toBe("absent");
    await owner.end(running);
    await fixture(leave);
    expect(entryState(lockFile)).toBe("present");
  }
);

it(
  "leaves a dead postmaster's lock only once its own is gone",
  needs("fifo"),
  async () => {
    const dataDir = path.join(await folder(), "data");
    const cluster = ownCluster(owner, dataDir);
    await quietCluster(dataDir);
    await fixture(() => cluster.leaveDeadLock({ port: 1 }));
    expect(await refused(() => cluster.leaveDeadLock({ port: 1 }))).toEqual(
      failureOf(ClusterSceneFailure, { code: "CLUSTER_STILL_LOCKED", dataDir })
    );
  }
);

// 폴더를 쥔 것은 서버를 잃고 제 Postgres를 끝내는 실행기일 수 있다.
it(
  "waits for a folder still held when the test ends, and is content once it is let go",
  needs("fifo"),
  async () => {
    // 정리의 시한과 다시 보는 간격은 시험이 움직인다: 쥐고 있는 동안에는 아무 시한도 지나지 않는다.
    const clock = manualClock();
    const rounds = testedRoundsOn(owner, clock, "process");
    const dataDir = path.join(await folder(), "data");
    ownCluster(rounds.owner, dataDir);
    await quietCluster(dataDir);
    const running = await holding(dataDir);
    ran.clock = clock;
    const settled = owner.observe(rounds.settle(), "the cleanup");
    await owner.step("CLUSTER_SCENE_LOOK_AGAIN", () => clock.whenScheduled(10));
    await owner.end(running);
    clock.advance(10);
    expect(await owner.wait(settled, "CLUSTER_SCENE_FIXTURE")).toEqual([]);
  }
);

it(
  "keeps every temporary folder it did not see let go, and tells each",
  needs("fifo"),
  async () => {
    // 쥐고 있는 동안 지나는 것은 놓이기를 기다리는 상한뿐이다: 정리 단계의 시한이 먼저 지나지 않게 시험이 움직인다.
    const clock = manualClock();
    const rounds = testedRoundsOn(owner, clock, "process");
    const temp = await folder();
    ownTemporaryClusters(rounds.owner, temp);
    const unseen = path.join(temp, "babojubot-pg-a");
    await lookLikeCluster(unseen);
    const held = path.join(temp, "babojubot-pg-b");
    await quietCluster(held);
    await holding(held);
    ran.releaseLimitMs = 100;
    ran.clock = clock;
    const settled = owner.observe(rounds.settle(), "the cleanup");
    await owner.step("CLUSTER_SCENE_LOOK_AGAIN", () => clock.whenScheduled(10));
    clock.advance(100);
    expect(await owner.wait(settled, "CLUSTER_SCENE_FIXTURE")).toEqual([
      failureOf(AggregateError, {
        errors: [unconfirmed(unseen, "no-evidence"), unconfirmed(held, "held")],
      }),
    ]);
    expect([entryState(unseen), entryState(held)]).toEqual([
      "present",
      "present",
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
