import fs from "node:fs";
import path from "node:path";
import { realClock } from "@babojubot/process";
import { entryState, testedRoundsOn } from "@babojubot/process/test-support";
import { failureOf, needs, testFolders } from "@babojubot/process/testing";
import { beforeEach, expect, it, vi } from "vitest";
import {
  awaitClusterEnd,
  holdClusterEnd,
  ownerDir,
  prepareClusterEnd,
  type ClusterEnd,
} from "./cluster-end.ts";
import { startEmbeddedCluster } from "./client.ts";
import {
  ClusterEndUnconfirmed,
  ClusterSceneFailure,
  ownCluster,
  ownTemporaryClusters,
} from "./testing.ts";
import { unrelatedProgram } from "./unrelated-program-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험용 폴더와 통로를 만들고 읽는 단계. */
    CLUSTER_SCENE_FIXTURE: Record<string, never>;
    /** 실제 Postgres를 띄우는 단계. */
    CLUSTER_SCENE_START: Record<string, never>;
  }
}

const commands = vi.hoisted(() => [] as (readonly string[])[]);
vi.mock("@babojubot/process", async (original) => {
  const real = await original<typeof import("@babojubot/process")>();
  const runCommand = ((...args: Parameters<typeof real.runCommand>) => {
    commands.push(args[1]);
    return real.runCommand(...args);
  }) as typeof real.runCommand;
  return { ...real, runCommand };
});
beforeEach(() => {
  commands.length = 0;
});

/** 정지를 보낸 폴더들. */
const stops = () =>
  commands.flatMap(([verb, , dataDir]) =>
    verb === "stop" && dataDir !== undefined ? [dataDir] : []
  );

const owner = testFolders({ tier: "process" });
const fixture = <T>(work: () => T | Promise<T>): Promise<T> =>
  owner.step("CLUSTER_SCENE_FIXTURE", async () => work());

const folder = () =>
  owner.within(owner.make("babojubot-cluster-scene-"), "CLUSTER_SCENE_FIXTURE");

/** Postgres가 돌 수 있는 폴더로 보이게 한다. 통로는 `prepareClusterEnd`로 따로 둔다. */
const lookLikeCluster = (dataDir: string) =>
  fixture(() => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(ownerDir(dataDir), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "PG_VERSION"), "18\n");
  });

const unconfirmed = (
  dataDir: string,
  why: Extract<ClusterEnd, { end: "unconfirmed" }>["why"]
) => failureOf(ClusterEndUnconfirmed, { dataDir, why });

it("sends no stop to a folder whose Postgres it cannot see, and keeps the folder", async () => {
  const unrelated = await unrelatedProgram(owner);
  const rounds = testedRoundsOn(owner, realClock, "process");
  const dataDir = path.join(await folder(), "data");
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
      async () => ({ held: await holdClusterEnd(dataDir) }),
      async ({ held }) => fs.closeSync(held!),
      "the held pipe"
    ),
    "CLUSTER_SCENE_FIXTURE"
  );

/** 통로는 있고 아직 아무도 쥐지 않은 cluster 폴더. */
async function quietCluster(dataDir: string) {
  await lookLikeCluster(dataDir);
  await fixture(() => prepareClusterEnd(dataDir));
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
  const { port } = await owner.step("CLUSTER_SCENE_START", async () => {
    fs.mkdirSync(dataDir);
    return startEmbeddedCluster({ dataDir, persistent: true });
  });
  expect(port).toBeGreaterThan(0);
  const running = clusters.at(dataDir);
  expect(await fixture(running.look)).toMatchObject({ why: "held" });
  expect(await rounds.settle()).toEqual([unconfirmed(unseen, "no-evidence")]);
  expect(stops()).toEqual([dataDir]);
  expect(await fixture(() => awaitClusterEnd(dataDir, 0))).toEqual({
    end: "ended",
  });
});
