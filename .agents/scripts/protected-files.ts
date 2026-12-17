import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { importedSpecifiers } from "../../scripts/module-imports.ts";
import {
  repositoryRelative,
  resolvePackageEntry,
} from "../../scripts/package-exports.ts";
import { codeFormatNames, isTestFile } from "../../scripts/test-files.mjs";

/** Tools' config loaders do not read JSX formats. */
const scriptFormats = codeFormatNames.filter((format) => !format.endsWith("x"));

export const settingNames: { tool: string; source: string; names: string[] }[] =
  [
    {
      tool: "ESLint",
      source:
        "https://eslint.org/docs/latest/use/configure/configuration-files",
      names: scriptFormats.map((format) => `eslint.config.${format}`),
    },
    {
      // Vitest reads vitest.config.{js,mjs,cjs,ts,mts,cts}; `--config` reads any name, and the repository names its
      // extra configs vitest.<suite>.config.<format> in every code format the test scope uses (scripts/test-files.mjs).
      tool: "Vitest",
      source: "https://vitest.dev/config/",
      names: [
        ...codeFormatNames.map((format) => `vitest.config.${format}`),
        ...codeFormatNames.map((format) => `vitest.*.config.${format}`),
        ...[...codeFormatNames, "json"].map(
          (format) => `vitest.workspace.${format}`
        ),
      ],
    },
    {
      tool: "Vite",
      source: "https://vite.dev/config/",
      names: scriptFormats.map((format) => `vite.config.${format}`),
    },
    {
      // Playwright reads playwright.config.{ts,js,mts,mjs,cts,cjs}; `--config` reads any name, named like Vitest's.
      tool: "Playwright",
      source: "https://playwright.dev/docs/test-configuration",
      names: [
        ...codeFormatNames.map((format) => `playwright.config.${format}`),
        ...codeFormatNames.map((format) => `playwright.*.config.${format}`),
      ],
    },
    {
      tool: "Prettier",
      source: "https://prettier.io/docs/configuration",
      names: [
        ".prettierrc",
        ...["json", "yml", "yaml", "json5", "toml", ...scriptFormats].map(
          (format) => `.prettierrc.${format}`
        ),
        ...scriptFormats.map((format) => `prettier.config.${format}`),
        ".prettierignore",
      ],
    },
    {
      tool: "lint-staged",
      source: "https://github.com/lint-staged/lint-staged#configuration",
      names: [
        ".lintstagedrc",
        ...["json", "yaml", "yml", ...scriptFormats].map(
          (format) => `.lintstagedrc.${format}`
        ),
        ...scriptFormats.map((format) => `lint-staged.config.${format}`),
      ],
    },
    {
      tool: "TypeScript",
      source: "scripts/typecheck-js.mjs",
      names: ["*tsconfig*.json"],
    },
    {
      tool: "EditorConfig",
      source: "https://editorconfig.org/",
      names: [".editorconfig"],
    },
    {
      tool: "npm and pnpm",
      source: "https://pnpm.io/settings",
      names: [
        ".npmrc",
        "package.json",
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
      ],
    },
    {
      tool: "Git",
      source: "https://git-scm.com/docs/gitignore",
      names: [".gitignore", ".gitattributes"],
    },
    { tool: "Paseo", source: "paseo.json", names: ["paseo.json"] },
  ];

export const settingFolders = [
  ".github",
  ".husky",
  ".agents",
  ".opencode",
  ".claude",
  "patches",
  "scripts",
  "test-fixtures",
  ".git",
  ".scratch",
];

const names = settingNames.flatMap((setting) => setting.names);
const exactNames = new Set(names.filter((name) => !name.includes("*")));
const namePatterns = names.filter((name) => name.includes("*"));
const folders = new Set(settingFolders);

function isSettingName(name: string) {
  return (
    exactNames.has(name) ||
    namePatterns.some((pattern) => path.posix.matchesGlob(name, pattern))
  );
}

export function isProductCode(file: string) {
  return /^(?:apps|packages)\/[^/]+\/src\//.test(file) && !isTestFile(file);
}

const codeFile = new RegExp(`\\.(?:${codeFormatNames.join("|")})$`);

export type UnresolvedDetail =
  | { code: "NOT_A_REPOSITORY_FILE" }
  | { code: "PACKAGE_IMPORT" }
  | { code: "NODE_REFUSED"; refused: string }
  | { code: "OUTSIDE_REPOSITORY"; file: string };

export function unresolvedText(detail: UnresolvedDetail): string {
  switch (detail.code) {
    case "NOT_A_REPOSITORY_FILE":
      return "does not resolve to a repository file";
    case "PACKAGE_IMPORT":
      return "is a package import this check does not resolve";
    case "NODE_REFUSED":
      return `Node refuses (${detail.refused})`;
    case "OUTSIDE_REPOSITORY":
      return `resolves to ${detail.file}, which is not a repository file`;
    default:
      return detail satisfies never;
  }
}

/** A file a check setting imports did not resolve, so the files it would protect are not known. */
export class SettingImportUnresolved extends Error {
  override name = "SettingImportUnresolved";
  readonly code: UnresolvedDetail["code"];
  readonly from: string;
  readonly specifier: string;
  readonly detail: UnresolvedDetail;
  constructor(from: string, specifier: string, detail: UnresolvedDetail) {
    super(
      `${from} imports "${specifier}", which ${unresolvedText(detail)}; the files a check setting imports must resolve to protect them (.agents/scripts/protected-files.ts)`
    );
    this.code = detail.code;
    this.from = from;
    this.specifier = specifier;
    this.detail = detail;
  }
}

/**
 * A setting's code decides what the checks do (vitest.reports.ts sets every Vitest config's files and reports), so the
 * modules it imports are protected like the setting.
 */
export function settingModules(
  root: string,
  files: string[]
): Map<string, string> {
  const present = new Set(files);
  const packages = new Map<string, string>();
  for (const file of files.filter((each) =>
    /^(?:(?:apps|packages)\/[^/]+\/)?package\.json$/.test(each)
  )) {
    const manifest: unknown = JSON.parse(
      readFileSync(path.join(root, file), "utf8")
    );
    if (
      manifest &&
      typeof manifest === "object" &&
      "name" in manifest &&
      typeof manifest.name === "string"
    )
      packages.set(manifest.name, path.posix.dirname(file));
  }
  // A repository specifier that does not resolve is "not checked", not "nothing to protect", so it throws. There is no
  // tool-specific guess such as finding x.ts for ./x.js: the repository writes extensions as they are.
  const unresolved = (
    from: string,
    specifier: string,
    detail: UnresolvedDetail
  ) => new SettingImportUnresolved(from, specifier, detail);
  const resolve = (from: string, specifier: string): string | undefined => {
    if (/^(?:\.{1,2}\/|\/|file:)/.test(specifier)) {
      const url = new URL(specifier, pathToFileURL(path.join(root, from)));
      const file = repositoryRelative(root, fileURLToPath(url));
      if (!present.has(file))
        throw unresolved(from, specifier, { code: "NOT_A_REPOSITORY_FILE" });
      return file;
    }
    if (specifier.startsWith("#"))
      throw unresolved(from, specifier, { code: "PACKAGE_IMPORT" });
    const name = [...packages.keys()].find(
      (each) => specifier === each || specifier.startsWith(`${each}/`)
    );
    if (name === undefined) return undefined;
    const folder = packages.get(name) ?? ".";
    const entry = specifier === name ? "." : `.${specifier.slice(name.length)}`;
    const resolved = resolvePackageEntry(path.join(root, folder), name, entry);
    if ("refused" in resolved)
      throw unresolved(from, specifier, {
        code: "NODE_REFUSED",
        refused: resolved.refused,
      });
    const file = repositoryRelative(root, resolved.file);
    if (!present.has(file))
      throw unresolved(from, specifier, { code: "OUTSIDE_REPOSITORY", file });
    return file;
  };
  const modules = new Map<string, string>();
  const settings = files.filter(
    (file) => codeFile.test(file) && isSettingName(path.posix.basename(file))
  );
  const pending = settings.map((file) => ({ file, by: file }));
  for (let next = pending.shift(); next; next = pending.shift()) {
    const text = readFileSync(path.join(root, next.file), "utf8");
    for (const specifier of importedSpecifiers(next.file, text)) {
      const module = resolve(next.file, specifier);
      // Product code (apps/*/src, packages/*/src outside the test scope) is what the checks test, not how they are set
      // up: the worker must be able to change it, so the closure stops there.
      if (
        module === undefined ||
        modules.has(module) ||
        settings.includes(module) ||
        isProductCode(module)
      )
        continue;
      modules.set(module, next.by);
      // A file that is not code (JSON and the like) decides the check as much as the setting does, so it is protected,
      // but it imports nothing to follow.
      if (codeFile.test(module)) pending.push({ file: module, by: next.by });
    }
  }
  return modules;
}

const repository = path.resolve(import.meta.dirname, "../..");
export const repositoryFilesMs = 60_000;
let repositoryModules: Map<string, string> | undefined;
export function repositorySettingModules() {
  repositoryModules ??= settingModules(
    repository,
    execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      {
        cwd: repository,
        encoding: "utf8",
        timeout: repositoryFilesMs,
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024 * 1024,
      }
    )
      .split("\0")
      .filter(Boolean)
  );
  return repositoryModules;
}

export type ProtectedReason =
  | { code: "TEST_FILE" }
  | { code: "SECRET" }
  | { code: "INSIDE"; folder: string }
  | { code: "CHECK_SETTING" }
  | { code: "IMPORTED_BY_SETTING"; setting: string }
  | { code: "DOCUMENT" };

export function protectedReasonText(reason: ProtectedReason): string {
  switch (reason.code) {
    case "TEST_FILE":
      return "test file";
    case "SECRET":
      return "secret";
    case "INSIDE":
      return `inside ${reason.folder}/`;
    case "CHECK_SETTING":
      return "check setting";
    case "IMPORTED_BY_SETTING":
      return `imported by the check setting ${reason.setting}`;
    case "DOCUMENT":
      return "document";
    default:
      return reason satisfies never;
  }
}

/** Why the worker may not edit `file` (a repository path with `/`), or undefined when it may. */
export function protectedReason(file: string): ProtectedReason | undefined {
  const pieces = file.split("/");
  const name = pieces.at(-1) ?? "";
  if (isTestFile(file)) return { code: "TEST_FILE" };
  if (name === ".env" || name.startsWith(".env.")) return { code: "SECRET" };
  const folder = pieces.slice(0, -1).find((piece) => folders.has(piece));
  if (folder !== undefined) return { code: "INSIDE", folder };
  if (isSettingName(name)) return { code: "CHECK_SETTING" };
  const setting = repositorySettingModules().get(file);
  if (setting !== undefined) return { code: "IMPORTED_BY_SETTING", setting };
  if (name.endsWith(".md")) return { code: "DOCUMENT" };
  return undefined;
}

/**
 * OpenCode's last match wins and its `*` crosses `/`, so a name with a `*` inside could match into a folder
 * (`vitest.helpers/run.ts`): those folders are reopened after the name's denials, and the exact names, the `*` names
 * below a reopened folder and the settings folders are denied after that.
 */
export function openCodeSettingRules(): { resource: string; effect: string }[] {
  const rules: { resource: string; effect: string }[] = [];
  const both = (resource: string, effect: string) => {
    if (resource.startsWith("*")) rules.push({ resource, effect });
    else
      rules.push({ resource, effect }, { resource: `*/${resource}`, effect });
  };
  const reopened = [
    ...new Set(
      namePatterns.map((pattern) => {
        const inner = pattern.indexOf("*", pattern.startsWith("*") ? 1 : 0);
        return pattern.slice(0, inner + 1);
      })
    ),
  ];
  for (const pattern of namePatterns) both(pattern, "deny");
  for (const folder of reopened) both(`${folder}/*`, "allow");
  for (const name of exactNames) both(name, "deny");
  for (const module of [...repositorySettingModules().keys()].sort())
    both(module, "deny");
  for (const folder of reopened)
    for (const pattern of namePatterns) both(`${folder}/*${pattern}`, "deny");
  for (const folder of settingFolders.filter(
    (each) => ![".git", ".scratch", "test-fixtures"].includes(each)
  ))
    both(`${folder}/*`, "deny");
  return rules;
}

/** The block of .opencode/agents/dev-worker.md between its two marker comments; running this file prints it. */
export function openCodeSettingBlock() {
  return openCodeSettingRules()
    .map(
      ({ resource, effect }) =>
        `  - action: edit\n    resource: "${resource}"\n    effect: ${effect}\n`
    )
    .join("");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  process.stdout.write(openCodeSettingBlock());
