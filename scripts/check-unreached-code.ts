// 추적하는 제품·개발 스크립트 파일로 프로그램을 만들어, 시험만 쓰거나 아무도 쓰지 않는 제품 선언을 알린다(unreached-code.ts).
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { codeFormatPattern, fakePrograms, isTestFile } from "./test-files.mjs";
import { analyzeUnreached, type Role } from "./unreached-code.ts";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const codeFile = new RegExp(`\\.${codeFormatPattern}$`);
const productFile = /^(?:apps|packages)\/[^/]+\/src\/|^docker\//;

/** 저장소 파일의 몫. 시험, 시험 도움과 가짜 프로그램은 몫이 없다. */
export function roleOf(file: string): Role | undefined {
  if (!codeFile.test(file) || file.endsWith(".d.ts")) return undefined;
  if (
    isTestFile(file) ||
    fakePrograms.some((pattern) => path.matchesGlob(file, pattern))
  )
    return undefined;
  return productFile.test(file) ? "product" : "tool";
}

/** 앱과 도구를 한 프로그램에 담는 설정. 형이 맞는지는 typecheck가 본다. */
export const compilerOptions: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2023,
  lib: ["lib.es2024.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  jsx: ts.JsxEmit.ReactJSX,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  allowImportingTsExtensions: true,
  resolveJsonModule: true,
  allowJs: true,
  types: ["node"],
};

function main() {
  const tracked = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30_000,
    killSignal: "SIGKILL",
  })
    .split("\0")
    .filter((file) => roleOf(file) !== undefined)
    .map((file) => path.join(root, file))
    // 작업 폴더에서 지운 추적 파일은 프로그램에 없다.
    .filter((file) => existsSync(file));
  const { declarations, entered, unreached } = analyzeUnreached(
    ts.createProgram(tracked, compilerOptions),
    (file) => roleOf(path.relative(root, file).split(path.sep).join("/")),
    root
  );
  for (const each of unreached) console.error(`${each.code}: ${each.message}`);
  console.log(
    `checked ${declarations} product declarations of ${tracked.length} files: ${unreached.length} finding(s)`
  );
  if (declarations === 0 || entered === 0 || unreached.length > 0)
    process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
