import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { hasErrorCode, orIfMissing } from "@babojubot/contracts";
import type { GitPlace } from "./git.ts";
import { moduleLoads } from "./module-imports.ts";
import { codeFormatNames, isTestFile } from "./test-files.mjs";
import {
  suiteFiles,
  testSuites,
  type NodeSuite,
  type TestSuite,
  type VitestSuite,
} from "./test-suites.ts";
import { configInputs, isTypeScriptConfig } from "./typecheck-js.mjs";

export type Repository = {
  files: readonly string[];
  read: (file: string) => string;
  exists: (file: string) => boolean;
  configInputs: ReadonlySet<string>;
};

export type VerifyPlan = {
  commands: string[];
  deferred: { suites: string[]; files: string[] };
};

/** 같은 시험을 다른 운영체제에서 다시 돌리거나 실제 CLI가 있어야 하는 묶음이라 로컬에서는 돌리지 않는다. */
export const ciOnlySuites: ReadonlySet<string> = new Set([
  "db-sudden-end",
  "server-opencode",
  "server-files",
  "server-stop",
  "ci-gate",
  "worker-runner",
]);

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

const isCodeFile = (file: string) =>
  lintExtensions.has(path.posix.extname(file));
const isDocument = (file: string) => file.endsWith(".md");
const isShared = (file: string) =>
  sharedSettings.has(file) || file.startsWith("patches/");
const quote = (file: string) =>
  /^[\w./@+-]+$/.test(file) ? file : `'${file.replaceAll("'", "'\\''")}'`;
const exitCodeFile = (file: string) =>
  file.startsWith("scripts/check-test-exit-code") ||
  file.startsWith("scripts/fixtures/test-exit-code/");
const beside = (file: string, target: string) =>
  path.posix.join(path.posix.dirname(file), target);

type References = { specifiers: string[]; urls: string[] };

/** 한 plan 동안 저장소를 읽고 해석한 결과를 파일마다 한 번만 만든다. */
function repositoryView(repository: Repository) {
  const texts = new Map<string, string>();
  const references = new Map<string, References>();
  const owners = new Map<string, TestSuite[]>();
  const remember = <T>(cache: Map<string, T>, file: string, make: () => T) => {
    const known = cache.get(file);
    if (known !== undefined) return known;
    const made = make();
    cache.set(file, made);
    return made;
  };
  const text = (file: string) =>
    remember(texts, file, () => repository.read(file));
  const referencesOf = (file: string) =>
    remember(references, file, () => {
      const { specifiers, urls } = moduleLoads(file, text(file));
      return { specifiers, urls };
    });
  return {
    repository,
    /** `new URL(…, import.meta.url)`가 가리키는 대상. 그 글자가 없는 파일은 해석하지 않는다. */
    urls: (file: string) =>
      text(file).includes("import.meta.url") ? referencesOf(file).urls : [],
    owners: (file: string) =>
      remember(owners, file, () =>
        testSuites.filter((suite) => suiteFiles(suite, [file]).includes(file))
      ),
    /** 상대 경로 import와 URL 대상을 코드 파일 안까지 끝까지 따라간다. */
    loadedModules(start: string): Set<string> {
      const found = new Set<string>();
      const pending = [start];
      const visited = new Set<string>();
      for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
        if (visited.has(file)) continue;
        visited.add(file);
        const { specifiers, urls } = referencesOf(file);
        const targets = [
          ...specifiers.filter((specifier) => specifier.startsWith(".")),
          ...urls,
        ];
        for (const target of targets) {
          const module = beside(file, target);
          if (found.has(module)) continue;
          found.add(module);
          if (isCodeFile(module)) pending.push(module);
        }
      }
      return found;
    },
  };
}

type RepositoryView = ReturnType<typeof repositoryView>;

function staticChecks(
  changed: readonly string[],
  repository: Repository
): { commands: string[]; rulesWhole: boolean } {
  const commands: string[] = [];
  const lintFiles = changed.filter(
    (file) => isCodeFile(file) && repository.exists(file)
  );
  if (lintFiles.length)
    commands.push(
      `pnpm exec eslint --no-warn-ignored ${lintFiles.map(quote).join(" ")}`
    );
  if (
    changed.some(
      (file) =>
        isCodeFile(file) ||
        isTypeScriptConfig(file) ||
        repository.configInputs.has(file) ||
        file.startsWith("apps/") ||
        file.startsWith("packages/")
    )
  )
    commands.push("pnpm typecheck");
  commands.push("pnpm check:docs", "pnpm check:comments");
  if (changed.some(isCodeFile)) commands.push("pnpm check:mock-loads");
  const rulesWhole = changed.some(
    (file) =>
      (isCodeFile(file) && !isTestFile(file)) ||
      isTypeScriptConfig(file) ||
      path.posix.basename(file) === "package.json"
  );
  if (rulesWhole) commands.push("pnpm check:rules");
  return { commands, rulesWhole };
}

function vitestCommand(
  suite: VitestSuite,
  changed: readonly string[],
  view: RepositoryView
): { command: string; whole: boolean } | undefined {
  const { folder } = suite;
  const inFolder = (file: string) => file.startsWith(`${folder}/`);
  const relative = (file: string) => file.slice(folder.length + 1);
  // 어느 묶음의 시험 파일이면 그 묶음에만 속하고, 지운 시험 파일은 보는 시험이 없다.
  const candidates = changed.filter((file) => {
    if (!inFolder(file)) return false;
    const owners = view.owners(file);
    if (owners.length === 0) return true;
    return (
      owners.some((owner) => owner.name === suite.name) &&
      view.repository.exists(file)
    );
  });
  if (candidates.length === 0) return undefined;
  const followable = candidates.every(
    (file) =>
      isCodeFile(file) &&
      view.repository.exists(file) &&
      relative(file).includes("/")
  );
  const config = quote(suite.config);
  if (!followable)
    return {
      command: `pnpm --dir ${quote(folder)} exec vitest run --config ${config}`,
      whole: true,
    };
  const targets = new Set(candidates);
  const starts = new Set(candidates.map(relative));
  for (const file of view.repository.files)
    if (
      inFolder(file) &&
      isCodeFile(file) &&
      view.urls(file).some((target) => targets.has(beside(file, target)))
    )
      starts.add(relative(file));
  const files = [...starts].sort().map(quote).join(" ");
  return {
    command: `pnpm --dir ${quote(folder)} exec vitest related --run --config ${config} ${files}`,
    whole: false,
  };
}

/** 바뀐 파일을 스스로이거나 불러오는 모듈로 가진 시험과, 그렇게 시험이 본 바뀐 파일. */
function nodeSelection(
  suite: NodeSuite,
  changed: ReadonlySet<string>,
  view: RepositoryView
): { selected: string[]; covered: string[] } {
  const selected: string[] = [];
  const covered: string[] = [];
  for (const testFile of suite.files) {
    const seen = [testFile, ...view.loadedModules(testFile)].filter((file) =>
      changed.has(file)
    );
    if (seen.length === 0) continue;
    selected.push(testFile);
    covered.push(...seen);
  }
  return { selected, covered };
}

export function plan(
  changedInput: readonly string[],
  repository: Repository
): VerifyPlan {
  const changed = [...new Set(changedInput)].sort();

  if (changed.some(isShared))
    return {
      commands: ["pnpm lint", "pnpm typecheck", "pnpm check"],
      deferred: {
        suites: testSuites
          .map((suite) => suite.name)
          .filter(
            (name) =>
              name !== "check-rules" &&
              name !== "check-agents" &&
              name !== "check-scripts"
          ),
        files: [],
      },
    };

  const changedFiles = changed.filter((file) => !isDocument(file));
  // 문서도 node 시험이 URL로 읽는 입력일 수 있어 고르기에는 넣는다.
  const changedSet = new Set(changed);
  const view = repositoryView(repository);
  const { commands, rulesWhole } = staticChecks(changedFiles, repository);
  const wholeSuites = new Set<string>();
  const covered = new Set<string>();

  for (const suite of testSuites) {
    if (ciOnlySuites.has(suite.name)) continue;
    switch (suite.runner) {
      case "vitest": {
        const planned = vitestCommand(suite, changedFiles, view);
        if (planned === undefined) break;
        commands.push(planned.command);
        if (planned.whole) wholeSuites.add(suite.name);
        break;
      }
      case "node": {
        const { selected, covered: seen } = nodeSelection(
          suite,
          changedSet,
          view
        );
        for (const file of seen) covered.add(file);
        // check:rules가 통째로 돌면 그 명령이 이 묶음을 맡는다.
        if (rulesWhole && suite.name === "check-rules") {
          wholeSuites.add(suite.name);
          break;
        }
        if (selected.length === 0) break;
        if (selected.length === suite.files.length) {
          commands.push(`node scripts/run-node-tests.mjs ${suite.name}`);
          wholeSuites.add(suite.name);
        } else
          commands.push(
            `node scripts/run-node-tests.mjs ${suite.name} ${selected.map(quote).join(" ")}`
          );
        break;
      }
      case "playwright":
        break;
      default:
        suite satisfies never;
    }
  }

  if (changedFiles.some(exitCodeFile))
    commands.push("node scripts/check-test-exit-code.mjs");

  const localFolders = testSuites.flatMap((suite) =>
    suite.runner === "vitest" && !ciOnlySuites.has(suite.name)
      ? [suite.folder]
      : []
  );
  return {
    commands,
    deferred: {
      suites: testSuites
        .map((suite) => suite.name)
        .filter((name) => !wholeSuites.has(name)),
      files: changedFiles.filter(
        (file) =>
          !localFolders.some((folder) => file.startsWith(`${folder}/`)) &&
          !covered.has(file) &&
          !exitCodeFile(file)
      ),
    },
  };
}

export function repositoryAt(
  place: GitPlace,
  files: readonly string[]
): Repository {
  return {
    files,
    read: (file) =>
      orIfMissing(
        () => readFileSync(path.join(place.root, file), "utf8"),
        hasErrorCode("ENOENT"),
        ""
      ),
    exists: (file) => existsSync(path.join(place.root, file)),
    configInputs: configInputs(place),
  };
}
