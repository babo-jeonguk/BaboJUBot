import { realClock } from "./clock.ts";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { readCommand } from "./bounded-command.ts";
import { failureOf } from "./failure-of-support.ts";
import {
  SwapRaceFailure,
  swapRacePreload,
  swapRaceRounds,
  type SwapRacePlan,
  type SwapRaceStep,
} from "./swap-race-support.ts";
import { testFolders } from "./test-folders.ts";
import { fileLinks } from "./test-support.ts";
import { reportAfter, stageTierMs } from "./test-tiers.ts";
import { needs } from "./vitest-needs-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 바꿔치기 시험의 폴더와 파일을 만들거나 읽는 단계. */
    SWAP_RACE_FILES: Record<string, never>;
    /** 바꿔치기를 끼운 프로그램 한 번을 끝까지 기다리는 단계. */
    SWAP_RACE_RUN: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

const judged = <T>(judge: () => Promise<T>) =>
  owner.step("SWAP_RACE_FILES", judge);

async function scene() {
  const root = await owner.within(
    owner.make("babojubot-swap-race-"),
    "SWAP_RACE_FILES"
  );
  const from = path.join(root, "from");
  const to = path.join(root, "to");
  const record = path.join(root, "record.json");
  await owner.step("SWAP_RACE_FILES", async () => {
    for (const [folder, text] of [
      [from, "FROM"],
      [to, "TO"],
    ] as const) {
      await mkdir(folder);
      await writeFile(path.join(folder, "a"), text);
    }
  });
  return { root, from, to, record };
}

/** `a`의 확인을 세 번(단계 셋) 하고, 그때마다 읽은 내용을 낸다. */
const reads = `
  const fs = await import("node:fs/promises");
  const { readFileSync } = await import("node:fs");
  for (let at = 0; at < 3; at++) {
    await fs.stat(process.env.FILE);
    console.log(readFileSync(process.env.FILE, "utf8"));
  }
`;
const race = (plan: SwapRacePlan) =>
  owner.step(
    "SWAP_RACE_RUN",
    () =>
      readCommand(
        process.execPath,
        ["--import", swapRacePreload, "--input-type=module", "-e", reads],
        {
          limitMs: stageTierMs.step,
          maxOutputBytes: 4096,
          env: {
            ...process.env,
            FILE: path.join(plan.from, "a"),
            PLAN: JSON.stringify(plan),
          },
          clock: realClock,
        }
      ),
    { cap: reportAfter(stageTierMs.step) }
  );

// 링크를 두는 바꿔치기만 링크 권한이 필요하다.
for (const [kind, options] of [
  ["dir", needs(fileLinks())],
  ["move", {}],
] as const)
  it(
    `swaps and restores at the planned steps and records both (${kind})`,
    options,
    async () => {
      const { from, to, record } = await scene();
      const { code, stdout } = await race({
        ...{ from, to, record, kind },
        ...{ swapAt: 2, restoreAt: 3, watched: ["stat"] },
      });
      expect({ code, read: stdout.split("\n") }).toEqual({
        code: 0,
        read: ["FROM", "TO", "FROM", ""],
      });
      expect(await judged(() => swapRaceRounds([record]))).toEqual([
        { steps: 3, swap: { state: "done" }, restore: { state: "done" } },
      ]);
      // 되돌린 뒤에는 두 폴더가 처음 자리에 있다.
      expect(
        await owner.step("SWAP_RACE_FILES", () =>
          readFile(path.join(to, "a"), "utf8")
        )
      ).toBe("TO");
    }
  );

it("fails a round whose swap did not work", async () => {
  const { root, from, record } = await scene();
  const { stdout } = await race({
    ...{ from, to: path.join(root, "missing"), record, kind: "move" },
    ...{ swapAt: 3, restoreAt: 4, watched: ["stat"] },
  });
  expect(stdout.split("\n").slice(0, 2)).toEqual(["FROM", "FROM"]);
  await judged(() =>
    expect(swapRaceRounds([record])).rejects.toEqual(
      failureOf(SwapRaceFailure, {
        detail: {
          code: "STEP_FAILED",
          round: 0,
          step: "swap",
          completed: 1,
          reason: "ENOENT",
        },
        cause: {
          state: "failed",
          completed: 1,
          code: "ENOENT",
          message: expect.stringContaining("ENOENT"),
        },
      })
    )
  );
});

const done: SwapRaceStep = { state: "done" };
const missed: SwapRaceStep = { state: "not_reached" };
const heldAfter = (completed: number): SwapRaceStep => ({
  state: "failed",
  completed,
  code: "EBUSY",
  message: "held",
});
const held = heldAfter(0);
const written = async (
  ...rounds: { swap: SwapRaceStep; restore: SwapRaceStep }[]
) => {
  const root = await owner.within(
    owner.make("babojubot-swap-race-"),
    "SWAP_RACE_FILES"
  );
  return owner.step("SWAP_RACE_FILES", () =>
    Promise.all(
      rounds.map(async (round, at) => {
        const file = path.join(root, `${at}.json`);
        await writeFile(file, JSON.stringify({ steps: 1, ...round }));
        return file;
      })
    )
  );
};

it("fails a batch that never swapped, and a round that left no record", async () => {
  const never = await written({ swap: missed, restore: missed });
  const swapped = await written({ swap: done, restore: missed });
  await judged(() =>
    expect(swapRaceRounds(never)).rejects.toEqual(
      failureOf(SwapRaceFailure, {
        detail: { code: "NEVER_SWAPPED", rounds: 1 },
      })
    )
  );
  await judged(() =>
    expect(
      swapRaceRounds([...swapped, ...swapped.map((file) => `${file}-none`)])
    ).rejects.toEqual(
      failureOf(SwapRaceFailure, { detail: { code: "NO_RECORD", round: 1 } })
    )
  );
});

it("takes a held folder for a race that cannot happen only on Windows, and still wants one swap", async () => {
  const records = await written(
    { swap: held, restore: missed },
    { swap: done, restore: held }
  );
  await judged(() =>
    expect(swapRaceRounds(records, "win32")).resolves.toHaveLength(2)
  );
  await judged(() =>
    expect(swapRaceRounds(records.slice(0, 1), "win32")).rejects.toMatchObject({
      code: "NEVER_SWAPPED",
    })
  );
  await judged(() =>
    expect(swapRaceRounds(records.slice(0, 1), "linux")).rejects.toMatchObject({
      code: "STEP_FAILED",
    })
  );
});

it.each(["swap", "restore"] as const)(
  "fails a %s that stopped halfway on every system",
  async (step) => {
    const records = await written(
      { swap: done, restore: done },
      { swap: done, restore: missed, [step]: heldAfter(1) }
    );
    for (const platform of ["win32", "linux", "darwin"] as const)
      await judged(() =>
        expect(swapRaceRounds(records, platform)).rejects.toEqual(
          failureOf(SwapRaceFailure, {
            detail: {
              code: "STEP_FAILED",
              round: 1,
              step,
              completed: 1,
              reason: "EBUSY",
            },
          })
        )
      );
  }
);
