import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { orgToolNames } from "@babojubot/contracts";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { listHarnessLibrary, loadHarnessLibrary } from "./harness.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 저장소의 지침 파일이나 폴더 하나를 읽기까지. */
    HARNESS_INSTRUCTIONS_READ: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });
const harnessDir = path.resolve(import.meta.dirname, "../../../harness");
const hangul = /[ㄱ-ㆎ가-힣]/;

/** 에이전트가 읽는 지침: Role 문서·Soul·Skill. */
const instructionFiles = () =>
  owner.step("HARNESS_INSTRUCTIONS_READ", async () => {
    const files: string[] = [];
    for (const kind of ["roles", "skills"])
      for (const name of await readdir(path.join(harnessDir, kind)))
        for (const file of await readdir(path.join(harnessDir, kind, name)))
          if (file.endsWith(".md")) files.push(path.join(kind, name, file));
    return files;
  });
const instructionText = (file: string) =>
  owner.step("HARNESS_INSTRUCTIONS_READ", () =>
    readFile(path.join(harnessDir, file), "utf8")
  );

describe("harness library instructions", () => {
  it("are written in English and name only tools that exist", async () => {
    const files = await instructionFiles();
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const content = await instructionText(file);
      expect(content, file).not.toMatch(hangul);
      for (const [, name] of content.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g))
        expect(orgToolNames, `${file}: ${name}`).toContain(name);
    }
  });

  it("still load as a valid library with Korean labels for the Owner", async () => {
    const library = listHarnessLibrary(await loadHarnessLibrary(harnessDir));
    expect(library.roles.map((r) => r.label)).toContain("연구원");
    expect(library.templates.map((t) => t.label)).toContain("기본 연구 흐름");
  });

  it("tell every Role to write for the Owner in Korean", async () => {
    const roles = await owner.step("HARNESS_INSTRUCTIONS_READ", () =>
      readdir(path.join(harnessDir, "roles"))
    );
    for (const role of roles)
      expect(
        await instructionText(path.join("roles", role, "AGENTS.md")),
        role
      ).toMatch(/^## Language\n\n.*in Korean/m);
  });
});
