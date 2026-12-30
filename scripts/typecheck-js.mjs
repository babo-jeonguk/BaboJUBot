import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { invariantBroken } from "@babojubot/contracts/failure";
import ts from "typescript";
import { repositoryFiles } from "./git.ts";
import { isJavaScript } from "./javascript-files.ts";

const repository = path.resolve(import.meta.dirname, "..");
/** @type {import("./git.ts").GitPlace} */
const here = { root: repository };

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

/**
 * 설정은 패키지 전체를 덮으므로 git이 무시하는 파일(빌드 결과 `dist`, Rust `target`, 내려받은 모듈)은 뺀다.
 * 폴더를 하나씩 적어 빼면 새 빌드 폴더가 다시 들어온다.
 */
export function javaScriptConfigs(place = here) {
  const { root } = place;
  const files = repositoryFiles(place);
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

export function configInputs(place = here) {
  const { root } = place;
  const inputs = new Set();
  for (const file of repositoryFiles(place).filter(isTypeScriptConfig)) {
    inputs.add(file);
    // tsc -p처럼 읽은 설정은 그 JSON 구문 트리를 configFile에 두고, 거기에 extends로 읽은 파일이 적힌다.
    const { configFile } = readConfig(path.join(root, file)).options;
    if (
      typeof configFile === "object" &&
      configFile !== null &&
      "extendedSourceFiles" in configFile
    )
      for (const extended of configFile.extendedSourceFiles ?? [])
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
export function ownershipProblems(place = here) {
  const { root } = place;
  const javaScript = repositoryFiles(place).filter(isJavaScript);
  /** @type {Map<string, string[]>} JS 파일마다 그 파일을 고른 설정 */
  const owners = new Map(javaScript.map((file) => [file, []]));
  for (const { file, parsed } of javaScriptConfigs(place))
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
 * 설정마다의 컴파일러 host를 만드는 함수. 여러 설정이 읽는 파일은 한 번만 해석한다. 같은 해석인지는 파일 이름이 아니라
 * TypeScript의 등록부가 설정 값·모듈 형식·파일 종류로 정한다.
 * @returns {(options: import("typescript").CompilerOptions) => import("typescript").CompilerHost}
 */
function sharingHosts() {
  const registry = ts.createDocumentRegistry(ts.sys.useCaseSensitiveFileNames);
  return (options) => {
    const host = ts.createCompilerHost(options);
    const settings = {
      ...host,
      getCompilationSettings: () => options,
      getCompilerHost: () => host,
    };
    const readAlone = host.getSourceFile;
    host.getSourceFile = (file, language, onError, fresh) => {
      const text = host.readFile(file);
      if (fresh || text === undefined)
        return readAlone(file, language, onError, fresh);
      return registry.acquireDocument(
        file,
        settings,
        ts.ScriptSnapshot.fromString(text),
        // 판 이름이 글 자체라, 도는 사이 바뀐 파일은 다시 해석한다.
        text,
        undefined,
        language
      );
    };
    return host;
  };
}

/**
 * 같은 프로그램의 TypeScript 파일은 패키지 typecheck가 엄격 설정으로 보므로 여기서는 보지 않는다(암시적 any를 끄면
 * TypeScript의 빈 배열 추론이 달라져, 엄격 설정에서 맞는 코드도 다르게 읽힌다).
 */
export function diagnosticsOf(place = here) {
  const hostFor = sharingHosts();
  return javaScriptConfigs(place).map(({ file, parsed }) => {
    const options = { ...parsed.options, incremental: false };
    const program = ts.createProgram({
      rootNames: parsed.fileNames,
      options,
      host: hostFor(options),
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
