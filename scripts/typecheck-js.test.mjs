import assert from "node:assert/strict";
import {
  copyFileSync,
  globSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { ownedTest } from "@babojubot/process/owned-test";
import { repositoryFiles } from "./git.ts";
import { gitEnvironment, gitRepository } from "./git-fixture.ts";
import {
  configInputs,
  ConfigUnreadable,
  diagnosticsOf,
  isJavaScript,
  isTypeScriptConfig,
  javaScriptConfigs,
  ownershipProblems,
  ownershipText,
  readConfig,
  summaryLine,
} from "./typecheck-js.mjs";
import { codeFormatNames } from "./test-files.mjs";

/** @import { TieredOwner } from "@babojubot/process/test-cleanup" */

const root = fileURLToPath(new URL("..", import.meta.url));
const at = (folder) => ({ root: folder, env: gitEnvironment });

test("pnpm typecheck runs the JS check after the package type checks", () => {
  const { scripts } = JSON.parse(
    readFileSync(path.join(root, "package.json"), "utf8")
  );
  assert.deepEqual(scripts.typecheck.split(" && "), [
    "pnpm -r --if-present run typecheck",
    "pnpm run typecheck:tools",
    "pnpm run typecheck:js",
  ]);
  assert.equal(scripts["typecheck:tools"], "tsc -p tsconfig.tools.json");
  assert.equal(scripts["typecheck:js"], "node scripts/typecheck-js.mjs");
});

const typeScriptAreas = Object.freeze([".agents/"]);

test("an area moved to TypeScript has no JS file", () => {
  const javaScript = repositoryFiles(at(root)).filter(isJavaScript);
  assert.deepEqual(
    javaScript.filter((file) =>
      typeScriptAreas.some((area) => file.startsWith(area))
    ),
    []
  );
});

// 각 폴더의 tsconfig.json은 lint가 타입 정보를 얻는 설정이다. scripts의 설정은 남은 JS 때문에 느슨하므로 그 안의 .ts는 tools 설정이 엄격하게 본다.
test("every TypeScript file outside the packages is type-checked strictly", () => {
  const tools = readConfig(path.join(root, "tsconfig.tools.json"));
  assert.equal(tools.options.strict, true);
  assert.notEqual(tools.options.noImplicitAny, false);
  assert.notEqual(tools.options.checkJs, true);
  const checked = new Set(
    tools.fileNames.map((file) =>
      path.relative(root, file).replaceAll("\\", "/")
    )
  );
  // 자기 설정을 가진 시험 묶음(scripts/fixtures의 실패 확인용 vitest 전역)은 여기 들지 않고 그 설정이 맡는다.
  const typeScript = [
    ...typeScriptAreas.map((area) => `${area}tsconfig.json`),
    "scripts/tsconfig.json",
  ]
    .flatMap((config) =>
      readConfig(path.join(root, config)).fileNames.map((file) =>
        path.relative(root, file).replaceAll("\\", "/")
      )
    )
    .filter((file) => /\.[cm]?tsx?$/.test(file));
  assert.ok(
    typeScript.some((file) => file.startsWith(".agents/")),
    "no TypeScript in the agent tools"
  );
  assert.deepEqual(
    typeScript.filter((file) => !checked.has(file)),
    []
  );
  for (const area of typeScriptAreas) {
    const config = readConfig(path.join(root, `${area}tsconfig.json`));
    assert.equal(config.options.strict, true, area);
    assert.notEqual(config.options.noImplicitAny, false, area);
    assert.notEqual(config.options.checkJs, true, area);
  }
});

test("every JS file in the repository is type-checked", () => {
  const javaScript = repositoryFiles(at(root)).filter(isJavaScript);
  assert.ok(javaScript.length > 0, "no JS file found");
  assert.deepEqual(ownershipProblems(at(root)), []);
});

ownedTest(
  "a JS file added anywhere in a package or app is type-checked by exactly one config",
  "quick",
  async (owner) => {
    const mirror = await owner.within(
      owner.make("typecheck-js-places-"),
      "SCRIPT_TEST_FOLDER"
    );
    gitRepository(mirror);
    // 검사기(javaScriptConfigs)처럼 아직 커밋하지 않은 설정도 같은 판정(isTypeScriptConfig)으로 옮긴다.
    for (const config of repositoryFiles(at(root)).filter(isTypeScriptConfig)) {
      mkdirSync(path.join(mirror, path.dirname(config)), { recursive: true });
      copyFileSync(path.join(root, config), path.join(mirror, config));
    }
    const workspaces = globSync("{apps,packages}/*/package.json", {
      cwd: root,
    }).map((file) => path.dirname(file).replaceAll("\\", "/"));
    assert.ok(workspaces.length > 0, "no workspace package found");
    const formats = codeFormatNames.filter((format) =>
      isJavaScript(`sample.${format}`)
    );
    assert.ok(formats.length > 0, "no JS format found");
    const samples = workspaces
      .flatMap((folder) =>
        ["", "src/", "new-place/", "test-fixtures/new-place/"].map(
          (place) => `${folder}/${place}sample`
        )
      )
      // TypeScript는 한 폴더에서 확장자만 다른 같은 이름을 하나만 넣으므로 형식마다 이름을 달리한다.
      .flatMap((place) =>
        formats.map((format) => `${place}-${format}.${format}`)
      );
    for (const sample of samples) {
      mkdirSync(path.join(mirror, path.dirname(sample)), { recursive: true });
      writeFileSync(path.join(mirror, sample), "export const a = 1;\n");
    }
    /** @type {Map<string, string[]>} */
    const owners = new Map(samples.map((sample) => [sample, []]));
    for (const { file, parsed } of javaScriptConfigs(at(mirror)))
      for (const name of parsed.fileNames)
        owners
          .get(path.relative(mirror, name).replaceAll("\\", "/"))
          ?.push(file);
    assert.deepEqual(
      [...owners].filter(([, configs]) => configs.length !== 1),
      []
    );
  }
);

ownedTest(
  "the JS check finds JS checking configs, reports the mistakes of their JS files and leaves TypeScript to its own check",
  "quick",
  async (owner) => {
    const folder = await owner.within(
      owner.make("typecheck-js-"),
      "SCRIPT_TEST_FOLDER"
    );
    gitRepository(folder);
    writeFileSync(
      path.join(folder, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          allowJs: true,
          checkJs: true,
          noImplicitAny: false,
          noEmit: true,
          module: "NodeNext",
          allowImportingTsExtensions: true,
          types: [],
        },
        include: ["**/*"],
      })
    );
    writeFileSync(
      path.join(folder, "tsconfig.unchecked.json"),
      JSON.stringify({ compilerOptions: { checkJs: false } })
    );
    // typed.mts의 빈 배열은 암시적 any를 끈 이 설정에서 never[]로 읽혀 오류가 나지만, TypeScript 파일은 엄격 설정의 자기 검사가 맡아 보지 않는다.
    writeFileSync(
      path.join(folder, "typed.mts"),
      "export function pick(value: number, fallback: number, isMissing: (value: number) => boolean) {\n  return isMissing(value) ? fallback : value;\n}\nconst values = [];\nvalues.push(1);\nexport { values };\n"
    );
    writeFileSync(
      path.join(folder, "caller.mjs"),
      'import { pick } from "./typed.mts";\npick(1, 2);\n'
    );
    const results = diagnosticsOf(at(folder));
    assert.deepEqual(
      results.map(({ file }) => file),
      ["tsconfig.json"]
    );
    const [checked] = results;
    assert.ok(checked);
    assert.deepEqual(
      checked.diagnostics.map((diagnostic) => [
        path.basename(diagnostic.file?.fileName ?? ""),
        diagnostic.code,
      ]),
      [["caller.mjs", 2554]]
    );
  }
);

ownedTest(
  "configs share the parsed file only when their options read it alike",
  "quick",
  async (owner) => {
    const folder = await owner.within(
      owner.make("typecheck-js-"),
      "SCRIPT_TEST_FOLDER"
    );
    gitRepository(folder);
    writeFileSync(
      path.join(folder, "both.mjs"),
      "export function pick(value) {\n  return value;\n  value.gone;\n}\n/** @type {number} */\nexport const wrong = 'text';\n"
    );
    for (const [name, options] of Object.entries({
      "tsconfig.a.json": {},
      "tsconfig.b.json": { noImplicitReturns: true },
      "tsconfig.c.json": { allowUnreachableCode: false },
    }))
      writeFileSync(
        path.join(folder, name),
        JSON.stringify({
          compilerOptions: {
            checkJs: true,
            noEmit: true,
            module: "NodeNext",
            types: [],
            noImplicitAny: false,
            ...options,
          },
          files: ["both.mjs"],
        })
      );
    const found = diagnosticsOf(at(folder)).map(({ file, diagnostics }) => ({
      file,
      codes: diagnostics.map(({ code }) => code).sort(),
      source: diagnostics[0]?.file,
    }));
    assert.deepEqual(
      found.map(({ file, codes }) => ({ file, codes })),
      [
        { file: "tsconfig.a.json", codes: [2322] },
        { file: "tsconfig.b.json", codes: [2322] },
        { file: "tsconfig.c.json", codes: [2322, 7027] },
      ]
    );
    const [a, b, c] = found.map(({ source }) => source);
    assert.deepEqual(
      [a, b, c].map((source) => path.basename(source?.fileName ?? "")),
      ["both.mjs", "both.mjs", "both.mjs"]
    );
    assert.equal(a, b);
    assert.notEqual(a, c);
  }
);

ownedTest(
  "a listed JS file that is not there fails with the compiler's own diagnostic",
  "quick",
  async (owner) => {
    const folder = await owner.within(
      owner.make("typecheck-js-"),
      "SCRIPT_TEST_FOLDER"
    );
    const repo = gitRepository(folder);
    writeFileSync(
      path.join(folder, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { checkJs: true, noEmit: true, types: [] },
        files: ["never.mjs", "deleted.mjs", "here.mjs"],
      })
    );
    for (const name of ["deleted.mjs", "here.mjs"])
      writeFileSync(path.join(folder, name), "export const a = 1;\n");
    repo.add();
    rmSync(path.join(folder, "deleted.mjs"));
    assert.deepEqual(
      diagnosticsOf(at(folder)).map(({ file, diagnostics }) => ({
        file,
        // 컴파일러는 없는 파일의 이름을 글에만 적는다.
        missing: diagnostics.map(({ code, messageText }) => ({
          code,
          name: /[\w-]+\.mjs/.exec(
            ts.flattenDiagnosticMessageText(messageText, "\n")
          )?.[0],
        })),
      })),
      [
        {
          file: "tsconfig.json",
          missing: [
            { code: 6053, name: "deleted.mjs" },
            { code: 6053, name: "never.mjs" },
          ],
        },
      ]
    );
  }
);

ownedTest(
  "keeps the diagnostic of a tsconfig it cannot read",
  "quick",
  async (owner) => {
    const folder = await owner.within(
      owner.make("typecheck-js-"),
      "SCRIPT_TEST_FOLDER"
    );
    const file = path.join(folder, "missing/tsconfig.json");
    const diagnostic = ts.readConfigFile(file, ts.sys.readFile).error;
    assert.ok(diagnostic, "TypeScript reported no diagnostic");
    assert.throws(
      () => readConfig(file),
      (error) => {
        assert.ok(error instanceof ConfigUnreadable);
        assert.deepEqual(
          {
            name: error.name,
            code: error.code,
            file: error.file,
            cause: error.cause,
          },
          {
            name: "ConfigUnreadable",
            code: "CONFIG_UNREADABLE",
            file,
            cause: diagnostic,
          }
        );
        return true;
      }
    );
  }
);

/** @param {TieredOwner} owner */
async function sampleRepository(owner, configs, files) {
  const folder = await owner.within(
    owner.make("typecheck-js-owners-"),
    "SCRIPT_TEST_FOLDER"
  );
  gitRepository(folder);
  for (const [config, include] of Object.entries(configs)) {
    mkdirSync(path.join(folder, path.dirname(config)), { recursive: true });
    writeFileSync(
      path.join(folder, config),
      JSON.stringify({
        compilerOptions: { allowJs: true, checkJs: true, noEmit: true },
        include,
      })
    );
  }
  for (const file of files) {
    mkdirSync(path.join(folder, path.dirname(file)), { recursive: true });
    writeFileSync(path.join(folder, file), "export const a = 1;\n");
  }
  return folder;
}

// 두 설정에 든 파일은 같은 오류를 두 번 알리고 두 설정 중 어느 쪽 옵션으로 검사되는지 정해지지 않는다.
ownedTest(
  "reports a JS file that two JS checking configs both include",
  "quick",
  async (owner) => {
    const folder = await sampleRepository(
      owner,
      { "tsconfig.json": ["**/*"], "tools/tsconfig.json": ["**/*"] },
      ["tools/shared.mjs", "alone.mjs"]
    );
    assert.deepEqual(ownershipProblems(at(folder)), [
      {
        code: "MULTIPLE_CONFIGS",
        file: "tools/shared.mjs",
        configs: ["tools/tsconfig.json", "tsconfig.json"],
      },
    ]);
  }
);

ownedTest(
  "reports the JS file TypeScript leaves out beside a same-named JS file of another format",
  "quick",
  async (owner) => {
    const folder = await sampleRepository(
      owner,
      { "tsconfig.json": ["**/*"] },
      ["ui/sample.js", "ui/sample.jsx"]
    );
    const problems = ownershipProblems(at(folder));
    assert.deepEqual(problems, [
      {
        code: "NO_CONFIG",
        file: "ui/sample.jsx",
        namesakes: ["ui/sample.js", "ui/sample.jsx"],
      },
    ]);
    const [problem] = problems;
    assert.ok(problem && "namesakes" in problem, "no NO_CONFIG problem");
    assert.ok(problem.namesakes.includes(problem.file));
  }
);

// verify:changed는 이 목록이 바뀌면 JS 검사를 돌린다.
ownedTest(
  "lists the configs the JS check reads with the files they extend",
  "quick",
  async (owner) => {
    const folder = await sampleRepository(owner, {}, []);
    mkdirSync(path.join(folder, "config"));
    writeFileSync(
      path.join(folder, "config/strict.json"),
      JSON.stringify({ compilerOptions: { strict: true } })
    );
    writeFileSync(
      path.join(folder, "alternate-tsconfig.json"),
      JSON.stringify({ extends: "./config/strict.json", include: [] })
    );
    writeFileSync(path.join(folder, "notes.json"), "{}");
    assert.deepEqual([...configInputs(at(folder))].sort(), [
      "alternate-tsconfig.json",
      "config/strict.json",
    ]);
  }
);

/** @typedef {import("./typecheck-js.mjs").OwnershipProblem} OwnershipProblem */

const sharedFile = "ui/sample.mjs";

/** @type {{ [C in OwnershipProblem["code"]]: { problem: Extract<OwnershipProblem, { code: C }>, text: string } }} */
const ownershipLines = {
  MULTIPLE_CONFIGS: {
    problem: {
      code: "MULTIPLE_CONFIGS",
      file: sharedFile,
      configs: ["tools/tsconfig.json", "tsconfig.json"],
    },
    text: `${sharedFile}: 2 JS checking tsconfigs include it (tools/tsconfig.json, tsconfig.json)`,
  },
  NO_CONFIG: {
    problem: {
      code: "NO_CONFIG",
      file: sharedFile,
      namesakes: ["ui/sample.js", "ui/sample.mjs"],
    },
    text: `${sharedFile}: no JS checking tsconfig includes it (TypeScript keeps one of ui/sample.js, ui/sample.mjs)`,
  },
};

test("renders each ownership problem code as its own stderr line", () => {
  const entries = Object.values(ownershipLines);
  for (const { problem, text } of entries)
    assert.equal(ownershipText(problem), text, problem.code);
  const texts = entries.map(({ text }) => text);
  assert.equal(new Set(texts).size, texts.length);
  assert.equal(
    ownershipText({
      code: "NO_CONFIG",
      file: "alone.mjs",
      namesakes: ["alone.mjs"],
    }),
    "alone.mjs: no JS checking tsconfig includes it"
  );
  assert.equal(
    summaryLine({ errors: 0, misowned: 0 }),
    "JS type check: 0 errors, 0 JS files not in exactly one JS checking tsconfig"
  );
  assert.equal(
    summaryLine({ errors: 3, misowned: 2 }),
    "JS type check: 3 errors, 2 JS files not in exactly one JS checking tsconfig"
  );
});
