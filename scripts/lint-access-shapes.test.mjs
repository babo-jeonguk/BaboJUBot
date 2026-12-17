// 표본 값은 모듈 형식마다 대표 하나씩이다: Node 내장, module.exports가 함수인 CJS(cross-spawn), ESM 전용(vitest),
// CJS와 ESM 입구를 함께 둔 패키지(@playwright/test), 저장소 패키지.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { ownedTest } from "@babojubot/process/owned-test";
import {
  accessShapes,
  skippedShapes,
  whyCodes,
  whyText,
} from "./lint-access-shapes.mjs";

const repository = path.resolve(import.meta.dirname, "..");

/**
 * 값마다 그 모듈을 찾을 수 있는 폴더(그 모듈을 의존성으로 선언한 workspace 패키지). 평가 파일은 그 폴더의 node_modules 아래에 두어
 * 맨 이름 가져오기가 그 패키지에 설치된 판으로 풀린다.
 */
const values = [
  { value: { module: "node:timers", path: ["setTimeout"] }, home: "." },
  { value: { module: "node:assert", path: ["strict", "ok"] }, home: "." },
  { value: { module: "node:process", path: ["kill"] }, home: "." },
  {
    value: { module: "cross-spawn", path: ["default"] },
    home: "packages/process",
  },
  { value: { module: "vitest", path: ["expect"] }, home: "apps/server" },
  {
    value: { module: "vitest", path: ["chai", "assert"] },
    home: "apps/server",
  },
  {
    value: { module: "@playwright/test", path: ["test", "afterAll"] },
    home: "apps/web",
  },
  {
    value: { module: "@babojubot/contracts", path: ["orIfUnreadable"] },
    home: ".",
  },
  {
    value: {
      module: "@babojubot/process/test-cleanup",
      path: ["awaitedLater"],
    },
    home: ".",
  },
  { value: { global: "process", path: ["kill"] }, home: "." },
  { value: { global: "JSON", path: ["parse"] }, home: "." },
  { value: { global: "setTimeout", path: [] }, home: "." },
];

// 평가 파일의 앞부분: CJS 파일처럼 `require`를 쓸 수 있게 하고(생성기의 require 모양은 CJS 파일·createRequire 함수에서 쓰는 모양이다),
// 같은 이름의 지역 값이 가리킬 값을 둔다.
const prelude = `import { createRequire as makeRequire } from "node:module";\nconst require = makeRequire(import.meta.url);\nconst fakeValue = Symbol("fake");\n`;

ownedTest(
  "every access shape the generator makes reaches the same value as the canonical name",
  "quick",
  async (owner) => {
    const wrong = [];
    for (const entry of values) {
      const { value, home } = entry;
      const folder = await owner.within(
        owner.make(
          ".access-shapes-",
          path.join(repository, home, "node_modules")
        ),
        "SCRIPT_TEST_FOLDER"
      );
      const cases = accessShapes({
        value,
        use: (ref) => `export const value = ${ref};\n`,
      });
      const evaluated = [];
      for (const [index, { shape, code, same }] of cases.entries()) {
        // 같은 경로를 다시 쓰면 ESM 캐시가 앞 값의 모듈을 돌려주므로 값마다 다른 파일 이름을 쓴다.
        const file = path.join(
          folder,
          `case-${values.indexOf(entry)}-${index}.mjs`
        );
        writeFileSync(file, `${prelude}${code}`);
        evaluated.push({
          shape,
          same,
          ...(await import(pathToFileURL(file).href).then(
            (loaded) => ({ value: loaded.value, error: undefined }),
            (error) => ({
              value: undefined,
              error: String(error).split("\n")[0],
            })
          )),
        });
      }
      const [canonical] = evaluated;
      const name = value.module ?? `global ${value.global}`;
      assert.ok(canonical, `${name}: no case`);
      assert.equal(canonical.error, undefined, `${name}: ${canonical.error}`);
      assert.notEqual(canonical.value, undefined, `${name}: no value`);
      for (const each of evaluated.slice(1))
        if (each.error)
          wrong.push(
            `${name} ${value.path.join(".")} ${each.shape}: ${each.error}`
          );
        else if ((each.value === canonical.value) !== each.same)
          wrong.push(
            `${name} ${value.path.join(".")} ${each.shape}: ${each.same ? "another value" : "the same value"}`
          );
    }
    assert.deepEqual(wrong, []);
  }
);

test("the generator leaves out shapes a module's format cannot reach, with the reason", () => {
  // require가 던지는 글은 Vitest가 만든 것이라 값은 보지 않고 글이 있다는 것만 본다.
  const [vitest, ...vitestRest] = skippedShapes({
    module: "vitest",
    path: ["expect"],
  });
  assert.deepEqual(vitestRest, []);
  const { message, ...requireWhy } = vitest?.why ?? {};
  assert.deepEqual(
    { shape: vitest?.shape, why: requireWhy },
    // Vitest가 일부러 막은 require라 Node의 오류 code가 없다(풀리지 않았다면 MODULE_NOT_FOUND).
    { shape: "require", why: { code: "REQUIRE_THROWS", errorCode: null } }
  );
  assert.equal(typeof message, "string");
  assert.notEqual(message, "");
  assert.deepEqual(
    skippedShapes({ module: "@playwright/test", path: ["test"] }),
    [{ shape: "require", why: { code: "DUAL_ENTRY" } }]
  );
  assert.deepEqual(skippedShapes({ module: "cross-spawn", path: ["sync"] }), [
    { shape: "가져오기·이름공간", why: { code: "CJS_NAMED_IMPORT_UNKNOWN" } },
  ]);
  // module.exports가 함수인 CJS는 require 결과 자체가 `default` 값이다.
  assert.deepEqual(
    skippedShapes({ module: "cross-spawn", path: ["default"] }),
    []
  );
  assert.ok(
    accessShapes({
      value: { module: "cross-spawn", path: ["default"] },
      use: (ref) => ref,
    }).some(({ code }) =>
      code.includes('const requiredTool = require("cross-spawn")')
    )
  );
  assert.deepEqual(skippedShapes({ global: "JSON", path: ["parse"] }), [
    {
      shape: "가져오기·이름공간·require",
      why: { code: "GLOBAL_HAS_NO_IMPORT" },
    },
  ]);
});

/** @type {{ [C in import("./lint-access-shapes.mjs").SkipWhy["code"]]: { why: Extract<import("./lint-access-shapes.mjs").SkipWhy, { code: C }>, text: string } }} */
const whyLines = {
  GLOBAL_HAS_NO_IMPORT: {
    why: { code: "GLOBAL_HAS_NO_IMPORT" },
    text: "전역 값은 가져오는 모양이 없다",
  },
  CJS_NAMED_IMPORT_UNKNOWN: {
    why: { code: "CJS_NAMED_IMPORT_UNKNOWN" },
    text: "ESM 입구가 없는 CJS 모듈의 이름 내보내기가 import로 닿는지는 Node의 정적 분석에 달려 있다",
  },
  REQUIRE_THROWS: {
    why: { code: "REQUIRE_THROWS", message: "no require", errorCode: null },
    text: "require하면 던진다: no require",
  },
  DUAL_ENTRY: {
    why: { code: "DUAL_ENTRY" },
    text: "CJS 입구와 ESM 입구가 따로라 같은 값을 준다는 보장이 없다",
  },
};

test("renders each reason a shape is left out", () => {
  assert.deepEqual(Object.keys(whyLines).sort(), [...whyCodes].sort());
  for (const { why, text } of Object.values(whyLines))
    assert.equal(whyText(why), text, why.code);
  const texts = Object.values(whyLines).map(({ text }) => text);
  assert.equal(new Set(texts).size, texts.length);
});
