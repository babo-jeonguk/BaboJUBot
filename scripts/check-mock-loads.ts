// 추적하는 시험 파일마다 대역 factory가 불러오는 파일이 대역 대상에 값으로 닿는지 본다(mock-loads.ts).
import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { trackedFiles } from "./git.ts";
import {
  mockLoadAnalysis,
  type MockLoadCycle,
  type ModuleSource,
} from "./mock-loads.ts";
import { workspaceResolver } from "./package-exports.ts";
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
  const analyze = mockLoadAnalysis(source);
  let files = 0;
  const diagnostics: MockLoadCycle[] = [];
  for (const file of testFiles) {
    const analysis = analyze(file);
    if (analysis.mockCalls > 0) files += 1;
    diagnostics.push(...analysis.cycles);
  }
  return { files, diagnostics };
}

function main() {
  const tracked = trackedFiles({ root });

  const workspaceFile = workspaceResolver(
    root,
    tracked.filter((file) => path.basename(file) === "package.json")
  );

  const source: ModuleSource = {
    read: (file) => readFileSync(file, "utf8"),
    resolve: (from, specifier) => {
      if (specifier.startsWith(".") || path.isAbsolute(specifier))
        return { file: path.resolve(path.dirname(from), specifier) };
      if (isBuiltin(specifier)) return { outside: specifier };
      const resolved = workspaceFile(specifier);
      if (resolved === undefined) return { outside: specifier };
      if ("refused" in resolved)
        throw new EntryRefused(specifier, resolved.refused);
      return { file: resolved.file };
    },
  };

  const testFiles = checkedTestFiles(tracked).map((file) =>
    path.join(root, file)
  );
  const { files, diagnostics } = checkMockLoads(testFiles, source);
  for (const each of diagnostics)
    console.error(`${each.code}: ${each.message}`);
  console.log(
    `checked the mock factories of ${files} test files: ${diagnostics.length} finding(s)`
  );
  if (files === 0 || diagnostics.length > 0) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
