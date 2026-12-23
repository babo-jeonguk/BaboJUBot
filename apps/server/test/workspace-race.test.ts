import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { failureOf, sameAs, testFolders } from "@babojubot/process/testing";
import {
  pinnedOutcomes,
  PinnedRunFailure,
  realScratch,
  runPinned,
  runPinnedAll,
  gapText,
  linkUse,
  volumeFeatures,
} from "./files-volume.ts";
import path from "node:path";
import { expect, it } from "vitest";
import { readerExit, Workspaces } from "../src/workspace.ts";
import { unused } from "./stand-ins.ts";
import { acquireTreeCall, allOwned } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 한 물결의 시도 폴더와 두 조직 폴더를 채우기까지. */
    WORKSPACE_RACE_PREPARE: Record<string, never>;
  }
}

const folders = testFolders({ tier: "process" });

// 링크로 바꿔치는 시험은 링크를 만들 수 없는 파일 시스템(FAT32)에서 건너뛴다. 폴더째 옮겨 바꾸는 시험은 그대로 돈다.
const lacks = await volumeFeatures();
// 없다는 근거가 있는 기능만 건너뛰고, 확인하지 못한 기능은 그 원래 오류로 이 파일을 실패시킨다.
const withLinks = it.skipIf(linkUse(lacks.symlink) === "n/a");
/** `outside`면 바깥 폴더(`root/outside`)와 그 파일도 같은 묶음에서 만든다. */
async function fill(root: string, outside = false) {
  const base = path.join(root, "organizations");
  const mine = path.join(base, "organization-one/shared/dir");
  const other = path.join(base, "organization-two/shared/dir");
  const away = path.join(root, "outside");
  await allOwned<unknown>([
    mkdir(mine, { recursive: true }),
    mkdir(other, { recursive: true }),
    ...(outside ? [mkdir(away)] : []),
  ]);
  await allOwned([
    writeFile(path.join(mine, "a.md"), "MINE"),
    writeFile(path.join(other, "a.md"), "FOREIGN"),
    ...["organization-one", "organization-two"].map((id) =>
      writeFile(
        path.join(base, id, "workspace-identity.json"),
        JSON.stringify({ version: 1, organizationId: id })
      )
    ),
    ...(outside ? [writeFile(path.join(away, "a.md"), "OUTSIDE")] : []),
  ]);
  return { root, base, mine, other };
}
async function organizations() {
  const root = await realScratch(folders, "babojubot-race-");
  return folders.step("WORKSPACE_RACE_PREPARE", () => fill(root));
}
// 읽는 프로세스의 파일 작업(작업 폴더 옮기기와 node:fs/promises의 확인·열기) 앞마다 한 단계씩 센다.
const interrupt = `{
  const fs = process.getBuiltinModule("node:fs");
  const plan = JSON.parse(process.env.PLAN);
  let step = 0, busy = false;
  const quietly = (work) => {
    busy = true;
    try { work(); } catch {}
    busy = false;
  };
  const tick = () => {
    if (busy) return;
    step++;
    if (step === plan.swapAt)
      quietly(() => {
        fs.renameSync(plan.from, plan.from + "-kept");
        if (plan.kind === "move") fs.renameSync(plan.to, plan.from);
        else fs.symlinkSync(plan.to, plan.from, plan.kind);
      });
    if (step === plan.restoreAt)
      quietly(() => {
        if (plan.kind === "move") fs.renameSync(plan.from, plan.to);
        else fs.unlinkSync(plan.from);
        fs.renameSync(plan.from + "-kept", plan.from);
      });
  };
  for (const name of ["lstat", "stat", "open", "readlink"]) {
    const real = fs.promises[name];
    fs.promises[name] = (...args) => { tick(); return real(...args); };
  }
  const chdir = process.chdir;
  process.chdir = (directory) => { tick(); chdir(directory); };
}
`;
const launch = (
  cwd: string,
  preload: string,
  plan: Record<string, unknown>,
  requested = "dir/a.md"
) => ({ cwd, preload, requested, plan });
const run = async (
  cwd: string,
  preload: string,
  plan: Record<string, unknown>,
  requested = "dir/a.md"
) => {
  const { code, bytes } = await runPinned(
    folders,
    launch(cwd, preload, plan, requested)
  );
  return { code, content: bytes?.toString("utf8") ?? null };
};
/** 읽는 프로세스의 파일 작업 수(`interrupt`가 세는 단계). 바꿔치기는 그 앞마다 넣어 본다. */
const steps = 26;
/** 모든 바꿔치기 시점(필요하면 원상 복구 시점까지). `steps`개 시점에서 351개다. */
const plans = () => {
  const all: { swapAt: number; restoreAt: number }[] = [];
  for (let swapAt = 1; swapAt <= steps; swapAt++)
    for (let restoreAt = swapAt + 1; restoreAt <= steps + 1; restoreAt++)
      all.push({ swapAt, restoreAt });
  return all;
};
/**
 * 바꿔치기 계획을 나누는 시험 단위 수. 계획은 서로 독립이라, 차례 번호의 나머지로 나눠 단위마다 27개씩 고르게 갖는다. 그러면 단위마다
 * 바꿔치기 시점이 처음부터 끝까지 섞여, 단위마다 거부와 원래 내용 읽기가 모두 나온다(헛돌지 않음 검사가 단위마다 선다. Linux에서 잰 단위의
 * 가장 적은 수는 거부 3·원래 내용 10).
 */
const raceUnits = 13;
const units = Array.from({ length: raceUnits }, (_, unit) => unit);
const unitPlans = (unit: number) =>
  plans().filter((_, index) => index % raceUnits === unit);
/** 함께 도는 실행 수. 한 단위의 실행을 이만큼씩 한 차례로 함께 돌고, 차례 수는 ceil(실행 수 / raceWorkers)다. */
const raceWorkers = 8;
type Filled = Awaited<ReturnType<typeof fill>>;
/** 한 단위의 시도마다 새 폴더와 두 조직 폴더. 지울 폴더는 단위 폴더 하나라 정리 기한(폴더마다 지우기 시한)이 시도 수만큼 늘지 않는다. */
const unitTries = async () => {
  const unit = await realScratch(folders, "babojubot-race-");
  return <T>(
    items: readonly T[],
    outside: (item: T) => boolean,
    launches: (item: T, filled: Filled) => ReturnType<typeof launch>
  ) => inWaves(unit, items, outside, launches);
};
/** 결과는 받은 차례대로다. 물결마다 시도 폴더를 모두 준비한 뒤 읽는 프로세스를 함께 띄운다. */
async function inWaves<T>(
  unit: string,
  items: readonly T[],
  outside: (item: T) => boolean,
  launches: (item: T, filled: Filled) => ReturnType<typeof launch>
) {
  const results: { code: number | string; content: string | null }[] = [];
  for (let at = 0; at < items.length; at += raceWorkers) {
    const slice = items.slice(at, at + raceWorkers);
    const tries = await folders.step("WORKSPACE_RACE_PREPARE", () =>
      allOwned(
        slice.map(async (item) =>
          fill(await mkdtemp(path.join(unit, "try-")), outside(item))
        )
      )
    );
    const runs = await runPinnedAll(
      folders,
      slice.map((item, index) => launches(item, tries[index]!))
    );
    for (const result of runs)
      results.push({
        code: result.code,
        content: result.bytes?.toString("utf8") ?? null,
      });
  }
  return results;
}
function knownReaderExit(
  code: (typeof readerExit)[keyof typeof readerExit]
): boolean {
  switch (code) {
    case readerExit.changed:
    case readerExit.notFile:
    case readerExit.tooLarge:
    case readerExit.hardLink:
    case readerExit.identity:
    case readerExit.notFound:
    case readerExit.unreadable:
    case readerExit.linkLoop:
    case readerExit.outside:
      return true;
    case readerExit.failed:
      return false;
  }
}
const known: unknown[] = Object.values(readerExit).filter(knownReaderExit);

it("reports a run that rejected together with another run that did not start, each with its place", async () => {
  const unconfirmed = new Error("the tree's end was not confirmed");
  const spawnFailure = new Error("spawn EMFILE");
  await expect(
    pinnedOutcomes([
      { status: "rejected", reason: unconfirmed },
      {
        status: "fulfilled",
        value: { started: false, error: spawnFailure, reason: "EMFILE" },
      },
    ])
  ).rejects.toEqual(
    failureOf(AggregateError, {
      errors: [
        failureOf(PinnedRunFailure, {
          detail: { code: "RUN_REJECTED", index: 0 },
          cause: sameAs(unconfirmed),
        }),
        failureOf(PinnedRunFailure, {
          detail: { code: "NOT_STARTED", index: 1, reason: "EMFILE" },
          cause: sameAs(spawnFailure),
        }),
      ],
    })
  );
});

it("reads the file when nothing changes", async () => {
  const { root } = await organizations();
  const read = (relative: string) =>
    folders.within(
      acquireTreeCall(
        folders,
        () =>
          new Workspaces(root, unused("db")).readArtifact(
            "organization-one",
            relative
          ),
        `the read of ${relative}`
      ),
      "SERVER_TREE_CALL"
    );
  expect(await read("dir/a.md")).toMatchObject({
    ok: true,
    snapshot: { content: "MINE" },
  });
});

const swapped = [
  ["a folder in the path", "shared/dir", "shared/dir", "dir"],
  ["the whole organization folder", ".", ".", "move"],
  ["the organization folder", "shared", "shared", "dir"],
  ["the file itself", "shared/dir/a.md", "shared/dir/a.md", "file"],
] as const;
// 바꿔치기 종류마다 계획 단위마다 한 시험이다(계획 27개, 시도마다 폴더를 새로 만든다).
it.for(
  swapped.flatMap(([label, from, to, kind]) =>
    units.map((unit) => ({ label, from, to, kind, unit }))
  )
)(
  "never reads another organization's file when $label is swapped at any moment (plans $unit of 13)",
  async ({ from, to, kind, unit }, context) => {
    if (kind !== "move" && linkUse(lacks.symlink) === "n/a")
      context.skip(`no links on this file system (${gapText(lacks.symlink)})`);
    const tries = await unitTries();
    const results = await tries(
      unitPlans(unit),
      () => false,
      (plan, { base }) =>
        launch(base, interrupt, {
          ...plan,
          from: path.join(base, "organization-one", from),
          to: path.join(base, "organization-two", to),
          kind,
        })
    );
    const contents = results.map((result) => result.content);
    expect(contents).not.toContain("FOREIGN");
    // 시험이 헛돌지 않았는지 본다. 일부는 거부되고, 일부는 고정된 뒤라 원래 내용을 읽는다.
    expect(contents).toContain(null);
    expect(contents).toContain("MINE");
    expect(
      results.filter(({ code }) => code !== 0 && !known.includes(code))
    ).toEqual([]);
  }
);

// 바깥에 폴더와 파일이 있을 때와 아무것도 없을 때를 같은 시점의 바꿔치기로 비교한다. 계획 단위마다 한 시험이다(계획 27개 × 바깥 있음·없음).
withLinks.for(units)(
  "answers the same whether or not anything is outside when a folder in the path turns into a link leading out at any moment (plans %d of 13)",
  async (unit) => {
    const items = unitPlans(unit).flatMap((plan) => [
      { plan, present: true },
      { plan, present: false },
    ]);
    const tries = await unitTries();
    const results = await tries(
      items,
      ({ present }) => present,
      ({ plan }, { root, base }) =>
        launch(base, interrupt, {
          ...plan,
          from: path.join(base, "organization-one", "shared", "dir"),
          to: path.join(root, "outside"),
          kind: "dir",
        })
    );
    const answers = new Map<
      string,
      { code: unknown; content: string | null }[]
    >();
    results.forEach((result, at) => {
      const key = JSON.stringify(items[at]!.plan);
      answers.set(key, [...(answers.get(key) ?? []), result]);
    });
    const all = [...answers.values()].flat();
    expect(all.map((answer) => answer.content)).not.toContain("OUTSIDE");
    expect(all.map((answer) => answer.code)).toContain(0);
    expect(all.map((answer) => answer.code)).toContain(readerExit.changed);
    expect(
      all.filter((answer) => !known.includes(answer.code) && answer.code !== 0)
    ).toEqual([]);
    const differing = [...answers.entries()].filter(
      ([, [first, second]]) => JSON.stringify(first) !== JSON.stringify(second)
    );
    // Windows는 작업 폴더를 경로 문자열로 기억해, 바깥 링크로 바꿨다가 곧바로 되돌리면 바깥 폴더가 있을 때만 들어간 뒤 원래 폴더를 읽는다.
    // Node에는 폴더 핸들 기준으로 여는 기능이 없어, 바깥 유무에 따른 답의 차이는 Windows에서 확인하지 않는다.
    // 다른 조직·바깥의 내용을 읽지 않는다는 위 검사는 Windows에서도 돈다.
    if (process.platform !== "win32") expect(differing).toEqual([]);
  }
);

const vanish = `{
  const fs = process.getBuiltinModule("node:fs");
  const plan = JSON.parse(process.env.PLAN);
  const lstat = fs.promises.lstat;
  let done = false;
  fs.promises.lstat = async (...args) => {
    const info = await lstat(...args);
    if (!done && args[0] === plan.name && info.isSymbolicLink()) {
      done = true;
      fs.unlinkSync(plan.path);
      if (plan.then === "file") fs.writeFileSync(plan.path, "REPLACED");
      if (plan.then === "folder") fs.mkdirSync(plan.path);
    }
    return info;
  };
}
`;
withLinks.each(["gone", "file", "folder"])(
  "names a link that is %s right after it is seen as a changed file, not a server error",
  async (then) => {
    const { base } = await organizations();
    const link = path.join(base, "organization-one", "shared", "link.md");
    await folders.step("WORKSPACE_RACE_PREPARE", () =>
      symlink(path.join("dir", "a.md"), link)
    );
    expect(await run(base, "", {}, "link.md")).toEqual({
      code: 0,
      content: "MINE",
    });
    expect(
      await run(base, vanish, { name: "link.md", path: link, then }, "link.md")
    ).toEqual({ code: readerExit.changed, content: null });
  }
);
