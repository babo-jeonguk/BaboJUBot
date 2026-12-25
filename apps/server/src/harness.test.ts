import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { SkillFrontmatterRefused } from "@babojubot/core";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import { z } from "zod";
import { HarnessInvalid, leadRoleOf, loadHarnessLibrary } from "./harness.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 하네스 폴더와 그 파일을 만들기까지. */
    HARNESS_PREPARE: Record<string, never>;
    /** 하네스 폴더를 모두 읽거나 거절하기까지. */
    HARNESS_LOAD: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });

const skill = (name: string) =>
  `---\nname: ${name}\ndescription: 시험\n---\n본문\n`;
const role = (skills: string[], agent = "worker") =>
  JSON.stringify({ label: "시험", agent, skills });

/** 폴더 셋을 늘 만들고 `files`를 그 안에 쓴다. */
async function harness(files: Record<string, string>) {
  const dir = await owner.within(owner.make("harness-"), "HARNESS_PREPARE");
  await owner.step("HARNESS_PREPARE", async () => {
    for (const kind of ["roles", "skills", "templates"])
      await mkdir(path.join(dir, kind));
    for (const [relative, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, relative)), { recursive: true });
      await writeFile(path.join(dir, relative), content);
    }
  });
  return dir;
}

const loading = (dir: string) =>
  owner.acquire(
    () => loadHarnessLibrary(dir),
    "ends by itself",
    "reading the harness"
  );

/** 어느 자리가 틀렸는지 남긴 스키마의 거절. */
const schemaRefusal = (at: string[]) =>
  failureOf(z.ZodError, { issues: [expect.objectContaining({ path: at })] });

it.each<{
  what: string;
  files: Record<string, string>;
  at: string;
  cause?: unknown;
}>([
  {
    what: "a directory name outside the naming rule",
    files: { "skills/Bad_Name/SKILL.md": skill("bad") },
    at: "skills/Bad_Name",
    cause: schemaRefusal([]),
  },
  {
    what: "a role whose field has a wrong value",
    files: { "roles/one/role.json": role([], "boss") },
    at: "roles/one/role.json",
    cause: schemaRefusal(["agent"]),
  },
  {
    what: "a skill that names itself something else",
    files: { "skills/one/SKILL.md": skill("two") },
    at: "skills/one/SKILL.md",
  },
  {
    what: "a role with a skill that is not there",
    files: {
      "roles/one/role.json": role(["gone"]),
      "roles/one/AGENTS.md": "역할",
      "roles/one/SOUL.md": "성격",
    },
    at: "roles/one/role.json",
  },
])("refuses a harness with $what", async ({ files, at, cause }) => {
  const dir = await harness(files);
  const refused = await owner.rejection(loading(dir), "HARNESS_LOAD");
  expect(refused).toEqual(
    failureOf(HarnessInvalid, {
      code: "HARNESS_INVALID",
      at,
      ...(cause !== undefined && { cause }),
    })
  );
});

it("keeps why an instruction file could not be used", async () => {
  const dir = await harness({ "skills/one/SKILL.md": "본문만 있다" });
  const refused = await owner.rejection(loading(dir), "HARNESS_LOAD");
  expect(refused).toEqual(
    failureOf(HarnessInvalid, {
      code: "HARNESS_INVALID",
      at: "skills/one/SKILL.md",
      cause: failureOf(SkillFrontmatterRefused, {
        code: "frontmatter_missing",
      }),
    })
  );
});

it("names the file whose JSON is broken and keeps why", async () => {
  const dir = await harness({ "roles/one/role.json": "{" });
  const refused = await owner.rejection(loading(dir), "HARNESS_LOAD");
  expect(refused).toEqual(
    failureOf(HarnessInvalid, {
      code: "HARNESS_INVALID",
      at: "roles/one/role.json",
      cause: failureOf(SyntaxError, {}),
    })
  );
});

it("refuses a harness whose lead role is not a Lead", async () => {
  const dir = await harness({
    "roles/lead/role.json": role([]),
    "roles/lead/AGENTS.md": "역할",
    "roles/lead/SOUL.md": "성격",
  });
  const library = await owner.within(loading(dir), "HARNESS_LOAD");
  expect(() => leadRoleOf(library)).toThrow(
    failureOf(HarnessInvalid, {
      code: "HARNESS_INVALID",
      at: "roles/lead",
    })
  );
});
