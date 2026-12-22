// 추적하는 시험 파일마다 대역 factory가 불러오는 파일이 대역 대상에 값으로 닿는지 본다(mock-loads.ts).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  analyzeMockLoads,
  type MockLoadCycle,
  type ModuleSource,
} from "./mock-loads.ts";
import { resolvePackageEntries } from "./package-exports.ts";
import { isTestFile } from "./test-files.mjs";
import { isTestInput } from "./test-suites.ts";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

/** 저장소 파일 목록에서 일부러 결과를 보는 시험 입력(fixtures)을 뺀 시험 파일. */
export function checkedTestFiles(files: readonly string[]): string[] {
  return files.filter((file) => isTestFile(file) && !isTestInput(file));
}

class EntryRefused extends Error {
  override name = "EntryRefused";
  readonly code = "ENTRY_REFUSED";
  readonly specifier: string;
  readonly refused: string;
  constructor(specifier: string, refused: string) {
    super(`${specifier} could not be resolved (${refused})`);
    this.specifier = specifier;
    this.refused = refused;
  }
}

export type MockLoadCheck = {
  files: number;
  diagnostics: MockLoadCycle[];
};

/** 시험 파일마다 AST에서 `vi.mock`·`vi.doMock` 부름을 찾아 factory의 고리를 모은다. */
export function checkMockLoads(
  testFiles: readonly string[],
  source: ModuleSource
): MockLoadCheck {
  let files = 0;
  const diagnostics: MockLoadCycle[] = [];
  for (const file of testFiles) {
    const analysis = analyzeMockLoads(file, source);
    if (analysis.mockCalls > 0) files += 1;
    diagnostics.push(...analysis.cycles);
  }
  return { files, diagnostics };
}

function main() {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30_000,
      killSignal: "SIGKILL",
    });

  const tracked = git("ls-files", "-z").split("\0").filter(Boolean);
  const deleted = new Set(
    git("ls-files", "-z", "--deleted").split("\0").filter(Boolean)
  );

  /** 저장소 안 패키지의 이름과 폴더. */
  const workspaces = new Map(
    tracked
      .filter((file) => path.basename(file) === "package.json")
      .flatMap((file) => {
        const manifest: unknown = JSON.parse(
          readFileSync(path.join(root, file), "utf8")
        );
        return typeof manifest === "object" &&
          manifest !== null &&
          "name" in manifest &&
          typeof manifest.name === "string"
          ? [[manifest.name, path.join(root, path.dirname(file))] as const]
          : [];
      })
  );

  /** 저장소 안 패키지의 입구 이름(`<이름>` 또는 `<이름>/<입구>`)을 그 패키지와 입구로 나눈다. */
  const workspaceEntry = (specifier: string) => {
    for (const [name, folder] of workspaces)
      if (specifier === name || specifier.startsWith(`${name}/`))
        return {
          name,
          folder,
          entry: specifier === name ? "." : `.${specifier.slice(name.length)}`,
        };
    return undefined;
  };

  const source: ModuleSource = {
    read: (file) => readFileSync(file, "utf8"),
    resolve: (from, specifier) => {
      if (specifier.startsWith(".") || path.isAbsolute(specifier))
        return { file: path.resolve(path.dirname(from), specifier) };
      if (isBuiltin(specifier)) return { outside: specifier };
      const workspace = workspaceEntry(specifier);
      if (workspace === undefined) return { outside: specifier };
      const resolved = resolvePackageEntries(workspace.folder, workspace.name, [
        workspace.entry,
      ]).get(workspace.entry);
      if (resolved === undefined || "refused" in resolved)
        throw new EntryRefused(specifier, resolved?.refused ?? "no answer");
      return { file: resolved.file };
    },
  };

  const testFiles = checkedTestFiles(tracked)
    // 작업 폴더에서 지운 추적 파일만 git이 알려 준 대로 뺀다. 나머지를 읽지 못하면 검사가 실패한다.
    .filter((file) => !deleted.has(file))
    .map((file) => path.join(root, file));
  const { files, diagnostics } = checkMockLoads(testFiles, source);
  for (const each of diagnostics)
    console.error(`${each.code}: ${each.message}`);
  console.log(
    `checked the vi.mock factories of ${files} test files: ${diagnostics.length} finding(s)`
  );
  if (files === 0 || diagnostics.length > 0) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
