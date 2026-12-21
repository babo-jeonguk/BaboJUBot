// 추적하는 시험 파일마다 대역 factory가 불러오는 파일이 대역 대상에 값으로 닿는지 본다(mock-loads.ts).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type ModuleSource, mockLoadCycles } from "./mock-loads.ts";
import { resolvePackageEntries } from "./package-exports.ts";
import { isTestFile } from "./test-files.mjs";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

const git = (...args: string[]) =>
  execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30_000,
    killSignal: "SIGKILL",
  });

const tracked = git("ls-files", "-z").split("\0").filter(Boolean);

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

const testFiles = tracked.filter(
  (file) =>
    isTestFile(file) &&
    existsSync(path.join(root, file)) &&
    readFileSync(path.join(root, file), "utf8").includes("vi.mock(")
);
const cycles = testFiles.flatMap((file) =>
  mockLoadCycles(path.join(root, file), source)
);
for (const cycle of cycles) console.error(cycle.message);
console.log(
  `checked the vi.mock factories of ${testFiles.length} test files: ${cycles.length} load cycle(s)`
);
if (testFiles.length === 0 || cycles.length > 0) process.exitCode = 1;
