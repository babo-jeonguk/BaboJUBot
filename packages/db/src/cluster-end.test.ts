import fs from "node:fs";
import path from "node:path";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { entryState } from "@babojubot/process/test-support";
import { needs, testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import {
  awaitClusterEnd,
  holdClusterEnd,
  ownerDir,
  prepareClusterEnd,
} from "./cluster-end.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 끝을 볼 폴더와 통로를 만들고 고치는 단계. */
    CLUSTER_END_FIXTURE: Record<string, never>;
    /** 끝을 보는 단계. */
    CLUSTER_END_LOOK: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

/** 만든 cluster처럼 보이는 폴더와 그 주인 기록 폴더. */
async function clusterFolder() {
  const root = await owner.within(
    owner.make("babojubot-cluster-end-"),
    "CLUSTER_END_FIXTURE"
  );
  const dataDir = path.join(root, "data");
  await owner.step("CLUSTER_END_FIXTURE", async () => {
    fs.mkdirSync(dataDir);
    fs.mkdirSync(ownerDir(dataDir));
    fs.writeFileSync(path.join(dataDir, "PG_VERSION"), "18\n");
  });
  return dataDir;
}

const look = (dataDir: string, limitMs = 0) =>
  owner.step("CLUSTER_END_LOOK", () => awaitClusterEnd(dataDir, limitMs));

/** 새 Postgres가 물려받을 쓰는 쪽을 이 시험이 대신 쥔다. */
async function holding(dataDir: string) {
  return owner.within(
    owner.acquire(
      async () => ({ held: await holdClusterEnd(dataDir) }),
      async ({ held }) => {
        expect(held).toBeTypeOf("number");
        fs.closeSync(held!);
      },
      "the held pipe"
    ),
    "CLUSTER_END_FIXTURE"
  );
}

it(
  "answers held while anything holds the pipe, and ended once it is let go",
  needs("fifo"),
  async () => {
    const dataDir = await clusterFolder();
    const first = await holding(dataDir);
    const second = await holding(dataDir);
    expect(await look(dataDir, 50)).toMatchObject({
      end: "unconfirmed",
      why: "held",
    });
    await owner.end(first);
    expect(await look(dataDir)).toMatchObject({ why: "held" });
    const waiting = awaitedLater(look(dataDir, 5_000));
    await owner.end(second);
    expect(await waiting).toEqual({ end: "ended" });
  }
);

it(
  "does not take a cluster without a pipe as ended, and does not wait for it",
  needs("fifo"),
  async () => {
    const dataDir = await clusterFolder();
    expect(await look(dataDir, 60_000)).toEqual({
      end: "unconfirmed",
      why: "no-evidence",
    });
  }
);

it("takes a folder no Postgres could have started in as ended", async () => {
  const dataDir = await clusterFolder();
  await owner.step("CLUSTER_END_FIXTURE", async () => {
    fs.rmSync(path.join(dataDir, "PG_VERSION"));
  });
  expect(await look(dataDir)).toEqual({ end: "ended" });
});

// 쥐지 못한 통로가 남으면 도는 Postgres가 끝난 것으로 보인다.
it(
  "removes a pipe the new Postgres could not hold",
  needs("fifo"),
  async () => {
    const dataDir = await clusterFolder();
    const pipe = path.join(ownerDir(dataDir), "alive");
    await owner.step("CLUSTER_END_FIXTURE", async () => {
      await prepareClusterEnd(dataDir);
      expect(fs.lstatSync(pipe).isFIFO()).toBe(true);
      fs.rmSync(pipe);
      fs.writeFileSync(pipe, "not a pipe");
    });
    expect(
      await owner.step("CLUSTER_END_FIXTURE", () => holdClusterEnd(dataDir))
    ).toBeUndefined();
    expect(entryState(pipe)).toBe("absent");
    expect(await look(dataDir)).toEqual({
      end: "unconfirmed",
      why: "no-evidence",
    });
  }
);
