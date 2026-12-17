// 문서 검사는 코드 지도 검사가 코드의 파일·이름 변경도 보므로 코드만 바뀌어도 늘 돌린다.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { hasErrorCode, orIfMissing } from "@babojubot/contracts";
import { addedJavaScript, isJavaScript, refusal } from "./javascript-files.ts";
import { configInputs, isTypeScriptConfig } from "./typecheck-js.mjs";
import {
  codeFormatNames,
  codeFormatPattern,
  isTestFile,
} from "./test-files.mjs";
import { afterOutput } from "./exit-after-output.ts";
import { moduleLoads } from "./module-imports.ts";
import { testSuites } from "./test-suites.ts";

export const gitCommandMs = 60_000;
const sharedSettings = new Set([
  "eslint.config.js",
  "tsconfig.base.json",
  "scripts/tsconfig.json",
  ".agents/tsconfig.json",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  // 시험 묶음 정의와 Vitest 묶음 설정: 모든 패키지의 Vitest 설정과 CI 판정이 읽는다.
  "scripts/test-suites.ts",
  "vitest.reports.ts",
  // eslint.config.js가 불러오는 모듈: 바꾸면 모든 파일의 lint 결과가 바뀐다.
  "scripts/test-files.mjs",
  "scripts/eslint-test-rules.mjs",
  "scripts/eslint-product-rules.mjs",
  "scripts/eslint-imports.mjs",
  "scripts/package-exports.ts",
  "scripts/comment-judgment.ts",
]);

const lintExtensions = new Set(codeFormatNames.map((format) => `.${format}`));
const ruleFile = new RegExp(
  `^scripts/(eslint-|lint-|[\\w-]+-lint-rules\\.test\\.${codeFormatPattern}$)`
);

function isShared(file) {
  return sharedSettings.has(file) || file.startsWith("patches/");
}

/** 뿌리 시험(pnpm test:root: boot-check, 시험 실패 종료 코드 확인)이 보는 파일. */
function isRootTestFile(file) {
  return /^scripts\/(boot-check|check-test-exit-code|fixtures\/test-exit-code\/)/.test(
    file
  );
}

/** pnpm check의 묶음(package.json의 check:*)과 그 묶음의 시험이 보는 파일. */
const checkGroups = [
  {
    name: "rules",
    owns: (file) => ruleFile.test(file),
  },
  {
    name: "agents",
    owns: (file) =>
      file.startsWith(".agents/") || file.startsWith(".opencode/"),
  },
  {
    name: "scripts",
    owns: (file) => file.startsWith("scripts/") || file.startsWith(".github/"),
  },
];

/**
 * check 묶음마다 그 묶음 시험(scripts/test-suites.ts의 `check-<묶음>`)이 상대 경로로, 이어서 불러오는 저장소 모듈.
 * @param {string} root
 * @returns {Map<string, Set<string>>}
 */
export function checkImports(root) {
  return new Map(
    checkGroups.map((group) => {
      const suite = testSuites.find(
        (candidate) => candidate.name === `check-${group.name}`
      );
      if (suite?.runner !== "node")
        throw new Error(
          `check group ${group.name} needs a node test suite named check-${group.name} in scripts/test-suites.ts`
        );
      return [group.name, loadedModules(root, suite.files)];
    })
  );
}

/**
 * 이름을 글자로 적은 불러오기를 코드 파일 안까지 따라간다. 이름을 계산해 불러오는 곳은 따라가지 않는다:
 * 이 계획은 로컬 검증의 부분집합이고, CI는 check 묶음을 늘 모두 돈다.
 */
function loadedModules(root, files) {
  const found = new Set();
  const pending = [...files];
  // 없는 파일은 불러올 것이 없다(시험 묶음 실행기가 없는 파일을 짚는다).
  const read = (file) =>
    orIfMissing(
      () => fs.readFileSync(path.join(root, file), "utf8"),
      hasErrorCode("ENOENT"),
      ""
    );
  for (let file = pending.pop(); file !== undefined; file = pending.pop())
    for (const specifier of moduleLoads(file, read(file)).specifiers) {
      if (!specifier.startsWith(".")) continue;
      const module = path.posix.join(path.posix.dirname(file), specifier);
      if (found.has(module)) continue;
      found.add(module);
      if (lintExtensions.has(path.extname(module))) pending.push(module);
    }
  return found;
}

/** @typedef {{ exists?: (file: string) => boolean, tests?: boolean, configInputs?: Set<string>, checkImports?: Map<string, Set<string>> }} PlanOptions */

/**
 * @param {string[]} files
 * @param {Record<string, { dir: string, deps: string[] }>} graph
 * @param {PlanOptions} [options]
 */
export function plan(
  files,
  graph,
  {
    exists = () => true,
    tests = false,
    configInputs = new Set(),
    checkImports = new Map(),
  } = {}
) {
  const changed = [...new Set(files)].sort();

  if (changed.some(isShared))
    return [
      "pnpm lint",
      "pnpm typecheck",
      "pnpm check",
      ...(tests ? ["pnpm test"] : []),
    ];

  // 뿌리 패키지(dir ".")는 파일 주인이 아니다. 그 패키지가 쓰는 패키지가 바뀌면 scripts·.agents의 시험이 영향을 받는다.
  const root = Object.entries(graph).find(([, pkg]) => pkg.dir === ".")?.[0];
  const directories = Object.entries(graph)
    .filter(([name]) => name !== root)
    .map(([name, pkg]) => ({ name, dir: pkg.dir }))
    .sort((a, b) => b.dir.length - a.dir.length);

  const direct = new Map();
  const lintFiles = [];
  for (const file of changed) {
    if (file.endsWith(".md")) continue;

    if (lintExtensions.has(path.extname(file)) && exists(file))
      lintFiles.push(file);

    const owner = directories.find(({ dir }) => file.startsWith(`${dir}/`));
    if (!owner) continue;

    const kind = isTestFile(file) ? "test" : "full";
    if (kind === "full" || direct.get(owner.name) !== "full")
      direct.set(owner.name, kind);
  }

  /** @type {Map<string, string[]>} */
  const reverse = new Map(Object.keys(graph).map((name) => [name, []]));
  for (const [name, pkg] of Object.entries(graph))
    for (const dependency of pkg.deps) reverse.get(dependency)?.push(name);

  const closure = (seeds) => {
    const seen = new Set(seeds);
    const pending = [...seeds];
    while (pending.length) {
      const name = pending.pop();
      for (const user of reverse.get(name) ?? [])
        if (!seen.has(user)) {
          seen.add(user);
          pending.push(user);
        }
    }
    return seen;
  };

  const full = closure(
    [...direct].filter(([, kind]) => kind === "full").map(([name]) => name)
  );
  const test = closure(
    [...direct].filter(([, kind]) => kind === "test").map(([name]) => name)
  );
  for (const name of full) test.delete(name);

  const quote = (file) =>
    /^[\w./@+-]+$/.test(file) ? file : `'${file.replaceAll("'", "'\\''")}'`;

  const commands = [];
  if (lintFiles.length)
    commands.push(
      `pnpm exec eslint --no-warn-ignored ${lintFiles.map((file) => quote(file)).join(" ")}`
    );
  const affected = new Set([...full, ...test]);
  for (const name of [...affected].sort())
    if (name !== root)
      commands.push(
        `pnpm --filter ${name} run ${full.has(name) ? "typecheck" : "typecheck:test"}`
      );
  // typecheck:tools·typecheck:js는 패키지의 TypeScript를 가져오므로 코드 파일이나 설정이 바뀌면(지운 것 포함) 돈다.
  // 무엇이 바뀐 파일을 가져오는지는 고르지 않는다.
  if (
    changed.some(
      (file) =>
        lintExtensions.has(path.extname(file)) ||
        isTypeScriptConfig(file) ||
        configInputs.has(file)
    )
  )
    commands.push("pnpm typecheck:tools", "pnpm typecheck:js");
  commands.push("pnpm check:docs", "pnpm check:comments");
  // 묶음 폴더의 파일은 앞 묶음이 가져가 두 번 세지 않는다(lint 규칙 파일은 scripts 묶음을 부르지 않는다).
  // 다른 묶음 시험이 불러오는 모듈은 그 묶음도 부른다.
  const owner = (file) => checkGroups.find((group) => group.owns(file));
  for (const group of checkGroups)
    if (
      changed.some(
        (file) =>
          owner(file) === group || checkImports.get(group.name)?.has(file)
      ) ||
      (root !== undefined && affected.has(root))
    )
      commands.push(`pnpm check:${group.name}`);
  if (tests) {
    const packages = [...affected].filter((name) => name !== root).sort();
    if (packages.length)
      commands.push(
        `pnpm ${packages.map((name) => `--filter ${name}`).join(" ")} run test`
      );
    if (
      (root !== undefined && affected.has(root)) ||
      changed.some(isRootTestFile)
    )
      commands.push("pnpm test:root");
  }
  return commands;
}

export function readGraph(root) {
  const rootJson = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8")
  );
  // 이름은 package.json에서 온다. 대입 대신 Object.fromEntries로 만들어 어떤 이름이든 그 이름의 속성이 된다.
  /** @type {[string, { dir: string, deps: string[] }][]} */
  const packages = [
    [rootJson.name, { dir: ".", deps: workspaceDeps(rootJson) }],
  ];
  for (const group of ["apps", "packages"]) {
    const folder = path.join(root, group);
    const missing = hasErrorCode("ENOENT");
    const entries = orIfMissing(
      () => fs.readdirSync(folder, { withFileTypes: true }),
      missing,
      []
    );
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const packageFile = path.join(folder, entry.name, "package.json");
      const text = orIfMissing(
        () => fs.readFileSync(packageFile, "utf8"),
        missing,
        undefined
      );
      if (text === undefined) continue;
      const packageJson = JSON.parse(text);
      packages.push([
        packageJson.name,
        { dir: `${group}/${entry.name}`, deps: workspaceDeps(packageJson) },
      ]);
    }
  }
  return Object.fromEntries(packages);
}

function workspaceDeps(packageJson) {
  const dependencies = {
    ...packageJson.dependencies,
    ...packageJson.devDependencies,
  };
  return Object.entries(dependencies)
    .filter(
      ([, version]) =>
        typeof version === "string" && version.startsWith("workspace:")
    )
    .map(([name]) => name)
    .sort();
}

/** @typedef {{ code: "BASE_NEEDS_VALUE" } | { code: "UNKNOWN_OPTION", argument: string }} VerifyUsageDetail */

/** @type {readonly VerifyUsageDetail["code"][]} */
export const usageCodes = ["BASE_NEEDS_VALUE", "UNKNOWN_OPTION"];

/** @param {VerifyUsageDetail} detail */
function usageText(detail) {
  switch (detail.code) {
    case "BASE_NEEDS_VALUE":
      return "--base requires a value";
    case "UNKNOWN_OPTION":
      return `unknown option: ${detail.argument}`;
    default: {
      /** @type {never} */
      const unknown = detail;
      return unknown;
    }
  }
}

/** @param {VerifyUsageDetail} detail */
export const renderUsage = (detail) => `${usageText(detail)}\n`;

/** @param {readonly string[]} files */
export const renderNewJavaScript = (files) =>
  files.map((file) => `${refusal(file)}\n`).join("");

/** @typedef {{ code: "NOT_A_REPOSITORY", message: string } | { code: "BASE_UNCOMPARABLE", base: string, message: string } | { code: "COMMAND_NOT_FINISHED", command: string, message: string } | { code: "COMMAND_SIGNALED", command: string, signal: string }} VerifyFailure */

/** @type {readonly VerifyFailure["code"][]} */
export const failureCodes = [
  "NOT_A_REPOSITORY",
  "BASE_UNCOMPARABLE",
  "COMMAND_NOT_FINISHED",
  "COMMAND_SIGNALED",
];

/** @param {VerifyFailure} failure */
export function failureText(failure) {
  switch (failure.code) {
    case "NOT_A_REPOSITORY":
      return `not inside a Git repository (${failure.message})`;
    case "BASE_UNCOMPARABLE":
      return `cannot compare HEAD with ${failure.base} (${failure.message})`;
    case "COMMAND_NOT_FINISHED":
      return `${failure.command}: ${failure.message}`;
    case "COMMAND_SIGNALED":
      return `${failure.command}: stopped by ${failure.signal}`;
    default: {
      /** @type {never} */
      const unknown = failure;
      return unknown;
    }
  }
}

/** @param {readonly string[]} failedCommands */
export const renderOutcome = (failedCommands) =>
  failedCommands.length
    ? `${["실패한 명령:", ...failedCommands].join("\n")}\n`
    : "모든 검사를 통과했습니다.\n";

export class VerifyUsage extends Error {
  name = "VerifyUsage";
  /** @param {VerifyUsageDetail} detail */
  constructor(detail) {
    super(usageText(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * @param {VerifyFailure} failure
 * @returns {Promise<number>}
 */
async function fail(failure) {
  console.error(failureText(failure));
  return afterOutput(2);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  let base = "origin/main";
  let dryRun = false;
  let tests = false;
  try {
    for (let index = 2; index < process.argv.length; index += 1) {
      const argument = process.argv[index];
      if (argument === undefined) continue;
      if (argument === "--") continue;
      if (argument === "--dry-run") {
        dryRun = true;
        continue;
      }
      if (argument === "--tests") {
        tests = true;
        continue;
      }
      if (argument === "--base") {
        const value = process.argv[index + 1];
        if (value === undefined)
          throw new VerifyUsage({ code: "BASE_NEEDS_VALUE" });
        base = value;
        index += 1;
        continue;
      }
      throw new VerifyUsage({ code: "UNKNOWN_OPTION", argument });
    }
  } catch (error) {
    if (!(error instanceof VerifyUsage)) throw error;
    process.stderr.write(renderUsage(error.detail));
    process.exit(await afterOutput(2));
  }

  let root;
  try {
    root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: gitCommandMs,
      killSignal: "SIGKILL",
    }).trim();
  } catch (error) {
    process.exit(
      await fail({
        code: "NOT_A_REPOSITORY",
        message: error instanceof Error ? error.message : String(error),
      })
    );
  }

  const git = (...args) =>
    execFileSync("git", ["-c", "core.quotePath=false", ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: gitCommandMs,
      killSignal: "SIGKILL",
    });
  let comparison;
  try {
    comparison = git("merge-base", "HEAD", base).trim();
  } catch (error) {
    process.exit(
      await fail({
        code: "BASE_UNCOMPARABLE",
        base,
        message: error instanceof Error ? error.message : String(error),
      })
    );
  }

  // 경로 목록은 NUL 구분(-z)으로 읽는다. 줄 단위 출력은 줄바꿈·따옴표·탭이 든 이름을 따옴표로 감싸 이스케이프한다.
  const paths = (output) => output.split("\0").filter(Boolean);
  const untracked = paths(
    git("ls-files", "-z", "--others", "--exclude-standard")
  );
  // CI의 changes job과 같은 기준(merge-base, 이름 바꾸기 포함)에 아직 git이 추적하지 않는 파일을 더한다.
  const added = [
    ...addedJavaScript(
      git("diff", "-z", "--name-status", "--find-renames", comparison)
    ),
    ...untracked.filter(isJavaScript),
  ];
  if (added.length) {
    process.stderr.write(renderNewJavaScript(added));
    process.exit(await afterOutput(1));
  }

  const files = [
    ...new Set([
      ...paths(git("diff", "-z", "--name-only", "--no-renames", comparison)),
      ...untracked,
    ]),
  ];
  const exists = (file) => fs.existsSync(path.join(root, file));
  const commands = plan(files, readGraph(root), {
    exists,
    tests,
    configInputs: configInputs(root),
    checkImports: checkImports(root),
  });

  if (dryRun) {
    for (const command of commands) console.log(command);
    process.exit(await afterOutput(0));
  }

  console.log(`바뀐 파일 ${files.length}개 → 검사 ${commands.length}개`);
  for (const command of commands) console.log(command);

  const failed = [];
  for (const command of commands) {
    // 검사 하나가 멈춰도 나머지를 돌리고 끝나도록 상한을 둔다. 전체 시험·타입 검사도 이 안에 끝난다.
    const result = spawnSync(command, {
      cwd: root,
      shell: true,
      stdio: "inherit",
      timeout: 30 * 60_000,
      killSignal: "SIGKILL",
    });
    // 상한을 넘기면 오류(ETIMEDOUT)로, 밖에서 받은 신호는 그 신호로 원인을 남긴다. 둘 다 종료 코드가 없어 실패로 센다.
    if (result.error)
      console.error(
        failureText({
          code: "COMMAND_NOT_FINISHED",
          command,
          message: result.error.message,
        })
      );
    else if (result.signal)
      console.error(
        failureText({
          code: "COMMAND_SIGNALED",
          command,
          signal: result.signal,
        })
      );
    if (result.status !== 0) failed.push(command);
  }

  if (failed.length) process.exitCode = 1;
  process.stdout.write(renderOutcome(failed));
}
