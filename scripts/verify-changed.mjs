// 바뀐 파일을 보고 돌릴 검사 명령을 정해 실행한다. `pnpm verify:changed -- --dry-run`은 명령만 출력한다.
// 공용 설정이 바뀌면 전체 lint·typecheck·check를, 패키지 파일이 바뀌면 그 패키지와 그 패키지를 쓰는 패키지의
// typecheck(제품 코드는 전체, 시험 코드는 시험 쪽)를, 코드 파일이나 JS 검사기가 읽는 설정이 바뀌면 패키지 밖 코드의 타입 검사(pnpm typecheck:tools·typecheck:js)를 고른다. pnpm check는 묶음으로 나눠, 문서 검사는 늘 돌리고(코드 지도 검사가
// 코드의 파일·이름 변경도 보므로 코드만 바뀌어도 돈다) 나머지 묶음은 그 묶음의 시험이 보는 파일이나 저장소 뿌리(scripts·.agents)가 쓰는 패키지가 바뀌었을 때만 돌린다.
// `--tests`는 완료 검사용으로, 같은 범위의 패키지 시험과 (뿌리에 닿으면) 뿌리 시험(pnpm test:root)을 더한다.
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

/**
 * git 명령 한 번(저장소 뿌리 찾기, 기준 비교, 파일 목록·차이)의 상한. 시험은 이 이름으로 이 도구의 git 단계를 센다. 저장소 뿌리 찾기는
 * 따로 30 s였으나 같은 뜻의 git 한 번이라 이 이름 하나로 모은다(긴 쪽, 평소 시간은 그대로).
 */
export const gitCommandMs = 60_000;
const sharedSettings = new Set([
  "eslint.config.js",
  "tsconfig.base.json",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "scripts/test-files.mjs",
  // 시험 묶음 정의와 Vitest 묶음 설정: 모든 패키지의 Vitest 설정과 CI 판정이 읽는다.
  "scripts/test-suites.ts",
  "vitest.reports.ts",
  "scripts/eslint-test-rules.mjs",
  "scripts/eslint-product-rules.mjs",
  "scripts/tsconfig.json",
  ".agents/tsconfig.json",
]);

/** lint가 검사하는 형식(eslint.config.js와 같은 목록). */
const lintExtensions = new Set(codeFormatNames.map((format) => `.${format}`));
/** lint 규칙과 그 시험. */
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

/**
 * pnpm check의 묶음(package.json의 check:*)과 그 묶음의 시험이 보는 파일. 모든 묶음은 뿌리가 쓰는 패키지가 바뀌었을 때도 돈다
 * (lint 규칙 시험도 workspace 패키지의 package.json·파일 자리로 판정하고 @babojubot/process를 쓴다).
 */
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
 * @param {string[]} files 바뀐 파일(저장소 기준 경로)
 * @param {Record<string, { dir: string, deps: string[] }>} graph workspace 패키지와 그 의존성
 * @param {{ exists?: (file: string) => boolean, tests?: boolean, configInputs?: Set<string> }} [options]
 *   configInputs: JS 검사기가 읽는 설정 파일(scripts/typecheck-js.mjs `configInputs`). 이름이 설정이 아닌 `extends` 대상도 든다.
 */
export function plan(
  files,
  graph,
  { exists = () => true, tests = false, configInputs = new Set() } = {}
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
  // 패키지 밖 코드의 타입 검사: TypeScript(agent 도구·스크립트의 .ts, 엄격, pnpm typecheck:tools)와 JS(pnpm typecheck:js). 둘 다
  // 패키지의 TypeScript를 가져오므로 코드 파일이나 설정이 바뀌면(지운 것 포함) 돈다. 무엇이 바뀐 파일을 가져오는지는 고르지 않는다.
  // 설정은 JS 검사기와 같은 판정(isTypeScriptConfig)과 그 검사기가 읽는 `extends` 대상(configInputs)이다.
  if (
    changed.some(
      (file) =>
        lintExtensions.has(path.extname(file)) ||
        isTypeScriptConfig(file) ||
        configInputs.has(file)
    )
  )
    commands.push("pnpm typecheck:tools", "pnpm typecheck:js");
  commands.push("pnpm check:docs");
  // 묶음마다 한 파일은 앞 묶음이 가져가 두 번 세지 않는다(lint 규칙 파일은 scripts 묶음을 부르지 않는다).
  const owner = (file) => checkGroups.find((group) => group.owns(file));
  for (const group of checkGroups)
    if (
      changed.some((file) => owner(file) === group) ||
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
  // 뿌리 package.json은 scripts·.agents가 쓰는 workspace 패키지를 적는다.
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
    // 그 묶음 폴더나 package.json이 없으면 패키지가 아니다. 권한·디스크 오류는 드러낸다.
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

/** package.json이 workspace에서 가져오는 패키지 이름. */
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

/**
 * @param {string} message
 * @returns {Promise<number>} 끝낼 코드(출력이 다 닿은 뒤). 부르는 쪽은 `process.exit(await failure(…))`로 끝낸다.
 */
async function failure(message) {
  console.error(message);
  return afterOutput(2);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  let base = "origin/main";
  let dryRun = false;
  let tests = false;
  for (let index = 2; index < process.argv.length; index += 1) {
    const argument = process.argv[index];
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
        process.exit(await failure("--base requires a value"));
      base = value;
      index += 1;
      continue;
    }
    process.exit(await failure(`unknown option: ${argument}`));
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
      await failure(
        `not inside a Git repository (${error instanceof Error ? error.message : String(error)})`
      )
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
      await failure(
        `cannot compare HEAD with ${base} (${error instanceof Error ? error.message : String(error)})`
      )
    );
  }

  // 경로 목록은 NUL 구분(-z)으로 읽는다. 줄 단위 출력은 줄바꿈·따옴표·탭이 든 이름을 따옴표로 감싸 이스케이프한다.
  const paths = (output) => output.split("\0").filter(Boolean);
  const untracked = paths(
    git("ls-files", "-z", "--others", "--exclude-standard")
  );
  // 새 JS 파일은 받지 않는다(scripts/javascript-files.ts). CI의 changes job과 같은 기준(merge-base, 이름 바꾸기 포함)에 아직 git이
  // 추적하지 않는 파일을 더한다. 검사를 돌리기 전에 알리고 끝난다.
  const added = [
    ...addedJavaScript(
      git("diff", "-z", "--name-status", "--find-renames", comparison)
    ),
    ...untracked.filter(isJavaScript),
  ];
  if (added.length) {
    for (const file of added) console.error(refusal(file));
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
    if (result.error) console.error(`${command}: ${result.error.message}`);
    else if (result.signal)
      console.error(`${command}: stopped by ${result.signal}`);
    if (result.status !== 0) failed.push(command);
  }

  if (failed.length) {
    console.log("실패한 명령:");
    for (const command of failed) console.log(command);
    process.exitCode = 1;
  } else {
    console.log("모든 검사를 통과했습니다.");
  }
}
