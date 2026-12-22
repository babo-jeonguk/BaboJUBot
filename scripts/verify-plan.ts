import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { hasErrorCode, orIfMissing } from "@babojubot/contracts";
import { moduleLoads, urlTargets } from "./module-imports.ts";
import { codeFormatNames, isTestFile } from "./test-files.mjs";
import {
  suiteFiles,
  suiteNamed,
  testSuites,
  type TestSuite,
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

export const ciOnlySuites: ReadonlySet<string> = new Set([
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
  "scripts/test-suites.ts",
  "vitest.reports.ts",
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

type Caches = {
  texts: Map<string, string>;
  loads: Map<string, { specifiers: string[]; urls: string[] }>;
  urls: Map<string, string[]>;
  owners: Map<string, TestSuite[]>;
};

const readText = (
  repository: Repository,
  file: string,
  caches: Caches
): string => {
  const cached = caches.texts.get(file);
  if (cached !== undefined) return cached;
  const text = repository.read(file);
  caches.texts.set(file, text);
  return text;
};

function urlTargetsOf(
  file: string,
  repository: Repository,
  caches: Caches
): string[] {
  const cached = caches.urls.get(file);
  if (cached !== undefined) return cached;
  const text = readText(repository, file, caches);
  const targets = text.includes("import.meta.url")
    ? urlTargets(file, text)
    : [];
  caches.urls.set(file, targets);
  return targets;
}

function ownersOf(file: string, caches: Caches): TestSuite[] {
  const cached = caches.owners.get(file);
  if (cached !== undefined) return cached;
  const owners = testSuites.filter((suite) =>
    suiteFiles(suite, [file]).includes(file)
  );
  caches.owners.set(file, owners);
  return owners;
}

function loadedModules(
  repository: Repository,
  files: readonly string[],
  caches: Caches
): Set<string> {
  const found = new Set<string>();
  const processed = new Set<string>();
  const pending = [...files];
  const addModule = (module: string) => {
    if (found.has(module)) return;
    found.add(module);
    if (isCodeFile(module)) pending.push(module);
  };
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (processed.has(file)) continue;
    processed.add(file);
    const text = readText(repository, file, caches);
    let loaded = caches.loads.get(file);
    if (loaded === undefined) {
      const result = moduleLoads(file, text);
      loaded = { specifiers: result.specifiers, urls: result.urls };
      caches.loads.set(file, loaded);
    }
    for (const specifier of loaded.specifiers) {
      if (!specifier.startsWith(".")) continue;
      addModule(path.posix.join(path.posix.dirname(file), specifier));
    }
    for (const target of loaded.urls) {
      addModule(path.posix.join(path.posix.dirname(file), target));
    }
  }
  return found;
}

const exitCodeFile = (file: string) =>
  file.startsWith("scripts/check-test-exit-code") ||
  file.startsWith("scripts/fixtures/test-exit-code/");

export function plan(
  changedInput: readonly string[],
  repository: Repository
): VerifyPlan {
  const changed = [...new Set(changedInput)].sort();
  const changedSet = new Set(changed);
  const caches: Caches = {
    texts: new Map(),
    loads: new Map(),
    urls: new Map(),
    owners: new Map(),
  };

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
  const commands: string[] = [];

  const lintFiles = changedFiles.filter(
    (file) => isCodeFile(file) && repository.exists(file)
  );
  if (lintFiles.length)
    commands.push(
      `pnpm exec eslint --no-warn-ignored ${lintFiles.map(quote).join(" ")}`
    );

  if (
    changedFiles.some(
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

  if (changedFiles.some(isCodeFile)) commands.push("pnpm check:mock-loads");

  const rulesWhole = changedFiles.some(
    (file) =>
      (isCodeFile(file) && !isTestFile(file)) ||
      isTypeScriptConfig(file) ||
      path.posix.basename(file) === "package.json"
  );
  if (rulesWhole) commands.push("pnpm check:rules");

  const wholeSuites = new Set<string>();
  if (rulesWhole) wholeSuites.add("check-rules");
  const nodeCovered = new Set<string>();
  if (rulesWhole) {
    const checkRules = suiteNamed("check-rules");
    if (checkRules.runner !== "node")
      throw new Error("check-rules must be a node test suite");
    for (const testFile of checkRules.files) {
      if (changedSet.has(testFile)) nodeCovered.add(testFile);
      for (const dependency of loadedModules(repository, [testFile], caches))
        if (changedSet.has(dependency)) nodeCovered.add(dependency);
    }
  }

  for (const suite of testSuites) {
    if (ciOnlySuites.has(suite.name)) continue;
    if (suite.runner === "vitest") {
      const folder = suite.folder;
      const candidates: string[] = [];
      for (const file of changedFiles) {
        if (!file.startsWith(`${folder}/`)) continue;
        const owners = ownersOf(file, caches);
        if (owners.length > 0) {
          if (!owners.some((owner) => owner.name === suite.name)) continue;
          if (!repository.exists(file)) continue;
        }
        candidates.push(file);
      }
      if (candidates.length === 0) continue;
      const followable = candidates.every((file) => {
        const relative = file.slice(folder.length + 1);
        return (
          isCodeFile(file) && repository.exists(file) && relative.includes("/")
        );
      });
      if (!followable) {
        commands.push(
          `pnpm --dir ${quote(folder)} exec vitest run --config ${quote(suite.config)}`
        );
        wholeSuites.add(suite.name);
        continue;
      }
      const starts = new Set(
        candidates.map((file) => file.slice(folder.length + 1))
      );
      const candidateSet = new Set(candidates);
      for (const file of repository.files) {
        if (!file.startsWith(`${folder}/`) || !isCodeFile(file)) continue;
        for (const target of urlTargetsOf(file, repository, caches)) {
          const resolved = path.posix.join(path.posix.dirname(file), target);
          if (candidateSet.has(resolved))
            starts.add(file.slice(folder.length + 1));
        }
      }
      if (starts.size === 0) continue;
      const files = [...starts].sort();
      commands.push(
        `pnpm --dir ${quote(folder)} exec vitest related --run --config ${quote(suite.config)} ${files.map(quote).join(" ")}`
      );
    } else if (suite.runner === "node") {
      if (rulesWhole && suite.name === "check-rules") continue;
      const selected: string[] = [];
      for (const testFile of suite.files) {
        const own = changedSet.has(testFile);
        const dependencies = loadedModules(repository, [testFile], caches);
        let dependencyChanged = false;
        for (const dependency of dependencies)
          if (changedSet.has(dependency)) {
            dependencyChanged = true;
            break;
          }
        if (!own && !dependencyChanged) continue;
        selected.push(testFile);
        if (own) nodeCovered.add(testFile);
        for (const dependency of dependencies)
          if (changedSet.has(dependency)) nodeCovered.add(dependency);
      }
      if (selected.length === 0) continue;
      if (selected.length === suite.files.length) {
        commands.push(`node scripts/run-node-tests.mjs ${suite.name}`);
        wholeSuites.add(suite.name);
      } else
        commands.push(
          `node scripts/run-node-tests.mjs ${suite.name} ${selected.map(quote).join(" ")}`
        );
    }
  }

  if (changedFiles.some(exitCodeFile))
    commands.push("node scripts/check-test-exit-code.mjs");

  const localFolders = testSuites.flatMap((suite) =>
    suite.runner === "vitest" && !ciOnlySuites.has(suite.name)
      ? [suite.folder]
      : []
  );
  const deferredFiles = changedFiles.filter(
    (file) =>
      !localFolders.some((folder) => file.startsWith(`${folder}/`)) &&
      !nodeCovered.has(file) &&
      !exitCodeFile(file)
  );

  return {
    commands,
    deferred: {
      suites: testSuites
        .map((suite) => suite.name)
        .filter((name) => !wholeSuites.has(name)),
      files: deferredFiles,
    },
  };
}

export function repositoryAt(
  root: string,
  files: readonly string[]
): Repository {
  return {
    files,
    read: (file) =>
      orIfMissing(
        () => readFileSync(path.join(root, file), "utf8"),
        hasErrorCode("ENOENT"),
        ""
      ),
    exists: (file) => existsSync(path.join(root, file)),
    configInputs: configInputs(root),
  };
}
