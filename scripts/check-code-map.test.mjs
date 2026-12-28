import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "@babojubot/process/launcher-setup-node";
import { test } from "node:test";
import { ownedTest } from "@babojubot/process/owned-test";
import { ownedTreeRun } from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";
import { parseAllDocuments } from "yaml";
import {
  CodeMapUnreadable,
  findCodeMapProblems,
  problemText,
  renderProblems,
} from "./check-code-map.mjs";

/** @import { TieredOwner } from "@babojubot/process/test-cleanup" */

const repository = fileURLToPath(new URL("..", import.meta.url));
const area = "docs/agents/code-map/area.md";
/** @typedef {import("./check-code-map.mjs").Scope} Scope */
/**
 * 이름·시험 이름을 찾은 범위: 줄이 가리키는 파일들 또는 저장소 전체.
 * @type {(...files: string[]) => Scope}
 */
const pointed = (...files) => ({ code: "POINTED", files });
/** @type {Scope} */
const all = { code: "ALL" };

function table(...rows) {
  return [
    "# 영역",
    "",
    "| Task / Symptom | Entrypoints | Tests |",
    "| --- | --- | --- |",
    ...rows.map((cells) => `| ${cells.join(" | ")} |`),
    "",
  ].join("\n");
}

function writeFiles(root, files) {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
}

/** @param {TieredOwner} owner */
async function problemsOf(owner, files) {
  const root = await owner.within(
    owner.make("babojubot-code-map-"),
    "SCRIPT_TEST_FOLDER"
  );
  writeFiles(root, files);
  return findCodeMapProblems({ root, files: Object.keys(files) });
}

const core = {
  "packages/core/src/run.ts": "export function planRunStart() {}\n",
  "packages/core/src/run.test.ts":
    'describe("run termination", () => { test("ends the run", () => {}); });\n',
};

ownedTest(
  "passes names that are in the files the row points to",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        [area]: table([
          "실행 시작",
          "[core/run.ts](../../../packages/core/src/run.ts) `planRunStart`",
          "[core](../../../packages/core/src/run.test.ts)",
        ]),
      }),
      []
    );
  }
);

ownedTest(
  "fails a name that is gone, naming the map file, line and name",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        [area]: table([
          "실행 시작",
          "[core/run.ts](../../../packages/core/src/run.ts) `planRunBegin`",
          "",
        ]),
      }),
      [
        {
          code: "NAME_MISSING",
          file: area,
          line: 5,
          name: "planRunBegin",
          scope: pointed("packages/core/src/run.ts"),
        },
      ]
    );
  }
);

ownedTest(
  "fails a name that lives only in a file the row does not point to",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        "packages/db/src/runs.ts": "export function claimNextRun() {}\n",
        [area]: table(["실행 시작", "core/run.ts `claimNextRun`", ""]),
      }),
      [
        {
          code: "NAME_MISSING",
          file: area,
          line: 5,
          name: "claimNextRun",
          scope: pointed("packages/core/src/run.ts"),
        },
      ]
    );
  }
);

ownedTest(
  "searches only source code when the row points to no file; data and lock files count only when the line points to them",
  "quick",
  async (owner) => {
    const files = {
      ...core,
      "docs/notes.md": "`releaseSlot`\n",
      "pnpm-lock.yaml": "packages:\n  lockedName: {}\n",
      "packages/core/package.json": JSON.stringify({ configName: 1 }),
      "apps/web/src/index.css": ".shellFrame { color: red; }\n",
      [area]: table(
        [
          "실행 시작",
          "`planRunStart`·`releaseSlot`·`lockedName`·`configName`·`shellFrame`",
          "",
        ],
        ["설정", "core/package.json `configName`", ""]
      ),
    };
    assert.deepEqual(await problemsOf(owner, files), [
      {
        code: "NAME_MISSING",
        file: area,
        line: 5,
        name: "releaseSlot",
        scope: all,
      },
      {
        code: "NAME_MISSING",
        file: area,
        line: 5,
        name: "lockedName",
        scope: all,
      },
      {
        code: "NAME_MISSING",
        file: area,
        line: 5,
        name: "configName",
        scope: all,
      },
    ]);
  }
);

ownedTest(
  "resolves short file notations under packages and apps, including test and e2e folders",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        "apps/server/test/support.ts": "export function eventually() {}\n",
        "apps/web/e2e/support/organization.ts":
          "export function railOrganizationLink() {}\n",
        "scripts/verify-changed.mjs": "export function plan() {}\n",
        [area]: table(
          ["실행 시작", "core/run.ts `planRunStart`", ""],
          ["서버 시험", "server/support.ts `eventually`", ""],
          ["E2E", "web/e2e/support/organization.ts `railOrganizationLink`", ""],
          ["검사 범위", "scripts/verify-changed.mjs `plan`", ""],
          ["파일 이름만", "`run.test.ts`", ""]
        ),
      }),
      []
    );
  }
);

ownedTest(
  "fails a file notation that matches no file",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        [area]: table(["실행 시작", "core/start.ts", ""]),
      }),
      [
        {
          code: "FILE_UNMATCHED",
          file: area,
          line: 5,
          notation: "core/start.ts",
        },
      ]
    );
  }
);

ownedTest(
  "fails a file notation that matches more than one file",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        "packages/contracts/src/run.ts": "export const runSchema = {};\n",
        [area]: table(["실행 시작", "run.ts `planRunStart`", ""]),
      }),
      [
        {
          code: "FILE_AMBIGUOUS",
          file: area,
          line: 5,
          notation: "run.ts",
          matches: [
            "packages/contracts/src/run.ts",
            "packages/core/src/run.ts",
          ],
        },
      ]
    );
  }
);

ownedTest(
  "leaves out code notations that are not identifiers: Korean, spaces, quotes, paths, commands, globs",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        [area]: table([
          '`중단하고 보내기` 버튼, `run ended` 문구, `"queued"`',
          "core/run.ts `planRunStart`, `POST /api/runs`, `/runs/:id`, `git status`, `plan*`",
          "",
        ]),
      }),
      []
    );
  }
);

const workspace = {
  "package.json": JSON.stringify({
    name: "root",
    scripts: { "check:docs": "node scripts/check-project.mjs", test: "x" },
    devDependencies: { "@types/node": "24.0.0" },
  }),
  "packages/process/package.json": JSON.stringify({
    name: "@babojubot/process",
    exports: {
      ".": "./src/index.ts",
      "./remove-folder": "./src/remove-folder.ts",
      "./fixtures/*": "./src/fixtures/*.ts",
    },
  }),
  "apps/web/package.json": JSON.stringify({
    name: "@babojubot/web",
    scripts: { "test:e2e": "playwright test" },
  }),
  "apps/web/src/main.tsx": "export {};\n",
  "packages/process/src/index.ts": "export {};\n",
  "packages/process/src/remove-folder.ts": "export {};\n",
  "packages/process/src/fixtures/lifeline.ts": "export {};\n",
};

ownedTest(
  "passes package specifiers whose workspace entry is exported or whose package is declared",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...workspace,
        [area]: table([
          "공용 실행",
          "`@babojubot/process`·`@babojubot/process/remove-folder`·`@babojubot/process/fixtures/lifeline`·`@babojubot/web/src/main.tsx`·`@types/node`",
          "",
        ]),
      }),
      []
    );
  }
);

ownedTest(
  "fails a package specifier whose entry is not exported, whose workspace package is missing or which no package declares",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...workspace,
        [area]: table([
          "공용 실행",
          "`@babojubot/process/test-cleanup`·`@babojubot/launch`·`@babojubot/web/src/gone.tsx`·`@vitest/ui`",
          "",
        ]),
      }),
      [
        {
          code: "PACKAGE_ENTRY_REFUSED",
          file: area,
          line: 5,
          specifier: "@babojubot/process/test-cleanup",
          manifest: "packages/process/package.json",
          refused: "ERR_PACKAGE_PATH_NOT_EXPORTED",
          exportKeys: [".", "./remove-folder", "./fixtures/*"],
        },
        {
          code: "PACKAGE_MISSING",
          file: area,
          line: 5,
          specifier: "@babojubot/launch",
        },
        {
          code: "PACKAGE_ENTRY_NO_EXPORTS",
          file: area,
          line: 5,
          specifier: "@babojubot/web/src/gone.tsx",
          manifest: "apps/web/package.json",
          target: "apps/web/src/gone.tsx",
        },
        {
          code: "PACKAGE_MISSING",
          file: area,
          line: 5,
          specifier: "@vitest/ui",
        },
      ]
    );
  }
);

ownedTest(
  "fails a package entry Node cannot resolve to a file: blocked with null, a missing target or a wildcard without its file",
  "quick",
  async (owner) => {
    const process = {
      name: "@babojubot/process",
      exports: {
        ".": { types: "./src/index.d.ts", import: "./src/index.ts" },
        "./remove-folder": "./src/remove-folder.ts",
        "./internal/*": null,
        "./testing": null,
        "./gone": "./src/gone.ts",
        "./fixtures/*": "./src/fixtures/*.ts",
        "./browser": { browser: "./src/browser.ts" },
      },
    };
    assert.deepEqual(
      await problemsOf(owner, {
        ...workspace,
        "packages/process/package.json": JSON.stringify(process),
        "packages/process/src/internal/secret.ts": "export {};\n",
        [area]: table([
          "공용 실행",
          "`@babojubot/process`·`@babojubot/process/remove-folder`·`@babojubot/process/fixtures/lifeline`·`@babojubot/process/testing`·`@babojubot/process/internal/secret`·`@babojubot/process/gone`·`@babojubot/process/fixtures/missing`·`@babojubot/process/browser`",
          "",
        ]),
      }),
      [
        {
          code: "PACKAGE_ENTRY_REFUSED",
          file: area,
          line: 5,
          specifier: "@babojubot/process/testing",
          manifest: "packages/process/package.json",
          refused: "ERR_PACKAGE_PATH_NOT_EXPORTED",
          exportKeys: [
            ".",
            "./remove-folder",
            "./internal/*",
            "./testing",
            "./gone",
            "./fixtures/*",
            "./browser",
          ],
        },
        {
          code: "PACKAGE_ENTRY_REFUSED",
          file: area,
          line: 5,
          specifier: "@babojubot/process/internal/secret",
          manifest: "packages/process/package.json",
          refused: "ERR_PACKAGE_PATH_NOT_EXPORTED",
          exportKeys: [
            ".",
            "./remove-folder",
            "./internal/*",
            "./testing",
            "./gone",
            "./fixtures/*",
            "./browser",
          ],
        },
        {
          code: "PACKAGE_ENTRY_TARGET_MISSING",
          file: area,
          line: 5,
          specifier: "@babojubot/process/gone",
          manifest: "packages/process/package.json",
          target: "packages/process/src/gone.ts",
        },
        {
          code: "PACKAGE_ENTRY_TARGET_MISSING",
          file: area,
          line: 5,
          specifier: "@babojubot/process/fixtures/missing",
          manifest: "packages/process/package.json",
          target: "packages/process/src/fixtures/missing.ts",
        },
        {
          code: "PACKAGE_ENTRY_REFUSED",
          file: area,
          line: 5,
          specifier: "@babojubot/process/browser",
          manifest: "packages/process/package.json",
          refused: "ERR_PACKAGE_PATH_NOT_EXPORTED",
          exportKeys: [
            ".",
            "./remove-folder",
            "./internal/*",
            "./testing",
            "./gone",
            "./fixtures/*",
            "./browser",
          ],
        },
      ]
    );
  }
);

ownedTest(
  "resolves package entries as Node does: invalid targets and the longer of two wildcard keys",
  "quick",
  async (owner) => {
    for (const order of ["short first", "long first"]) {
      const wildcards =
        order === "short first"
          ? { "./a/*": "./src/a/*.ts", "./a/*.js": "./src/aj/*.ts" }
          : { "./a/*.js": "./src/aj/*.ts", "./a/*": "./src/a/*.ts" };
      const problems = await problemsOf(owner, {
        ...workspace,
        "packages/process/package.json": JSON.stringify({
          name: "@babojubot/process",
          exports: {
            ".": "./src/index.ts",
            "./up": "./../outside.ts",
            "./nm": "./node_modules/x.ts",
            ...wildcards,
          },
        }),
        "packages/outside.ts": "export {};\n",
        "packages/process/node_modules/x.ts": "export {};\n",
        "packages/process/src/aj/x.ts": "export {};\n",
        [area]: table([
          "공용 실행",
          "`@babojubot/process/up`·`@babojubot/process/nm`·`@babojubot/process/a/x.js`",
          "",
        ]),
      });
      const refused = (specifier) => ({
        code: "PACKAGE_ENTRY_REFUSED",
        file: area,
        line: 5,
        specifier,
        manifest: "packages/process/package.json",
        refused: "ERR_INVALID_PACKAGE_TARGET",
        exportKeys: [".", "./up", "./nm", ...Object.keys(wildcards)],
      });
      assert.deepEqual(
        problems,
        [refused("@babojubot/process/up"), refused("@babojubot/process/nm")],
        order
      );
    }
  }
);

ownedTest(
  "does not take accessors, constructors or signatures as callable definitions",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        "apps/server/src/run.ts": [
          "export class Run {",
          "  get status() { return 1; }",
          "  set limit(value: number) { void value; }",
          "  constructor() {}",
          "  start() {}",
          "}",
          "export interface Table { [key: string]: number; (input: string): void; new (input: string): Table }",
        ].join("\n"),
        [area]: table([
          "실행",
          "server/run.ts `status()`·`limit()`·`Run.status()`·`start()`·`Run.start()`·`Run()`",
          "",
        ]),
      }),
      [
        {
          code: "CALLABLE_MISSING",
          file: area,
          line: 5,
          span: "status()",
          scope: pointed("apps/server/src/run.ts"),
        },
        {
          code: "CALLABLE_MISSING",
          file: area,
          line: 5,
          span: "limit()",
          scope: pointed("apps/server/src/run.ts"),
        },
        {
          code: "CALLABLE_MISSING",
          file: area,
          line: 5,
          span: "Run.status()",
          scope: pointed("apps/server/src/run.ts"),
        },
      ]
    );
  }
);

ownedTest(
  "resolves Markdown file notations to one file without searching names in them",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        "docs/agents/worker.md": "`planRunGone`\n",
        "README.md": "# r\n",
        "docs/README.md": "# d\n",
        [area]: table(
          [
            "worker 문서",
            "`docs/agents/worker.md`, worker.md `planRunGone`",
            "",
          ],
          ["없는 문서", "`docs/agents/gone.md`", ""],
          ["모호한 문서", "README.md", ""]
        ),
      }),
      [
        {
          code: "NAME_MISSING",
          file: area,
          line: 5,
          name: "planRunGone",
          scope: all,
        },
        {
          code: "FILE_UNMATCHED",
          file: area,
          line: 6,
          notation: "docs/agents/gone.md",
        },
        {
          code: "FILE_AMBIGUOUS",
          file: area,
          line: 7,
          notation: "README.md",
          matches: ["README.md", "docs/README.md"],
        },
      ]
    );
  }
);

ownedTest(
  "checks that the script a pnpm command runs is in the package.json it targets",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...workspace,
        [area]: table([
          "검사",
          "`pnpm check:docs`·`pnpm run test`·`pnpm --filter @babojubot/web run test:e2e`·`pnpm --filter=@babojubot/web test:e2e`·`pnpm exec eslint .`·`pnpm install`·`pnpm check:gone`·`pnpm --filter @babojubot/web run build`·`pnpm --filter @babojubot/nope test`",
          "",
        ]),
      }),
      [
        {
          code: "PNPM_NO_SCRIPT",
          file: area,
          line: 5,
          command: "pnpm check:gone",
          manifest: "package.json",
          script: "check:gone",
        },
        {
          code: "PNPM_NO_SCRIPT",
          file: area,
          line: 5,
          command: "pnpm --filter @babojubot/web run build",
          manifest: "apps/web/package.json",
          script: "build",
        },
        {
          code: "PNPM_NO_PACKAGE",
          file: area,
          line: 5,
          command: "pnpm --filter @babojubot/nope test",
          target: "@babojubot/nope",
        },
      ]
    );
  }
);

ownedTest(
  "passes a state value written as a string in the file",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        "packages/contracts/src/run.ts":
          'export const runStates = ["queued", "running"];\n',
        [area]: table([
          "실행 상태 `queued`·`running`",
          "contracts/run.ts `runStates`",
          "",
        ]),
      }),
      []
    );
  }
);

ownedTest(
  "reads dotted names as paths of classes, interfaces, object constants, type literals and enums",
  "quick",
  async (owner) => {
    const dispatcher = [
      "class RunDispatcher {",
      "  #settle() {}",
      "  start() {}",
      "}",
      "interface RunningServer { close(): void }",
      "export const queryKeys = { overview: ['overview'], nested: { deep: 1 } } as const;",
      "type Options = { clock: { now(): number } };",
      "enum Stage { Planning }",
      "const hub = new EventHub();",
      "hub.publish('message.created');",
    ].join("\n");
    const problems = await problemsOf(owner, {
      "apps/server/src/dispatcher.ts": dispatcher,
      [area]: table([
        "깨우기",
        "server/dispatcher.ts `RunDispatcher.start`·`#settle`·`start()`·`RunningServer.close`·`queryKeys.overview`·`queryKeys.nested.deep`·`Options.clock.now`·`Stage.Planning`·`message.created`·`hub.publish`·`RunDispatcher.kick`",
        "",
      ]),
    });
    assert.deepEqual(problems, [
      {
        code: "NAME_MISSING",
        file: area,
        line: 5,
        name: "hub.publish",
        scope: pointed("apps/server/src/dispatcher.ts"),
      },
      {
        code: "NAME_MISSING",
        file: area,
        line: 5,
        name: "RunDispatcher.kick",
        scope: pointed("apps/server/src/dispatcher.ts"),
      },
    ]);
  }
);

ownedTest(
  "checks a notation with call parentheses against what can be called, not strings or value properties",
  "quick",
  async (owner) => {
    const selection = [
      'export const selectionEvent = "watchSelection";',
      "export const settings = { pollSelection: 1, readSelection: () => 1 };",
      "export interface Viewer { zoom: number; pan(by: number): void; tilt: (by: number) => void }",
      "export enum Mode { resetSelection }",
      "export function keepSelection() {}",
      "export const dropSelection = function () {};",
      "export class Selector { stop() {} }",
      "export const pickSelection = (id: string) => id;",
    ].join("\n");
    assert.deepEqual(
      await problemsOf(owner, {
        "apps/web/src/selection.ts": selection,
        [area]: table([
          "선택",
          "web/selection.ts `watchSelection()`·`pollSelection()`·`zoom()`·`resetSelection()`·`readSelection()`·`pan(by)`·`tilt(by)`·`keepSelection()`·`dropSelection()`·`Selector()`·`stop()`·`Selector.stop()`·`pickSelection(id)`·`watchSelection`",
          "",
        ]),
      }),
      [
        {
          code: "CALLABLE_MISSING",
          file: area,
          line: 5,
          span: "watchSelection()",
          scope: pointed("apps/web/src/selection.ts"),
        },
        {
          code: "CALLABLE_MISSING",
          file: area,
          line: 5,
          span: "pollSelection()",
          scope: pointed("apps/web/src/selection.ts"),
        },
        {
          code: "CALLABLE_MISSING",
          file: area,
          line: 5,
          span: "zoom()",
          scope: pointed("apps/web/src/selection.ts"),
        },
        {
          code: "CALLABLE_MISSING",
          file: area,
          line: 5,
          span: "resetSelection()",
          scope: pointed("apps/web/src/selection.ts"),
        },
      ]
    );
  }
);

ownedTest(
  "fails a name whose definition is gone though a comment or another word still holds it",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        "packages/core/src/run.ts": [
          "// planRunStart는 planRun으로 합쳤다.",
          "/** planRunBegin도 없다. */",
          "export function planRun() { return 'planRunStart was here'; }",
        ].join("\n"),
        [area]: table([
          "실행 시작",
          "core/run.ts `planRunStart`·`planRunBegin`·`planRun`",
          "",
        ]),
      }),
      [
        {
          code: "NAME_MISSING",
          file: area,
          line: 5,
          name: "planRunStart",
          scope: pointed("packages/core/src/run.ts"),
        },
        {
          code: "NAME_MISSING",
          file: area,
          line: 5,
          name: "planRunBegin",
          scope: pointed("packages/core/src/run.ts"),
        },
      ]
    );
  }
);

ownedTest(
  "fails a name the file only imports or calls; the defining file must be on the line",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        "packages/db/src/runs.ts": "export async function claimNextRun() {}\n",
        "apps/server/src/dispatcher.ts":
          'import { claimNextRun } from "@babojubot/db";\nawait claimNextRun();\n',
        [area]: table(
          ["깨우기", "server/dispatcher.ts `claimNextRun`", ""],
          ["깨우기", "server/dispatcher.ts, db/runs.ts `claimNextRun`", ""]
        ),
      }),
      [
        {
          code: "NAME_MISSING",
          file: area,
          line: 5,
          name: "claimNextRun",
          scope: pointed("apps/server/src/dispatcher.ts"),
        },
      ]
    );
  }
);

ownedTest(
  "accepts declarations of every kind, exported or not, in TypeScript and JavaScript files",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        "packages/core/src/kinds.ts": [
          "function localPlan() {}",
          "export class Planner { readonly limit = 1; constructor(private readonly clock: Clock) {} get size() { return 1; } }",
          "interface Clock { now(): number }",
          "export type Choice = 'a' | 'b';",
          "const { first, second: renamed } = pair;",
          "enum Stage { Planning, Done }",
          "export { localPlan as exportedPlan };",
          "const handlers = { onStop, 'kebab-key': 1 };",
        ].join("\n"),
        "scripts/tool.mjs":
          "export const toolName = 'x';\nfunction helper() {}\n",
        [area]: table(
          [
            "종류",
            "core/kinds.ts `localPlan`·`Planner`·`limit`·`clock`·`size`·`Clock`·`now`·`Choice`·`first`·`renamed`·`Stage`·`Done`·`exportedPlan`·`onStop`·`kebab-key`",
            "",
          ],
          ["스크립트", "scripts/tool.mjs `toolName`·`helper`", ""]
        ),
      }),
      []
    );
  }
);

ownedTest(
  "takes property names of unnamed object types and JSX attributes as definitions",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        "apps/server/src/dispatcher.ts":
          "export class RunDispatcher { constructor(options: { onLoginRequired?: () => void }) {} }\n",
        "apps/web/src/shell.tsx":
          "export function Shell() { return <Sheet onCloseAutoFocus={() => {}} />; }\n",
        [area]: table(
          [
            "준비 확인",
            "server/dispatcher.ts `onLoginRequired`·`onLoginGone`",
            "",
          ],
          ["포커스", "web/shell.tsx `Shell`·`onCloseAutoFocus`", ""]
        ),
      }),
      [
        {
          code: "NAME_MISSING",
          file: area,
          line: 5,
          name: "onLoginGone",
          scope: pointed("apps/server/src/dispatcher.ts"),
        },
      ]
    );
  }
);

ownedTest(
  "passes an identifier-shaped notation in the test column as a test title or a name the line's files define",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        "apps/server/test/notifications.test.ts":
          'describe("Inbox", () => {});\nexport function respondWithTools() {}\n',
        [area]: table([
          "Inbox",
          "",
          "[알림 API](../../../apps/server/test/notifications.test.ts) `Inbox`·`respondWithTools`·`InboxGone`",
        ]),
      }),
      [
        {
          code: "TEST_NAME_OR_NAME_MISSING",
          file: area,
          line: 5,
          name: "InboxGone",
          scope: pointed("apps/server/test/notifications.test.ts"),
        },
      ]
    );
  }
);

ownedTest(
  "takes an environment variable's read site as its definition, not other property reads",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        "apps/server/src/main.ts": [
          "const providers = process.env.BABOJUBOT_PROVIDERS;",
          "const fake = env.BABOJUBOT_FAKE_PROVIDERS;",
          "const other = options.BABOJUBOT_OTHER;",
        ].join("\n"),
        [area]: table([
          "설정",
          "server/main.ts `BABOJUBOT_PROVIDERS`·`BABOJUBOT_FAKE_PROVIDERS`·`BABOJUBOT_OTHER`",
          "",
        ]),
      }),
      [
        {
          code: "NAME_MISSING",
          file: area,
          line: 5,
          name: "BABOJUBOT_OTHER",
          scope: pointed("apps/server/src/main.ts"),
        },
      ]
    );
  }
);

ownedTest(
  "keeps the parse error of a YAML file it cannot read",
  "quick",
  async (owner) => {
    const file = ".github/workflows/scaffold.yml";
    const yaml = "a: [\n";
    const [document] = parseAllDocuments(yaml);
    assert.ok(document, "YAML reported no document");
    const parseError = document.errors[0];
    assert.ok(parseError, "YAML reported no parse error");
    await assert.rejects(
      () =>
        problemsOf(owner, {
          [file]: yaml,
          [area]: table(["CI", "scaffold.yml `a`", ""]),
        }),
      (error) => {
        assert.ok(error instanceof CodeMapUnreadable);
        assert.deepEqual(
          {
            name: error.name,
            code: error.code,
            file: error.file,
            cause: error.cause,
          },
          {
            name: "CodeMapUnreadable",
            code: "YAML_UNREADABLE",
            file,
            cause: parseError,
          }
        );
        return true;
      }
    );
  }
);

ownedTest(
  "reads JSON and YAML keys and values, and other text files without their comments",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        "harness/roles/lead/role.json": JSON.stringify({
          heartbeatMinutes: 30,
          skills: ["planning"],
        }),
        ".github/workflows/scaffold.yml":
          "jobs:\n  test-windows:\n    name: windows # test-gone\n",
        "apps/web/src/index.css":
          "/* skip-gone */\n@media (prefers-reduced-motion: reduce) { .skip-link { color: red; } }\n",
        [area]: table(
          ["Role", "roles/lead/role.json `heartbeatMinutes`·`planning`", ""],
          ["CI", "scaffold.yml `test-windows`·`windows`·`test-gone`", ""],
          [
            "화면",
            "web/index.css `prefers-reduced-motion`·`skip-link`·`skip-gone`",
            "",
          ]
        ),
      }),
      [
        {
          code: "NAME_MISSING",
          file: area,
          line: 6,
          name: "test-gone",
          scope: pointed(".github/workflows/scaffold.yml"),
        },
        {
          code: "NAME_MISSING",
          file: area,
          line: 7,
          name: "skip-gone",
          scope: pointed("apps/web/src/index.css"),
        },
      ]
    );
  }
);

ownedTest(
  "takes test names only from describe, it and test titles",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        "apps/server/test/isolation.test.ts": [
          "// isolated runs used to be here",
          "const label = 'stale runs';",
          'describe.skipIf(!available)("isolated runs on a real Docker engine", () => {',
          '  it("keeps the relay", () => {});',
          '  test.describe("container mounts", () => {});',
          "});",
        ].join("\n"),
        [area]: table(
          [
            "격리",
            "",
            "[서버](../../../apps/server/test/isolation.test.ts) `isolated runs on…`·`keeps the relay`·`container mounts`",
          ],
          [
            "격리",
            "",
            "[서버](../../../apps/server/test/isolation.test.ts) `isolated runs`·`stale runs`",
          ]
        ),
      }),
      [
        {
          code: "TEST_NAME_MISSING",
          file: area,
          line: 6,
          testName: "isolated runs",
          scope: pointed("apps/server/test/isolation.test.ts"),
        },
        {
          code: "TEST_NAME_MISSING",
          file: area,
          line: 6,
          testName: "stale runs",
          scope: pointed("apps/server/test/isolation.test.ts"),
        },
      ]
    );
  }
);

ownedTest("matches names as whole words", "quick", async (owner) => {
  assert.deepEqual(
    await problemsOf(owner, {
      ...core,
      [area]: table(["실행 시작", "core/run.ts `planRun`·`no-run`", ""]),
    }),
    [
      {
        code: "NAME_MISSING",
        file: area,
        line: 5,
        name: "planRun",
        scope: pointed("packages/core/src/run.ts"),
      },
      {
        code: "NAME_MISSING",
        file: area,
        line: 5,
        name: "no-run",
        scope: pointed("packages/core/src/run.ts"),
      },
    ]
  );
});

ownedTest(
  "checks describe names in the test column against the row's test files",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        [area]: table(
          [
            "실행 끝",
            "core/run.ts",
            "[core](../../../packages/core/src/run.test.ts) `run termination`",
          ],
          [
            "실행 끝 앞부분",
            "core/run.ts",
            "[core](../../../packages/core/src/run.test.ts) `run termin…`",
          ],
          [
            "실행 끝 옛 이름",
            "core/run.ts",
            "[core](../../../packages/core/src/run.test.ts) `run ending`",
          ]
        ),
      }),
      [
        {
          code: "TEST_NAME_MISSING",
          file: area,
          line: 7,
          testName: "run ending",
          scope: pointed("packages/core/src/run.test.ts"),
        },
      ]
    );
  }
);

ownedTest(
  "searches every test file for a test name when the row points to none",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        [area]: table(
          ["실행 끝", "", "실행 API `run termination`"],
          ["실행 끝 옛 이름", "", "실행 API `run ending`"]
        ),
      }),
      [
        {
          code: "TEST_NAME_MISSING",
          file: area,
          line: 6,
          testName: "run ending",
          scope: all,
        },
      ]
    );
  }
);

ownedTest(
  "does not read test names outside the test column",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        [area]: table(["`run ending` 문구", "core/run.ts", ""]),
      }),
      []
    );
  }
);

ownedTest(
  "checks paragraph lines with the same rules and skips fenced code blocks",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        [area]: [
          "# 영역",
          "",
          "```text",
          "claimNextRun → core/start.ts `planRunBegin`",
          "```",
          "",
          "늦은 시작은 core/run.ts `planRunStart`, 끝은 `planRunEnd`에서 시작합니다.",
          "",
        ].join("\n"),
      }),
      [
        {
          code: "NAME_MISSING",
          file: area,
          line: 7,
          name: "planRunEnd",
          scope: pointed("packages/core/src/run.ts"),
        },
      ]
    );
  }
);

ownedTest(
  "reads only the code map index and its section files",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        "docs/agents/code-map.md": "목차: `planRunStart`, `planRunGone`\n",
        "docs/current-implementation.md": "`planRunGone`\n",
        "docs/agents/code-map/nested/old.md": "`planRunGone`\n",
      }),
      [
        {
          code: "NAME_MISSING",
          file: "docs/agents/code-map.md",
          line: 1,
          name: "planRunGone",
          scope: all,
        },
      ]
    );
  }
);

ownedTest(
  "skips listed paths that are not regular files, such as a link to a folder",
  "quick",
  async (owner) => {
    const root = await owner.within(
      owner.make("babojubot-code-map-"),
      "SCRIPT_TEST_FOLDER"
    );
    const files = {
      ...core,
      [area]: table(["실행 시작", "`planRunGone`", ""]),
    };
    writeFiles(root, files);
    // Git은 폴더를 가리키는 링크를 파일 하나로 적는다(.claude/skills/reference-first).
    mkdirSync(path.join(root, ".claude/skills/reference-first"), {
      recursive: true,
    });
    const problems = findCodeMapProblems({
      root,
      files: [...Object.keys(files), ".claude/skills/reference-first"],
    });
    assert.deepEqual(problems, [
      {
        code: "NAME_MISSING",
        file: area,
        line: 5,
        name: "planRunGone",
        scope: all,
      },
    ]);
  }
);

ownedTest(
  "recognizes file notations with one rule inside and outside backticks, by the extensions the repository tracks or can read",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        "packages/process/src/job-object-launcher.cs": "class Launcher { }\n",
        ".github/workflows/scaffold.yml": "jobs: {}\n",
        [area]: table(
          [
            "실행기",
            "`process/job-object-launcher.cs` `Launcher`, process/gone.cs",
            "",
          ],
          ["화면", "`web/gone.jsx`, web/other.jsx", ""],
          [
            "CI",
            ".github/workflows/scaffold.yml, .github/workflows/missing.yml",
            "",
          ]
        ),
      }),
      [
        {
          code: "FILE_UNMATCHED",
          file: area,
          line: 5,
          notation: "process/gone.cs",
        },
        {
          code: "FILE_UNMATCHED",
          file: area,
          line: 6,
          notation: "web/other.jsx",
        },
        {
          code: "FILE_UNMATCHED",
          file: area,
          line: 6,
          notation: "web/gone.jsx",
        },
        {
          code: "FILE_UNMATCHED",
          file: area,
          line: 7,
          notation: ".github/workflows/missing.yml",
        },
      ]
    );
  }
);

ownedTest(
  "checks folder notations against the tracked files",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        "scripts/tool.mjs": "export {};\n",
        [area]: table(["폴더", "`scripts/`·`core/`·`set-aside/`", ""]),
      }),
      [
        {
          code: "FOLDER_UNMATCHED",
          file: area,
          line: 5,
          notation: "set-aside/",
        },
      ]
    );
  }
);

ownedTest(
  "fails a code notation that no rule classifies, and leaves out only the shapes the exclusion rules name",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        [area]: table([
          "실행 시작",
          "core/run.ts `planRunStart`, `run ended` `실행 중` `/api/runs` `plan*` `{a,b}` `.skip-link` `--color-slate-500` `-2` `()` `MAP_PERF=1` `a:b`",
          "",
        ]),
      }),
      [
        {
          code: "NOTATION_UNCLASSIFIED",
          file: area,
          line: 5,
          span: "MAP_PERF=1",
        },
        { code: "NOTATION_UNCLASSIFIED", file: area, line: 5, span: "a:b" },
      ]
    );
  }
);

ownedTest(
  "reads a bare package name as a package that some package.json must declare, not as a name an import string satisfies",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...workspace,
        "scripts/tool.mjs":
          'import ts from "typescript";\nimport pad from "leftpad";\nconst lazy = await import("lazypkg");\nconst req = require("reqpkg");\n',
        [area]: table([
          "도구",
          "scripts/tool.mjs `@types/node`·`leftpad`·`lazypkg`·`reqpkg`",
          "",
        ]),
      }),
      [
        {
          code: "NAME_MISSING",
          file: area,
          line: 5,
          name: "leftpad",
          scope: pointed("scripts/tool.mjs"),
        },
        {
          code: "NAME_MISSING",
          file: area,
          line: 5,
          name: "lazypkg",
          scope: pointed("scripts/tool.mjs"),
        },
        {
          code: "NAME_MISSING",
          file: area,
          line: 5,
          name: "reqpkg",
          scope: pointed("scripts/tool.mjs"),
        },
      ]
    );
    assert.deepEqual(
      await problemsOf(owner, {
        ...workspace,
        "package.json": JSON.stringify({
          name: "root",
          devDependencies: { typescript: "6.0.0", yaml: "2.0.0" },
        }),
        [area]: table(["도구", "`typescript`·`yaml`", ""]),
      }),
      []
    );
  }
);

ownedTest(
  "skips code blocks by CommonMark: tilde and longer fences, unclosed fences and indented blocks, but not indented paragraph or list continuations",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        [area]: [
          "# 영역",
          "",
          "~~~text",
          "`goneInTilde`",
          "~~~",
          "",
          "````md",
          "```",
          "`goneInLongFence`",
          "````",
          "",
          "    `goneInIndentedBlock`",
          "",
          "문단 첫 줄 `planRunStart`",
          "    `goneInParagraphContinuation`",
          "",
          "- 목록 항목 `planRunStart`",
          "",
          "    `goneInListContinuation`",
          "",
          "```",
          "`goneInUnclosedFence`",
        ].join("\n"),
      }),
      [
        {
          code: "NAME_MISSING",
          file: area,
          line: 15,
          name: "goneInParagraphContinuation",
          scope: all,
        },
        {
          code: "NAME_MISSING",
          file: area,
          line: 19,
          name: "goneInListContinuation",
          scope: all,
        },
      ]
    );
  }
);

ownedTest(
  "reads code spans and table cells by CommonMark and GFM: backtick runs of equal length and escaped pipes",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        [area]: [
          "# 영역",
          "",
          "| Task / Symptom | Entrypoints | Tests |",
          "| --- | --- | --- |",
          "| 실행 | core/run.ts ``planRunStart`` `` `planRunGone` `` \\| `planRunEnd` | |",
          "",
        ].join("\n"),
      }),
      [
        {
          code: "NAME_MISSING",
          file: area,
          line: 5,
          name: "planRunEnd",
          scope: pointed("packages/core/src/run.ts"),
        },
      ]
    );
  }
);

ownedTest(
  "reads blocks by the parser: reference links point to files, block quotes are checked, HTML blocks are not Markdown",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        [area]: [
          "# 영역",
          "",
          "| Task / Symptom | Entrypoints | Tests |",
          "| --- | --- | --- |",
          "| 실행 | [core][run] `planRunStart`·`planRunGone` | |",
          "",
          "> 인용 `planRunQuoted`",
          "",
          "<div>",
          "`planRunInHtml`",
          "</div>",
          "",
          "[run]: ../../../packages/core/src/run.ts",
          "",
        ].join("\n"),
      }),
      [
        {
          code: "NAME_MISSING",
          file: area,
          line: 5,
          name: "planRunGone",
          scope: pointed("packages/core/src/run.ts"),
        },
        {
          code: "NAME_MISSING",
          file: area,
          line: 7,
          name: "planRunQuoted",
          scope: all,
        },
      ]
    );
  }
);

// CommonMark(§4.7)는 같은 이름의 참조 정의가 둘이면 첫 정의를 쓴다.
ownedTest(
  "resolves a reference link by its first definition, as CommonMark renders it",
  "quick",
  async (owner) => {
    assert.deepEqual(
      await problemsOf(owner, {
        ...core,
        "packages/core/src/other.ts": "export function otherOnly() {}\n",
        [area]: [
          "# 영역",
          "",
          "| Task / Symptom | Entrypoints | Tests |",
          "| --- | --- | --- |",
          "| 실행 | [core][run] `planRunStart`·`otherOnly` | |",
          "",
          "[run]: ../../../packages/core/src/run.ts",
          "[RUN]: ../../../packages/core/src/other.ts",
          "",
        ].join("\n"),
      }),
      [
        {
          code: "NAME_MISSING",
          file: area,
          line: 5,
          name: "otherOnly",
          scope: pointed("packages/core/src/run.ts"),
        },
      ]
    );
  }
);

/** @typedef {import("./check-code-map.mjs").CodeMapProblem} CodeMapProblem */

// 글이 code에서 나오는지 보도록 code마다 같은 필드 값을 쓴다.
const at = { file: area, line: 5 };
const manifest = "packages/process/package.json";
const specifier = "@babojubot/process/gone";
const target = "packages/process/src/gone.ts";
const command = "pnpm --filter @babojubot/web run build";
const scope = pointed(
  "packages/core/src/run.ts",
  "packages/core/src/run.test.ts"
);

/** @type {{ [C in CodeMapProblem["code"]]: { problem: Extract<CodeMapProblem, { code: C }>, text: string } }} */
const problemLines = {
  FOLDER_UNMATCHED: {
    problem: { code: "FOLDER_UNMATCHED", ...at, notation: "core/run" },
    text: `${area}:5: 맞는 폴더가 없는 폴더 표기 \`core/run\``,
  },
  FILE_UNMATCHED: {
    problem: { code: "FILE_UNMATCHED", ...at, notation: "core/run" },
    text: `${area}:5: 맞는 파일이 없는 파일 표기 \`core/run\``,
  },
  FILE_AMBIGUOUS: {
    problem: {
      code: "FILE_AMBIGUOUS",
      ...at,
      notation: "core/run",
      matches: ["packages/core/src/run.ts", "packages/core/src/run.test.ts"],
    },
    text: `${area}:5: 여러 파일과 맞는 파일 표기 \`core/run\`: packages/core/src/run.ts, packages/core/src/run.test.ts — 경로를 더 적어 하나로 좁히세요`,
  },
  NOTATION_UNCLASSIFIED: {
    problem: { code: "NOTATION_UNCLASSIFIED", ...at, span: "core/run" },
    text: `${area}:5: 분류할 수 없는 코드 표기 \`core/run\` — 파일·폴더·패키지·pnpm 명령·이름·제외 규칙(문구, HTTP 경로, 무늬, 점·대시로 시작, 기호만) 어디에도 맞지 않음`,
  },
  PACKAGE_MISSING: {
    problem: { code: "PACKAGE_MISSING", ...at, specifier },
    text: `${area}:5: 없는 패키지 \`${specifier}\` — workspace 패키지가 아니고 어느 package.json에도 의존성으로 없음`,
  },
  PACKAGE_ENTRY_NO_EXPORTS: {
    problem: {
      code: "PACKAGE_ENTRY_NO_EXPORTS",
      ...at,
      specifier,
      manifest,
      target,
    },
    text: `${area}:5: 없는 패키지 입구 \`${specifier}\` — ${manifest}에 exports가 없고 ${target} 파일도 없음`,
  },
  PACKAGE_ENTRY_REFUSED: {
    problem: {
      code: "PACKAGE_ENTRY_REFUSED",
      ...at,
      specifier,
      manifest,
      refused: "ERR_PACKAGE_PATH_NOT_EXPORTED",
      exportKeys: [".", "./fixtures/*"],
    },
    text: `${area}:5: 없는 패키지 입구 \`${specifier}\` — Node가 ${manifest}의 exports로 풀지 못함(ERR_PACKAGE_PATH_NOT_EXPORTED); exports: ., ./fixtures/*`,
  },
  PACKAGE_ENTRY_TARGET_MISSING: {
    problem: {
      code: "PACKAGE_ENTRY_TARGET_MISSING",
      ...at,
      specifier,
      manifest,
      target,
    },
    text: `${area}:5: 없는 패키지 입구 \`${specifier}\` — ${manifest} exports가 푼 ${target} 파일이 없음`,
  },
  PNPM_NO_ROOT: {
    problem: { code: "PNPM_NO_ROOT", ...at, command },
    text: `${area}:5: 없는 pnpm 스크립트 \`${command}\` — 뿌리 package.json 없음`,
  },
  PNPM_NO_PACKAGE: {
    problem: {
      code: "PNPM_NO_PACKAGE",
      ...at,
      command,
      target: "@babojubot/web",
    },
    text: `${area}:5: 없는 pnpm 스크립트 \`${command}\` — workspace 패키지 @babojubot/web 없음`,
  },
  PNPM_NO_SCRIPT: {
    problem: {
      code: "PNPM_NO_SCRIPT",
      ...at,
      command,
      manifest: "apps/web/package.json",
      script: "build",
    },
    text: `${area}:5: 없는 pnpm 스크립트 \`${command}\` — apps/web/package.json의 scripts에 build 없음`,
  },
  NAME_MISSING: {
    problem: { code: "NAME_MISSING", ...at, name: "planRun", scope },
    text: `${area}:5: 없는 이름 \`planRun\` — 이 줄이 가리키는 파일: packages/core/src/run.ts, packages/core/src/run.test.ts`,
  },
  TEST_NAME_OR_NAME_MISSING: {
    problem: {
      code: "TEST_NAME_OR_NAME_MISSING",
      ...at,
      name: "planRun",
      scope,
    },
    text: `${area}:5: 없는 시험 이름·이름 \`planRun\` — 이 줄이 가리키는 파일: packages/core/src/run.ts, packages/core/src/run.test.ts`,
  },
  CALLABLE_MISSING: {
    problem: { code: "CALLABLE_MISSING", ...at, span: "planRun()", scope },
    text: `${area}:5: 부를 수 있는 정의가 없는 호출 표기 \`planRun()\` — 이 줄이 가리키는 파일: packages/core/src/run.ts, packages/core/src/run.test.ts`,
  },
  TEST_NAME_MISSING: {
    problem: { code: "TEST_NAME_MISSING", ...at, testName: "planRun", scope },
    text: `${area}:5: 없는 시험 이름 \`planRun\` — 이 줄이 가리키는 시험 파일: packages/core/src/run.ts, packages/core/src/run.test.ts`,
  },
};

/** 범위가 저장소 전체(`ALL`)일 때의 글. 시험 이름만 시험 파일 전체에서 찾는다. */
const everywhereLines = {
  NAME_MISSING: `${area}:5: 없는 이름 \`planRun\` — 저장소 소스 코드 전체에서 찾음`,
  TEST_NAME_OR_NAME_MISSING: `${area}:5: 없는 시험 이름·이름 \`planRun\` — 저장소 소스 코드 전체에서 찾음`,
  CALLABLE_MISSING: `${area}:5: 부를 수 있는 정의가 없는 호출 표기 \`planRun()\` — 저장소 소스 코드 전체에서 찾음`,
  TEST_NAME_MISSING: `${area}:5: 없는 시험 이름 \`planRun\` — 저장소 시험 파일 전체에서 찾음`,
};

test("renders each code-map problem as its line, and the command's stderr as the lines and a closing count", () => {
  for (const { problem, text } of Object.values(problemLines))
    assert.equal(problemText(problem), text, problem.code);
  for (const code of /** @type {const} */ ([
    "NAME_MISSING",
    "TEST_NAME_OR_NAME_MISSING",
    "CALLABLE_MISSING",
    "TEST_NAME_MISSING",
  ]))
    assert.equal(
      problemText({ ...problemLines[code].problem, scope: all }),
      everywhereLines[code],
      code
    );
  const texts = [
    ...Object.values(problemLines).map(({ text }) => text),
    ...Object.values(everywhereLines),
  ];
  assert.equal(new Set(texts).size, texts.length);
  const found = [problemLines.FILE_UNMATCHED, problemLines.PACKAGE_MISSING];
  assert.equal(
    renderProblems(found.map(({ problem }) => problem)),
    `${found.map(({ text }) => `${text}\n`).join("")}코드 지도에서 문제 ${found.length}개를 찾았습니다. 지도를 코드에 맞게 고치세요(규칙: scripts/check-code-map.mjs 머리말).\n`
  );
});

ownedTest(
  "the command checks Git's file list and fails with the problems",
  "process",
  async (owner) => {
    const fixture = await owner.within(
      owner.make("babojubot-code-map-cli-"),
      "SCRIPT_TEST_FOLDER"
    );
    for (const script of [
      "scripts/check-code-map.mjs",
      "scripts/markdown.mjs",
      "scripts/package-exports.ts",
      "scripts/test-files.mjs",
    ]) {
      mkdirSync(path.dirname(path.join(fixture, script)), {
        recursive: true,
      });
      copyFileSync(path.join(repository, script), path.join(fixture, script));
    }
    // 복사한 검사기가 저장소의 typescript·yaml을 가져가도록 node_modules를 잇는다.
    symlinkSync(
      path.join(repository, "node_modules"),
      path.join(fixture, "node_modules"),
      "junction"
    );
    writeFiles(fixture, {
      ".gitignore": ".worktrees/\nnode_modules\n",
      ...core,
      // Git이 무시하는 worktree의 같은 이름은 찾은 것으로 치지 않는다.
      ".worktrees/other/packages/db/src/runs.ts":
        "export function claimNextRun() {}\n",
      [area]: table(["실행 시작", "`planRunStart`·`claimNextRun`", ""]),
    });
    execFileSync("git", ["init"], {
      timeout: stageTierMs.step,
      killSignal: "SIGKILL",
      cwd: fixture,
      stdio: "ignore",
    });

    const result = await ownedTreeRun(
      owner,
      {
        command: [process.execPath, "scripts/check-code-map.mjs"],
        args: [],
        cwd: fixture,
        env: process.env,
        limitMs: stageTierMs.step,
      },
      "the code-map command"
    );
    assert.deepEqual(result, {
      code: 1,
      signal: null,
      stdout: "",
      stderr: renderProblems([
        {
          code: "NAME_MISSING",
          file: area,
          line: 5,
          name: "claimNextRun",
          scope: all,
        },
      ]),
    });
  }
);
