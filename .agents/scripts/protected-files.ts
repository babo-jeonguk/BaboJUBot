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
  const unresolved = (from: string, specifier: string, why: string) =>
    new Error(
      `${from} imports "${specifier}", which ${why}; the files a check setting imports must resolve to protect them (.agents/scripts/protected-files.ts)`
    );
  const resolve = (from: string, specifier: string): string | undefined => {
    if (/^(?:\.{1,2}\/|\/|file:)/.test(specifier)) {
      const url = new URL(specifier, pathToFileURL(path.join(root, from)));
      const file = repositoryRelative(root, fileURLToPath(url));
      if (!present.has(file))
        throw unresolved(
          from,
          specifier,
          "does not resolve to a repository file"
        );
      return file;
    }
    if (specifier.startsWith("#"))
      throw unresolved(
        from,
        specifier,
        "is a package import this check does not resolve"
      );
    const name = [...packages.keys()].find(
      (each) => specifier === each || specifier.startsWith(`${each}/`)
    );
    if (name === undefined) return undefined;
    const folder = packages.get(name) ?? ".";
    const entry = specifier === name ? "." : `.${specifier.slice(name.length)}`;
    const resolved = resolvePackageEntry(path.join(root, folder), name, entry);
    if ("refused" in resolved)
      throw unresolved(from, specifier, `Node refuses (${resolved.refused})`);
    const file = repositoryRelative(root, resolved.file);
    if (!present.has(file))
      throw unresolved(
        from,
        specifier,
        `resolves to ${file}, which is not a repository file`
      );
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

/** Why the worker may not edit `file` (a repository path with `/`), or undefined when it may. */
export function protectedReason(file: string): string | undefined {
  const pieces = file.split("/");
  const name = pieces.at(-1) ?? "";
  if (isTestFile(file)) return "test file";
  if (name === ".env" || name.startsWith(".env.")) return "secret";
  const folder = pieces.slice(0, -1).find((piece) => folders.has(piece));
  if (folder !== undefined) return `inside ${folder}/`;
  if (isSettingName(name)) return "check setting";
  const setting = repositorySettingModules().get(file);
  if (setting !== undefined) return `imported by the check setting ${setting}`;
  if (name.endsWith(".md")) return "document";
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
