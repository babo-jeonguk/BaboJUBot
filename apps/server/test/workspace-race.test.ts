import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { testFolders } from "@babojubot/process/testing";
import {
  featureGaps,
  folderOwner,
  pinnedRunStepMs,
  realScratch,
  runPinned,
} from "./files-volume.ts";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { readerExit, Workspaces } from "../src/workspace.ts";
import { unused } from "./stand-ins.ts";
import {
  allOwned,
  ownedTreeCall,
  pinnedReadMs,
  readTestMs,
  workspaceFolderMs,
} from "./support.ts";
import { within } from "@babojubot/process/test-support";

// 경로를 확인하는 사이에 폴더나 파일을 바꿔치기해도 다른 조직의 파일을 읽지 않는다.
// 읽는 프로세스의 파일 작업 앞뒤 모든 시점에 바꿔치기(필요하면 원상 복구까지)를 넣어 본다.
/** 시험마다의 폴더 정리. 폴더와 그 안에서 도는 읽는 프로세스의 끝을 함께 맡는다(`files-volume.ts` `runPinned`). */
const folders = testFolders(afterEach, folderOwner);

// 링크로 바꿔치는 시험은 링크를 만들 수 없는 파일 시스템(FAT32)에서 건너뛴다. 폴더째 옮겨 바꾸는 시험은 그대로 돈다.
const lacks = await featureGaps();
const withLinks = it.skipIf(lacks.symlink !== "");
/** 두 조직의 작업 폴더. `into`를 주면 그 폴더를 쓰고(단위의 시도 하나), 주지 않으면 소유자에게서 새 폴더를 얻는다. */
async function organizations(into?: string) {
  const root = into ?? (await realScratch(folders, "babojubot-race-"));
  const base = path.join(root, "organizations");
  const mine = path.join(base, "organization-one/shared/dir");
  const other = path.join(base, "organization-two/shared/dir");
  await mkdir(mine, { recursive: true });
  await mkdir(other, { recursive: true });
  await writeFile(path.join(mine, "a.md"), "MINE");
  await writeFile(path.join(other, "a.md"), "FOREIGN");
  for (const id of ["organization-one", "organization-two"])
    await writeFile(
      path.join(base, id, "workspace-identity.json"),
      JSON.stringify({ version: 1, organizationId: id })
    );
  return { root, base, mine, other };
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
/** 한 번 읽어 본 결과. 끝난 코드(성공이면 0)와 읽은 내용이다. */
const run = async (
  cwd: string,
  preload: string,
  plan: Record<string, unknown>,
  requested = "dir/a.md"
) => {
  const { code, bytes } = await runPinned(folders, cwd, preload, {
    requested,
    plan,
  });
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
/**
 * 실행 `runs`개를 `raceWorkers`개씩 차례로 도는 시험의 러너 시한(보고 없이 끊는 시한). 단위 폴더 하나를 얻은 뒤, 차례마다 시도 폴더
 * 만들기(폴더 단계 `workspaceFolderMs`)와 읽는 프로세스(`pinnedRunStepMs`: 시한과 끝 확인) 한 단계씩이다.
 */
const raceTestMs = (runs: number) => {
  const turns = Math.ceil(runs / raceWorkers);
  return readTestMs(0, 1 + turns) + turns * pinnedRunStepMs;
};
/**
 * 한 단위의 시도마다 새 폴더. 단위 폴더 하나만 소유자에게서 얻고 시도는 그 안에 만든다: 소유자가 지우는 폴더가 하나라, 정리 기한
 * (폴더마다 지우기 시한)이 시도 수만큼 늘지 않는다.
 */
const unitTries = async () => {
  const unit = await realScratch(folders, "babojubot-race-");
  // 시도 폴더 하나를 만드는 폴더 단계다(`workspaceFolderMs` 안에 끝나지 않으면 무엇을 기다렸는지 밝혀 실패한다).
  return () =>
    within(
      mkdtemp(path.join(unit, "try-")),
      workspaceFolderMs,
      "a try folder was not made"
    );
};
/**
 * 실행을 `raceWorkers`개씩 한 차례로 함께 돌고(`allOwned`: 그 차례의 실패를 모두 알림), 한 차례가 끝나면 다음 차례를 돈다. 결과는 받은
 * 차례대로다. 차례 수가 실행 수에서 정해지므로 러너 시한(`raceTestMs`)이 그 수를 그대로 센다.
 */
async function inWaves<T, R>(
  items: readonly T[],
  work: (item: T) => Promise<R>
) {
  const results: R[] = [];
  for (let at = 0; at < items.length; at += raceWorkers)
    results.push(
      ...(await allOwned(items.slice(at, at + raceWorkers).map(work)))
    );
  return results;
}
/** 종료 코드 하나가 "아는 거부"인지 정한다: `failed`만 거부가 아니다. */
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

it(
  "reads the file when nothing changes",
  async () => {
    const { root } = await organizations();
    // 읽기는 안에서 읽는 프로세스 트리를 돌린다: 소유자가 얻고 같은 이름의 상한으로 기다린다(`ownedTreeCall`).
    const read = (relative: string) =>
      ownedTreeCall(
        folders,
        () =>
          new Workspaces(root, unused("db")).readArtifact(
            "organization-one",
            relative
          ),
        `the read of ${relative}`,
        pinnedReadMs
      );
    expect(await read("dir/a.md")).toMatchObject({
      ok: true,
      snapshot: { content: "MINE" },
    });
  },
  readTestMs(1)
);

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
  { timeout: raceTestMs(Math.ceil(plans().length / raceUnits)) },
  async ({ from, to, kind, unit }, context) => {
    if (kind !== "move" && lacks.symlink)
      context.skip(`no links on this file system (${lacks.symlink})`);
    const tryFolder = await unitTries();
    const results = await inWaves(unitPlans(unit), async (plan) => {
      const { base } = await organizations(await tryFolder());
      return run(base, interrupt, {
        ...plan,
        from: path.join(base, "organization-one", from),
        to: path.join(base, "organization-two", to),
        kind,
      });
    });
    const contents = results.map((result) => result.content);
    expect(contents).not.toContain("FOREIGN");
    // 시험이 헛돌지 않았는지 본다. 일부는 거부되고, 일부는 고정된 뒤라 원래 내용을 읽는다.
    expect(contents).toContain(null);
    expect(contents).toContain("MINE");
    // 거부는 알려진 거부로만 끝나야 하며, 예상하지 못한 오류(`failed`)나 잡히지 않은 예외가 아니다.
    expect(
      results.filter(({ code }) => code !== 0 && !known.includes(code))
    ).toEqual([]);
  }
);

// 경로를 한 칸씩 풀어 가는 사이에 지나온 폴더를 바깥으로 가는 링크로 바꿔도, 답이 바깥에 무엇이 있는지에 따라
// 달라지지 않는다. 바깥에 폴더와 파일이 있을 때와 아무것도 없을 때를 같은 시점의 바꿔치기로 비교한다(PR #131 리뷰 2회차 S2).
// 계획 단위마다 한 시험이다(계획 27개 × 바깥 있음·없음).
withLinks.for(units)(
  "answers the same whether or not anything is outside when a folder in the path turns into a link leading out at any moment (plans %d of 13)",
  { timeout: raceTestMs(2 * Math.ceil(plans().length / raceUnits)) },
  async (unit) => {
    const answers = new Map<
      string,
      { code: unknown; content: string | null }[]
    >();
    const tryFolder = await unitTries();
    await inWaves(
      unitPlans(unit).flatMap((plan) => [
        { plan, present: true },
        { plan, present: false },
      ]),
      async ({ plan, present }) => {
        const { root, base } = await organizations(await tryFolder());
        const outside = path.join(root, "outside");
        if (present) {
          await mkdir(outside);
          await writeFile(path.join(outside, "a.md"), "OUTSIDE");
        }
        const result = await run(base, interrupt, {
          ...plan,
          from: path.join(base, "organization-one", "shared", "dir"),
          to: outside,
          kind: "dir",
        });
        const key = JSON.stringify(plan);
        answers.set(key, [...(answers.get(key) ?? []), result]);
      }
    );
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
    // Windows는 작업 폴더를 경로 문자열로 기억해, 바깥 링크로 바꿨다가 곧바로 되돌리면 바깥 폴더가 있을 때만 들어간 뒤
    // 원래 폴더를 읽는다. Node에는 폴더 핸들 기준으로 여는 기능이 없어 막지 못한다. Windows는 Docker 격리를 지원하지 않아
    // 에이전트가 서버와 같은 사용자로 바깥을 직접 볼 수 있으므로 이 차이는 경계가 아니다(docs/providers.md 격리 실행).
    // 다른 조직·바깥의 내용을 읽지 않는다는 위 검사는 Windows에서도 돈다.
    if (process.platform !== "win32") expect(differing).toEqual([]);
  }
);

// 링크를 링크로 확인한 바로 뒤에 그 링크가 사라지거나 다른 것으로 바뀌면 파일이 바뀐 것이다. 서버 오류가 아니다(리뷰 2회차 P3).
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
  "names a link that is %s right after it is seen as a changed file",
  async (then) => {
    const { base } = await organizations();
    const link = path.join(base, "organization-one", "shared", "link.md");
    await symlink(path.join("dir", "a.md"), link);
    expect(await run(base, "", {}, "link.md")).toEqual({
      code: 0,
      content: "MINE",
    });
    expect(
      await run(base, vanish, { name: "link.md", path: link, then }, "link.md")
    ).toEqual({ code: readerExit.changed, content: null });
  },
  // 폴더 단계 둘(조직 폴더·링크 만들기)과 읽는 프로세스 둘
  readTestMs(0, 2) + 2 * pinnedRunStepMs
);
