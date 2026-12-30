import {
  Stats,
  mkdirSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { Workspaces } from "../src/workspace.ts";
import { acquireTreeCall } from "./support.ts";
import { present } from "@babojubot/contracts/testing";
import { unusedDatabase } from "@babojubot/db/testing";
import { folderHolds, realClock } from "@babojubot/process";
import { testFolders } from "@babojubot/process/testing";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 폴더와 조직 표식, 읽을 파일을 준비하기까지. */
    RESOLVE_PREPARE: Record<string, never>;
  }
}

// 서버 프로세스가 경로를 풀면서 본 위치를 남기고, 본 바로 뒤에 바꿔치기를 넣는다.
// 경로는 고정한 폴더에서 읽는 프로세스 안에서만 풀어야 한다. 서버 프로세스가 경로로 한 칸씩 보면 그 사이의 바꿔치기로 바깥을 보게 된다.
const probe = vi.hoisted(() => ({
  seen: [] as string[],
  after: undefined as
    ((name: string, target: string, result: unknown) => void) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  /** 불린 순간의 칸(`seen`, `after`)을 받는다. await 뒤에 다시 찾으면 그 사이 afterEach가 바꾼 다음 시험의 것을 부른다. */
  const look = async <T>(
    name: string,
    target: unknown,
    { seen, after }: typeof probe,
    real: () => Promise<T>
  ) => {
    seen.push(String(target));
    const result = await real();
    after?.(name, String(target), result);
    return result;
  };
  const watched = {
    lstat: (...args: Parameters<typeof actual.lstat>) =>
      look("lstat", args[0], { seen: probe.seen, after: probe.after }, () =>
        actual.lstat(...args)
      ),
    stat: (...args: Parameters<typeof actual.stat>) =>
      look("stat", args[0], { seen: probe.seen, after: probe.after }, () =>
        actual.stat(...args)
      ),
    readlink: (...args: Parameters<typeof actual.readlink>) =>
      look("readlink", args[0], { seen: probe.seen, after: probe.after }, () =>
        actual.readlink(...args)
      ),
    realpath: (...args: Parameters<typeof actual.realpath>) =>
      look("realpath", args[0], { seen: probe.seen, after: probe.after }, () =>
        actual.realpath(...args)
      ),
    readFile: (...args: Parameters<typeof actual.readFile>) =>
      look("readFile", args[0], { seen: probe.seen, after: probe.after }, () =>
        actual.readFile(...args)
      ),
    open: (...args: Parameters<typeof actual.open>) =>
      look("open", args[0], { seen: probe.seen, after: probe.after }, () =>
        actual.open(...args)
      ),
    opendir: (...args: Parameters<typeof actual.opendir>) =>
      look("opendir", args[0], { seen: probe.seen, after: probe.after }, () =>
        actual.opendir(...args)
      ),
    readdir: (...args: Parameters<typeof actual.readdir>) =>
      look("readdir", args[0], { seen: probe.seen, after: probe.after }, () =>
        actual.readdir(...args)
      ),
    access: (...args: Parameters<typeof actual.access>) =>
      look("access", args[0], { seen: probe.seen, after: probe.after }, () =>
        actual.access(...args)
      ),
  };
  return { ...actual, ...watched, default: { ...actual, ...watched } };
});

const folders = testFolders({ tier: "process" });
const org = "organization-one";
async function folder() {
  const made = await folders.within(
    folders.make("babojubot-resolve-"),
    "SERVER_WORKSPACE"
  );
  // 끄기를 읽기보다 먼저 맡겨, 그 폴더를 읽는 호출이 끝난 것을 확인한 뒤에 바꿔치기를 끈다.
  folders.restore(() => {
    probe.after = undefined;
  }, "turning the swap off");
  const root = await folders.step("RESOLVE_PREPARE", async () => {
    const real = await realpath(made);
    const inside = path.join(real, "organizations", org, "shared");
    await mkdir(path.join(inside, "dir"), { recursive: true });
    await writeFile(
      path.join(inside, "..", "workspace-identity.json"),
      JSON.stringify({ version: 1, organizationId: org })
    );
    await writeFile(path.join(inside, "dir", "a.md"), "MINE");
    return real;
  });
  const shared = path.join(root, "organizations", org, "shared");
  return { root, shared };
}
/**
 * 읽은 결과(본문 또는 거부 이유)와, 서버 프로세스가 조직 폴더 안에서 본 위치(`looked`), 대역이 기록한 서버 프로세스의 모든 경로
 * (`recorded`, 대역이 서버의 호출을 실제로 기록하는지 보는 양성 대조).
 */
async function read(root: string, requested: string) {
  probe.seen = [];
  // 읽는 프로세스는 제품 상한 안에 끝나고, 서버가 그 끝을 받아 답하기까지 서버 작업 하나다.
  const result = await folders.within(
    acquireTreeCall(
      folders,
      () =>
        new Workspaces(root, unusedDatabase(), realClock).readArtifact(
          org,
          requested
        ),
      `the read of ${requested}`
    ),
    "SERVER_TREE_CALL"
  );
  const organization = path.join(root, "organizations", org);
  const looked = probe.seen.filter((seen) => folderHolds(organization, seen));
  return {
    answer: result.ok ? result.snapshot.content : result.refusal,
    looked,
    recorded: [...probe.seen],
  };
}

it("answers the same whether or not anything is outside when a folder in the path turns into a link leading out", async () => {
  const answers: string[] = [];
  // 두 읽기는 차례로 돈다: 바꿔치기 대역(`probe`)이 파일 하나에 하나뿐이라 읽기마다 그 상태를 새로 건다.
  for (const hasOutside of [true, false]) {
    const { root, shared } = await folder();
    const outside = path.join(root, "outside");
    if (hasOutside)
      await folders.step("RESOLVE_PREPARE", async () => {
        await mkdir(outside);
        await writeFile(path.join(outside, "a.md"), "OUTSIDE");
      });
    const dir = path.join(shared, "dir");
    const swappedAt: string[] = [];
    probe.after = (name, target) => {
      if (swappedAt.length || name !== "lstat" || target !== dir) return;
      swappedAt.push(target);
      renameSync(dir, `${dir}-kept`);
      symlinkSync(outside, dir, "dir");
    };
    const { answer, looked, recorded } = await read(root, "dir/a.md");
    // 양성 대조: 대역은 서버 프로세스의 호출을 기록한다(조직 폴더 바깥의 `organizations`를 푼 것). 그래서 아래 빈 `looked`는 기록이
    // 없어서가 아니라 서버 프로세스가 조직 폴더 안을 보지 않아서다.
    expect(recorded).toContain(path.join(root, "organizations"));
    expect(looked).toEqual([]);
    // 바꿔치기는 서버 프로세스가 그 폴더를 `lstat`할 때만 난다(회귀 때만 생기는 장면). 지금은 보지 않으므로 나지 않았다.
    expect(swappedAt).toEqual([]);
    answers.push(answer);
  }
  expect(answers[0]).toBe(answers[1]);
  expect(answers).not.toContain("OUTSIDE");
});

it.each([
  ["gone", () => {}],
  ["a file", (link: string) => writeFileSync(link, "REPLACED")],
  ["a folder", (link: string) => mkdirSync(link)],
] as const)(
  "answers a link that is %s right after it is seen without a server error",
  async (_name, replace) => {
    const { root, shared } = await folder();
    const link = path.join(shared, "link.md");
    await folders.step("RESOLVE_PREPARE", () =>
      symlink(path.join("dir", "a.md"), link)
    );
    const replacedAt: string[] = [];
    probe.after = (name, target, result) => {
      if (replacedAt.length || name !== "lstat" || target !== link) return;
      const seen = present(
        result instanceof Stats ? result : undefined,
        "what lstat saw"
      );
      if (!seen.isSymbolicLink()) return;
      replacedAt.push(target);
      unlinkSync(link);
      replace(link);
    };
    const { answer, looked, recorded } = await read(root, "link.md");
    // 양성 대조(위 시험과 같음).
    expect(recorded).toContain(path.join(root, "organizations"));
    expect(looked).toEqual([]);
    // 바꿔치기는 서버 프로세스가 그 링크를 `lstat`할 때만 난다(회귀 때만 생기는 장면). 지금은 보지 않으므로 나지 않았다.
    expect(replacedAt).toEqual([]);
    expect(["MINE", "file_changed"]).toContain(answer);
  }
);
