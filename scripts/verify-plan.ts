import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { hasErrorCode, orIfMissing } from "@babojubot/contracts";
import type { GitPlace } from "./git.ts";
import { moduleLoads } from "./module-imports.ts";
import { workspaceResolver } from "./package-exports.ts";
import { codeFormatNames, isRunnerConfig, isTestFile } from "./test-files.mjs";
import {
  suiteFiles,
  suiteNamed,
  testSuites,
  type NodeSuite,
  type VitestSuite,
} from "./test-suites.ts";
import { configInputs, isTypeScriptConfig } from "./typecheck-js.mjs";

type References = { specifiers: string[]; urls: string[] };

/** 한때의 저장소 모습. 이것을 보는 계획은 모두 같은 글과 해석을 본다. */
export type Repository = {
  files: readonly string[];
  read: (file: string) => string;
  /** 파일의 글에서 읽어 낸 가져오기와 `new URL(…, import.meta.url)`의 대상. */
  references: (file: string) => References;
  exists: (file: string) => boolean;
  /** 기준 커밋에 없던 파일. 이름을 바꾼 파일은 새 이름이 든다. */
  added: ReadonlySet<string>;
  /** 저장소 안 패키지의 이름으로 적은 가져오기가 가리키는 파일. */
  packageFile: (specifier: string) => string | undefined;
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

const ruleSuite = "check-rules";
/** 모든 시험 파일이 lint와 형 검사 범위에 드는지 저장소의 파일 목록으로 보는 시험. */
const scopeTest = "scripts/lint-scope.test.mjs";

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

/** 파일마다 한 번만 만드는 값. */
function once<T>(make: (file: string) => T): (file: string) => T {
  const made = new Map<string, T>();
  return (file) => {
    const known = made.get(file);
    if (known !== undefined) return known;
    const value = make(file);
    made.set(file, value);
    return value;
  };
}

export const referencesIn = (
  read: Repository["read"]
): Repository["references"] =>
  once((file) => {
    const { specifiers, urls } = moduleLoads(file, read(file));
    return { specifiers, urls };
  });

function repositoryView(repository: Repository) {
  return {
    repository,
    /** `new URL(…, import.meta.url)`가 가리키는 대상. 그 글자가 없는 파일은 해석하지 않는다. */
    urls: (file: string) =>
      repository.read(file).includes("import.meta.url")
        ? repository.references(file).urls
        : [],
    owners: once((file) =>
      testSuites.filter((suite) => suiteFiles(suite, [file]).includes(file))
    ),
    /** 상대 경로 import와 URL 대상을 코드 파일 안까지 끝까지 따라간다. `packages`면 저장소 안 패키지의 이름도 따라간다. */
    loadedModules(start: string, packages: boolean): Set<string> {
      const found = new Set<string>();
      const pending = [start];
      const visited = new Set<string>();
      for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
        if (visited.has(file)) continue;
        visited.add(file);
        const { specifiers, urls } = repository.references(file);
        const modules = [
          ...specifiers.flatMap((specifier) => {
            if (specifier.startsWith(".")) return [beside(file, specifier)];
            const entry = packages
              ? repository.packageFile(specifier)
              : undefined;
            return entry === undefined ? [] : [entry];
          }),
          ...urls.map((url) => beside(file, url)),
        ];
        for (const module of modules) {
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
): string[] {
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
  return commands;
}

/** 규칙 시험을 통째로 돌릴지, 아니면 그 가운데 돌릴 파일들. */
function ruleTests(
  changed: ReadonlySet<string>,
  view: RepositoryView
): { whole: boolean; selected: string[]; covered: string[] } {
  const files = [...changed];
  const testFiles = suiteFiles(suiteNamed(ruleSuite), []);
  const { selected, covered } = nodeSelection(
    { name: ruleSuite, files: testFiles },
    changed,
    view
  );
  if (
    files.some(
      (file) =>
        (isCodeFile(file) && !isTestFile(file)) ||
        isTypeScriptConfig(file) ||
        path.posix.basename(file) === "package.json"
    ) ||
    covered.some((file) => !testFiles.includes(file))
  )
    return { whole: true, selected, covered };
  const { added, exists } = view.repository;
  const scopeChanged = files.some(
    (file) =>
      isRunnerConfig(file) ||
      (isTestFile(file) && (added.has(file) || !exists(file)))
  );
  return {
    whole: false,
    selected: scopeChanged ? [...new Set([...selected, scopeTest])] : selected,
    covered,
  };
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
  suite: Pick<NodeSuite, "name" | "files">,
  changed: ReadonlySet<string>,
  view: RepositoryView
): { selected: string[]; covered: string[] } {
  const selected: string[] = [];
  const covered: string[] = [];
  // 규칙 시험만 패키지까지 따라간다: 다른 묶음은 제품 코드가 바뀔 때마다 통째로 돌게 된다.
  const packages = suite.name === ruleSuite;
  for (const testFile of suite.files) {
    const seen = [testFile, ...view.loadedModules(testFile, packages)].filter(
      (file) => changed.has(file)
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
      // 로컬 네 코어에서 시험 실행기와 같은 수다. CI의 `pnpm lint`는 나누지 않고, 보고와 종료 코드는 둘이 같다.
      commands: ["pnpm lint --concurrency 3", "pnpm typecheck", "pnpm check"],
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
  const commands = staticChecks(changedFiles, repository);
  const rules = ruleTests(changedSet, view);
  if (rules.whole) commands.push("pnpm check:rules");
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
        const { selected, covered: seen } =
          suite.name === ruleSuite
            ? rules
            : nodeSelection(suite, changedSet, view);
        for (const file of seen) covered.add(file);
        // check:rules가 통째로 돌면 그 명령이 이 묶음을 맡는다.
        if (rules.whole && suite.name === ruleSuite) {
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
  files: readonly string[],
  added: ReadonlySet<string>
): Repository {
  const exists = (file: string) => existsSync(path.join(place.root, file));
  let resolver: ReturnType<typeof workspaceResolver> | undefined;
  const read = once((file) =>
    orIfMissing(
      () => readFileSync(path.join(place.root, file), "utf8"),
      hasErrorCode("ENOENT"),
      ""
    )
  );
  return {
    files,
    read,
    references: referencesIn(read),
    exists,
    added,
    packageFile: (specifier) => {
      resolver ??= workspaceResolver(
        place.root,
        files.filter(
          (file) => path.posix.basename(file) === "package.json" && exists(file)
        )
      );
      const resolved = resolver(specifier);
      // Node가 거부한 입구를 가져오는 시험은 스스로 실패한다.
      if (resolved === undefined || "refused" in resolved) return undefined;
      return path.relative(place.root, resolved.file).replaceAll("\\", "/");
    },
    configInputs: configInputs(place),
  };
}
