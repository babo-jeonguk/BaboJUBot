// 접근 모양 생성기(scripts/lint-access-shapes.mjs)가 만든 모양이 실제로 정식 이름과 같은 값에 닿는지 본다(#266 리뷰 SPEC-10).
// 생성한 사례를 실제 모듈로 평가해(가져오기·require·전역 읽기만, 무거운 실행 없음) 같은 값인지 비교한다. 같은 이름의 지역 값 사례는
// 다른 값이어야 한다. 모듈 형식마다 대표 하나씩: Node 내장, module.exports가 함수인 CJS(cross-spawn), ESM 전용(vitest), CJS와 ESM
// 입구를 함께 둔 패키지(@playwright/test), 저장소 패키지.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { folderMakeMs, withOwner } from "@babojubot/process/test-cleanup";
import { accessShapes, skippedShapes } from "./lint-access-shapes.mjs";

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

test("every access shape the generator makes reaches the same value as the canonical name", () =>
  withOwner(async (owner) => {
    const wrong = [];
    for (const entry of values) {
      const { value, home } = entry;
      // 평가 폴더는 그 패키지의 node_modules 아래에 소유자가 만들고 정리 때 지운다.
      const folder = await owner.within(
        owner.make(
          ".access-shapes-",
          path.join(repository, home, "node_modules")
        ),
        folderMakeMs,
        `the access-shapes folder under ${home} was not made`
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
        // 평가 결과는 값과 오류를 같은 모양의 값으로 남긴다.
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
  }));

test("the generator leaves out shapes a module's format cannot reach, with the reason", () => {
  const reasons = (value) =>
    skippedShapes(value).map(({ shape, reason }) => `${shape}: ${reason}`);
  // vitest의 CJS 입구는 require하면 던진다.
  assert.match(
    reasons({ module: "vitest", path: ["expect"] }).join("\n"),
    /^require: require하면 던진다: Vitest cannot be imported/m
  );
  // CJS와 ESM 입구를 함께 둔 패키지는 require 모양을 만들지 않는다.
  assert.match(
    reasons({ module: "@playwright/test", path: ["test"] }).join("\n"),
    /^require: CJS 입구와 ESM 입구가 따로/m
  );
  // module.exports가 함수인 CJS는 require 결과 자체가 기본 값이고, 빠지는 모양이 없다.
  assert.deepEqual(reasons({ module: "cross-spawn", path: ["default"] }), []);
  assert.ok(
    accessShapes({
      value: { module: "cross-spawn", path: ["default"] },
      use: (ref) => ref,
    }).some(({ code }) =>
      code.includes('const requiredTool = require("cross-spawn")')
    )
  );
  // 전역은 가져오는 모양이 없다.
  const [globalReason] = reasons({ global: "JSON", path: ["parse"] });
  assert.ok(globalReason !== undefined, "no reason for a global");
  assert.match(globalReason, /전역 값은 가져오는 모양이 없다/);
});
