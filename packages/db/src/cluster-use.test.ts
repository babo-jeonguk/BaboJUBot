import fs from "node:fs";
import path from "node:path";
import { combinedParts, failureCode } from "@babojubot/contracts";
import { present } from "@babojubot/contracts/testing";
import { realClock, type Clock } from "@babojubot/process";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import {
  entryState,
  manualClock,
  unreadableByMode,
} from "@babojubot/process/test-support";
import { needs, testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import {
  awaitClusterUse,
  holdClusterUse,
  ownerDir,
  pipeOf,
  prepareClusterUse,
} from "./cluster-use.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 끝을 볼 폴더와 통로를 만들고 고치는 단계. */
    CLUSTER_USE_FIXTURE: Record<string, never>;
    /** 끝을 보는 단계. */
    CLUSTER_USE_LOOK: Record<string, never>;
    /** 쥔 것을 보고 다시 볼 때를 시계에 걸기까지. */
    CLUSTER_USE_LOOK_AGAIN: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

/** 만든 cluster처럼 보이는 폴더와 그 주인 기록 폴더. */
async function clusterFolder() {
  const root = await owner.within(
    owner.make("babojubot-cluster-use-"),
    "CLUSTER_USE_FIXTURE"
  );
  const dataDir = path.join(root, "data");
  await owner.step("CLUSTER_USE_FIXTURE", async () => {
    fs.mkdirSync(dataDir);
    fs.mkdirSync(ownerDir(dataDir));
    fs.writeFileSync(path.join(dataDir, "PG_VERSION"), "18\n");
  });
  return dataDir;
}

const look = (dataDir: string, limitMs = 0, clock: Clock = manualClock()) =>
  owner.step("CLUSTER_USE_LOOK", () =>
    awaitClusterUse(dataDir, limitMs, clock)
  );

/** 새 Postgres가 물려받을 쓰는 쪽을 이 시험이 대신 쥔다. */
async function holding(dataDir: string) {
  return owner.within(
    owner.acquire(
      async () => ({
        held: present(await holdClusterUse(dataDir), "the writing end"),
      }),
      async ({ held }) => fs.closeSync(held),
      "the held pipe"
    ),
    "CLUSTER_USE_FIXTURE"
  );
}

it(
  "answers held while anything holds the pipe, and released once it is let go",
  needs("fifo"),
  async () => {
    const dataDir = await clusterFolder();
    await owner.step("CLUSTER_USE_FIXTURE", () =>
      prepareClusterUse(dataDir, realClock)
    );
    const first = await holding(dataDir);
    const second = await holding(dataDir);
    const clock = manualClock();
    /** 아직 쥔 것을 보고 다시 볼 때를 시계에 걸기까지. */
    const lookedAndHeld = (lookAgainMs: number) =>
      owner.step("CLUSTER_USE_LOOK_AGAIN", () =>
        clock.whenOnlyScheduled(lookAgainMs)
      );
    const limited = awaitedLater(look(dataDir, 15, clock));
    await lookedAndHeld(10);
    clock.advance(10);
    // 남은 상한이 간격보다 짧으면 그만큼만 쉬고 마지막으로 본다.
    await lookedAndHeld(5);
    clock.advance(5);
    expect(await limited).toEqual({ state: "held" });
    await owner.end(first);
    expect(await look(dataDir, 0, clock)).toEqual({ state: "held" });
    const waiting = awaitedLater(look(dataDir, 5_000, clock));
    await lookedAndHeld(10);
    await owner.end(second);
    clock.advance(10);
    expect(await waiting).toEqual({ state: "released" });
  }
);

it("does not take a cluster without a pipe or a log as ended, and does not wait for it", async () => {
  const dataDir = await clusterFolder();
  expect(await look(dataDir, 60_000)).toEqual({
    state: "no-evidence",
  });
});

// 이미 있던 cluster에 새 통로를 붙이면, 그것을 쥔 적 없는 앞 Postgres가 돌아도 놓은 것으로 보인다.
it("gives an existing cluster without a pipe none", async () => {
  const dataDir = await clusterFolder();
  expect(
    await owner.step("CLUSTER_USE_FIXTURE", async () => {
      const held = await holdClusterUse(dataDir);
      if (held !== undefined) fs.closeSync(held);
      return held;
    })
  ).toBeUndefined();
  expect(await look(dataDir)).toEqual({
    state: "no-evidence",
  });
});

it("tells a folder no Postgres could have started in apart from a released one", async () => {
  const dataDir = await clusterFolder();
  await owner.step("CLUSTER_USE_FIXTURE", async () => {
    fs.rmSync(path.join(dataDir, "PG_VERSION"));
  });
  expect(await look(dataDir)).toEqual({ state: "never-initialised" });
});

it.each([
  {
    what: "a file",
    replace: (pipe: string) => {
      fs.rmSync(pipe);
      fs.writeFileSync(pipe, "not ours");
    },
  },
  {
    what: "a link to a pipe",
    replace: (pipe: string) => {
      fs.renameSync(pipe, `${pipe}.moved`);
      fs.symlinkSync(`${path.basename(pipe)}.moved`, pipe);
    },
  },
  {
    what: "a folder",
    replace: (pipe: string) => {
      fs.rmSync(pipe);
      fs.mkdirSync(pipe);
    },
  },
])(
  "holds nothing when $what is in the place of the pipe, and leaves it",
  needs("fifo"),
  async ({ replace }) => {
    const dataDir = await clusterFolder();
    const place = pipeOf(dataDir);
    const { put, held, left } = await owner.step(
      "CLUSTER_USE_FIXTURE",
      async () => {
        await prepareClusterUse(dataDir, realClock);
        replace(place);
        const replaced = fs.lstatSync(place);
        await prepareClusterUse(dataDir, realClock);
        const opened = await holdClusterUse(dataDir);
        if (opened !== undefined) fs.closeSync(opened);
        return { put: replaced, held: opened, left: fs.lstatSync(place) };
      }
    );
    expect(held).toBeUndefined();
    expect(left).toMatchObject({ ino: put.ino, mode: put.mode });
    expect(await look(dataDir)).toEqual({ state: "no-evidence" });
  }
);

// 쥐지 못한 통로가 남으면 도는 Postgres가 놓은 것으로 보인다.
it(
  "removes a pipe the new Postgres could not hold",
  needs(unreadableByMode()),
  async () => {
    const dataDir = await clusterFolder();
    const pipe = pipeOf(dataDir);
    await owner.step("CLUSTER_USE_FIXTURE", async () => {
      await prepareClusterUse(dataDir, realClock);
      expect(fs.lstatSync(pipe).isFIFO()).toBe(true);
      fs.chmodSync(pipe, 0o000);
    });
    expect(
      await owner.step("CLUSTER_USE_FIXTURE", () => holdClusterUse(dataDir))
    ).toBeUndefined();
    expect(entryState(pipe)).toBe("absent");
    expect(await look(dataDir)).toEqual({
      state: "no-evidence",
    });
  }
);

it(
  "tells why the pipe could not be held along with why it could not be removed",
  needs(unreadableByMode()),
  async () => {
    const dataDir = await clusterFolder();
    // 권한이 없어 통로를 열지도, 그 폴더에서 지우지도 못한다.
    await owner.step("CLUSTER_USE_FIXTURE", async () => {
      await prepareClusterUse(dataDir, realClock);
      fs.chmodSync(pipeOf(dataDir), 0o000);
      owner.own(
        async () => fs.chmodSync(ownerDir(dataDir), 0o700),
        "restoring the permission of the owner folder"
      );
      fs.chmodSync(ownerDir(dataDir), 0o500);
    });
    const failure = await owner.rejection(
      owner.acquire(
        () => holdClusterUse(dataDir),
        "ends by itself",
        "holding the pipe"
      ),
      "CLUSTER_USE_FIXTURE"
    );
    expect(combinedParts(failure).map(failureCode)).toEqual([
      "EACCES",
      "EACCES",
    ]);
  }
);
