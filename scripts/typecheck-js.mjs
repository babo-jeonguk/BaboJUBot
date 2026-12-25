import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { invariantBroken } from "@babojubot/contracts/failure";
import ts from "typescript";
import { isJavaScript } from "./javascript-files.ts";

const repository = path.resolve(import.meta.dirname, "..");
/** 저장소 파일 목록(git ls-files) 한 번의 상한. 이 목록을 읽는 검사(verify:changed의 `configInputs` 등)의 시한은 이 이름으로 센다. */
export const fileListMs = 60_000;

export class ConfigUnreadable extends Error {
  name = "ConfigUnreadable";
  code = "CONFIG_UNREADABLE";
  /**
   * @param {string} file
   * @param {import("typescript").Diagnostic} diagnostic
   */
  constructor(file, diagnostic) {
    super(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"), {
      cause: diagnostic,
    });
    this.file = file;
  }
}

/** tsconfig를 tsc -p와 같이 읽는다. */
export function readConfig(file) {
  const parsed = ts.getParsedCommandLineOfConfigFile(file, undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new ConfigUnreadable(file, diagnostic);
    },
  });
  if (!parsed) invariantBroken(`${file}: not read`);
  return parsed;
}

export function isTypeScriptConfig(file) {
  return path.posix.matchesGlob(path.posix.basename(file), "*tsconfig*.json");
}

const relative = (root, file) =>
  path.relative(root, file).replaceAll("\\", "/");

/** git이 보는 저장소 파일(추적한 파일과 무시하지 않은 새 파일, 저장소 기준 경로). */
function repositoryFiles(root) {
  return execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: root,
      encoding: "utf8",
      timeout: fileListMs,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024 * 1024,
    }
  )
    .split("\0")
    .filter(Boolean);
}

/**
 * 설정은 패키지 전체를 덮으므로 git이 무시하는 파일(빌드 결과 `dist`, Rust `target`, 내려받은 모듈)은 뺀다.
 * 폴더를 하나씩 적어 빼면 새 빌드 폴더가 다시 들어온다.
 */
export function javaScriptConfigs(root = repository) {
  const files = repositoryFiles(root);
  const visible = new Set(files);
  return files
    .filter(isTypeScriptConfig)
    .map((file) => ({ file, parsed: readConfig(path.join(root, file)) }))
    .filter(({ parsed }) => parsed.options.checkJs === true)
    .map(({ file, parsed }) => ({
      file,
      parsed: {
        ...parsed,
        // 없는 파일은 무시하는 파일이 아니다. 남겨 두어 컴파일러가 없다고 알리게 한다.
        fileNames: parsed.fileNames.filter(
          (name) => visible.has(relative(root, name)) || !existsSync(name)
        ),
      },
    }));
}

export { isJavaScript };

export function configInputs(root = repository) {
  const inputs = new Set();
  for (const file of repositoryFiles(root).filter(isTypeScriptConfig)) {
    inputs.add(file);
    // tsc -p처럼 읽은 설정은 그 JSON 구문 트리를 configFile에 두고, 거기에 extends로 읽은 파일이 적힌다.
    const source = /** @type {ts.TsConfigSourceFile | undefined} */ (
      readConfig(path.join(root, file)).options.configFile
    );
    for (const extended of source?.extendedSourceFiles ?? [])
      inputs.add(relative(root, extended));
  }
  return inputs;
}

/** @typedef {{ code: "MULTIPLE_CONFIGS", file: string, configs: string[] } | { code: "NO_CONFIG", file: string, namesakes: string[] }} OwnershipProblem */

/** @param {OwnershipProblem} problem */
export function ownershipText(problem) {
  switch (problem.code) {
    case "MULTIPLE_CONFIGS":
      return `${problem.file}: ${problem.configs.length} JS checking tsconfigs include it (${problem.configs.join(", ")})`;
    case "NO_CONFIG":
      return `${problem.file}: no JS checking tsconfig includes it${problem.namesakes.length > 1 ? ` (TypeScript keeps one of ${problem.namesakes.join(", ")})` : ""}`;
    default: {
      /** @type {never} */
      const unknown = problem;
      return unknown;
    }
  }
}

/**
 * @param {{ errors: number, misowned: number }} counts
 */
export const summaryLine = ({ errors, misowned }) =>
  `JS type check: ${errors} errors, ${misowned} JS files not in exactly one JS checking tsconfig`;

/** @returns {OwnershipProblem[]} */
export function ownershipProblems(root = repository) {
  const javaScript = repositoryFiles(root).filter(isJavaScript);
  /** @type {Map<string, string[]>} JS 파일마다 그 파일을 고른 설정 */
  const owners = new Map(javaScript.map((file) => [file, []]));
  for (const { file, parsed } of javaScriptConfigs(root))
    for (const name of parsed.fileNames)
      owners.get(relative(root, name))?.push(file);
  const stem = (file) => file.slice(0, -path.posix.extname(file).length);
  return [...owners].flatMap(([file, configs]) => {
    /** @type {OwnershipProblem[]} */
    const problems = [];
    if (configs.length === 1) return problems;
    if (configs.length > 1)
      problems.push({
        code: "MULTIPLE_CONFIGS",
        file,
        configs: [...configs].sort(),
      });
    else {
      const namesakes = javaScript
        .filter((other) => stem(other) === stem(file))
        .sort();
      problems.push({ code: "NO_CONFIG", file, namesakes });
    }
    return problems;
  });
}

/**
 * 같은 프로그램의 TypeScript 파일은 패키지 typecheck가 엄격 설정으로 보므로 여기서는 보지 않는다(암시적 any를 끄면
 * TypeScript의 빈 배열 추론이 달라져, 엄격 설정에서 맞는 코드도 다르게 읽힌다).
 */
export function diagnosticsOf(root = repository) {
  return javaScriptConfigs(root).map(({ file, parsed }) => {
    const program = ts.createProgram({
      rootNames: parsed.fileNames,
      options: { ...parsed.options, incremental: false },
      configFileParsingDiagnostics: parsed.errors,
    });
    const programWide = [
      ...program.getConfigFileParsingDiagnostics(),
      ...program.getOptionsDiagnostics(),
      ...program.getGlobalDiagnostics(),
    ];
    const diagnostics = [
      ...programWide,
      ...parsed.fileNames.filter(isJavaScript).flatMap((name) => {
        const source = program.getSourceFile(name);
        // 읽지 못한 파일은 앞의 진단에 적혀 있다.
        if (!source && programWide.length > 0) return [];
        if (!source) invariantBroken(`${name}: not in the program of ${file}`);
        return [
          ...program.getSyntacticDiagnostics(source),
          ...program.getSemanticDiagnostics(source),
        ];
      }),
    ];
    return { file, diagnostics };
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const host = {
    getCanonicalFileName: (file) => file,
    getCurrentDirectory: () => repository,
    getNewLine: () => "\n",
  };
  const ownership = ownershipProblems();
  for (const problem of ownership) console.error(ownershipText(problem));
  let total = 0;
  for (const { file, diagnostics } of diagnosticsOf()) {
    total += diagnostics.length;
    if (diagnostics.length)
      process.stdout.write(
        ts.formatDiagnosticsWithColorAndContext(diagnostics, host)
      );
    console.log(`${file}: ${diagnostics.length} errors`);
  }
  if (total > 0 || ownership.length > 0) {
    console.error(summaryLine({ errors: total, misowned: ownership.length }));
    process.exitCode = 1;
  }
}
