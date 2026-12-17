// 출처로 판정하는 lint 규칙의 시험이 사례 하나를 정식 이름으로 주면, 같은 값에 닿는 다른 접근 모양과 같은 이름의 지역 값 사례를 만든다.
// 규칙마다 접근 모양을 손으로 나열하다 하나를 빠뜨리는 일을 막는다.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import path from "node:path";

const repository = path.resolve(import.meta.dirname, "..");
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
/** 모듈은 그것을 의존성으로 선언한 패키지 자리에서 찾는다. */
const manifests = [
  ".",
  ...["apps", "packages"].flatMap((group) =>
    readdirSync(path.join(repository, group), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${group}/${entry.name}`)
  ),
]
  .filter((dir) => existsSync(path.join(repository, dir, "package.json")))
  .map((dir) => ({
    dir,
    json: readJson(path.join(repository, dir, "package.json")),
  }));

const packageName = (specifier) =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");

const hasImportCondition = (exports) =>
  exports !== null &&
  typeof exports === "object" &&
  Object.entries(exports).some(
    ([key, target]) => key === "import" || hasImportCondition(target)
  );

function installedManifest(load, specifier, name) {
  const workspace = manifests.find(({ json }) => json.name === name);
  if (workspace) return workspace.json;
  for (
    let dir = path.dirname(load.resolve(specifier));
    ;
    dir = path.dirname(dir)
  ) {
    const file = path.join(dir, "package.json");
    if (existsSync(file) && readJson(file).name === name) return readJson(file);
    if (path.dirname(dir) === dir) return {};
  }
}

const facts = new Map();
/** @typedef {{ builtin?: boolean, required?: "namespace" | "value", requireError?: string, requireErrorCode?: string | null, esmEntry?: boolean }} ModuleFacts */
function moduleFacts(specifier) {
  if (facts.has(specifier)) return facts.get(specifier);
  /** @type {ModuleFacts} */
  let found;
  if (isBuiltin(specifier)) found = { builtin: true };
  else {
    const name = packageName(specifier);
    const home =
      manifests.find(({ json }) =>
        [json.name === name, json.dependencies, json.devDependencies].some(
          (each) => each === true || (each && Object.hasOwn(each, name))
        )
      ) ?? manifests[0];
    if (!home) throw new Error("저장소에서 package.json을 찾지 못했다");
    const load = createRequire(path.join(repository, home.dir, "package.json"));
    found = {};
    try {
      found.required =
        Object.prototype.toString.call(load(specifier)) === "[object Module]"
          ? "namespace"
          : "value";
    } catch (error) {
      found.requireError = String(
        error instanceof Error ? error.message : error
      ).split("\n")[0];
      // 패키지가 일부러 막은 require와 풀리지 않은 require(MODULE_NOT_FOUND 등)를 가른다.
      const code =
        error instanceof Error && "code" in error ? error.code : null;
      found.requireErrorCode = typeof code === "string" ? code : null;
    }
    const manifest = installedManifest(load, specifier, name);
    found.esmEntry =
      manifest.type === "module" || hasImportCondition(manifest.exports);
  }
  facts.set(specifier, found);
  return found;
}

/** 시험 사례의 다른 이름과 겹치지 않게 고른다. */
const names = {
  renamed: "renamedTool",
  alias: "aliasTool",
  namespace: "namespaceTool",
  picked: "pickedTool",
  required: "requiredTool",
  module: "moduleTool",
};

const member = (root, path) => [root, ...path].join(".");

/** @typedef {{ code: "GLOBAL_HAS_NO_IMPORT" } | { code: "CJS_NAMED_IMPORT_UNKNOWN" } | { code: "REQUIRE_THROWS", message: string, errorCode: string | null } | { code: "DUAL_ENTRY" }} SkipWhy */

/** @type {readonly SkipWhy["code"][]} */
export const whyCodes = [
  "GLOBAL_HAS_NO_IMPORT",
  "CJS_NAMED_IMPORT_UNKNOWN",
  "REQUIRE_THROWS",
  "DUAL_ENTRY",
];

/** 빼놓은 모양마다 사람이 읽는 까닭. @param {SkipWhy} why @returns {string} */
export function whyText(why) {
  switch (why.code) {
    case "GLOBAL_HAS_NO_IMPORT":
      return "전역 값은 가져오는 모양이 없다";
    case "CJS_NAMED_IMPORT_UNKNOWN":
      return "ESM 입구가 없는 CJS 모듈의 이름 내보내기가 import로 닿는지는 Node의 정적 분석에 달려 있다";
    case "REQUIRE_THROWS":
      return `require하면 던진다: ${why.message}`;
    case "DUAL_ENTRY":
      return "CJS 입구와 ESM 입구가 따로라 같은 값을 준다는 보장이 없다";
    default: {
      /** @type {never} */
      const unknown = why;
      return unknown;
    }
  }
}

function plan(value, local) {
  const { path: valuePath } = value;
  const shapes = [];
  const skipped = [];
  const add = (shape, lines, ref, same = true) =>
    shapes.push({ shape, lines, ref, same });
  /** @type {(shape: string, why: SkipWhy) => void} */
  const skip = (shape, why) => {
    skipped.push({ shape, why });
  };
  if (value.module === undefined) {
    // 전역과 같은 값을 내보내는 모듈(node:process 등)은 그 모듈 값으로 따로 넘긴다.
    const { global } = value;
    add("정식 이름", "", member(global, valuePath));
    add(
      "const 별칭",
      `const ${names.alias} = ${member(global, valuePath)};\n`,
      names.alias
    );
    add(
      "구조 분해",
      valuePath.length === 0
        ? `const { ${global}: ${names.picked} } = globalThis;\n`
        : `const { ${valuePath.at(-1)}: ${names.picked} } = ${member(global, valuePath.slice(0, -1))};\n`,
      names.picked
    );
    add("전역 객체 속성", "", member("globalThis", [global, ...valuePath]));
    skip("가져오기·이름공간·require", { code: "GLOBAL_HAS_NO_IMPORT" });
    if (local)
      add(
        "같은 이름의 지역 값",
        `const ${global} = fakeValue;\n`,
        member(global, valuePath),
        false
      );
    return { shapes, skipped };
  }
  const known = moduleFacts(value.module);
  const [first, ...rest] = valuePath;
  const from = JSON.stringify(value.module);
  const last = valuePath.at(-1);
  const owner = valuePath.slice(0, -1);
  const isDefault = first === "default";
  // ESM 입구가 없는 CJS는 기본 가져오기가 module.exports이고, 이름 내보내기가 import로 닿는지는 Node의 정적 분석(cjs-module-lexer)에 달렸다.
  const importable = known.builtin || known.esmEntry || isDefault;
  if (!importable)
    skip("가져오기·이름공간", { code: "CJS_NAMED_IMPORT_UNKNOWN" });
  else {
    if (isDefault)
      // 기본 내보내기는 가져올 때 언제나 이름을 새로 붙이므로 정식 모양과 이름 바꾼 가져오기가 같다. CJS면 그 값은 module.exports다.
      add(
        "기본 가져오기",
        `import ${names.renamed} from ${from};\n`,
        member(names.renamed, rest)
      );
    else {
      add(
        "정식 이름 가져오기",
        `import { ${first} } from ${from};\n`,
        member(first, rest)
      );
      add(
        "이름 바꾼 가져오기",
        `import { ${first} as ${names.renamed} } from ${from};\n`,
        member(names.renamed, rest)
      );
    }
    const imported = isDefault
      ? `import ${names.renamed} from ${from};\n`
      : `import { ${first} } from ${from};\n`;
    add(
      "const 별칭",
      `${imported}const ${names.alias} = ${member(isDefault ? names.renamed : first, rest)};\n`,
      names.alias
    );
    // 이름공간 객체는 부를 수 없다. CJS 함수 모듈도 `ns.default`로 닿는다(`ns()`는 만들지 않는다).
    add(
      "이름공간 속성",
      `import * as ${names.namespace} from ${from};\n`,
      member(names.namespace, valuePath)
    );
    add(
      "모듈 객체 별칭",
      `import * as ${names.namespace} from ${from};\nconst ${names.module} = ${names.namespace};\n`,
      member(names.module, valuePath)
    );
    add(
      "구조 분해",
      `import * as ${names.namespace} from ${from};\nconst { ${last}: ${names.picked} } = ${member(names.namespace, owner)};\n`,
      names.picked
    );
  }
  // CJS·내장 모듈의 기본 값은 require 결과 자체이고, ESM 모듈을 require한 결과는 이름공간이다.
  if (known.requireError)
    skip("require", {
      code: "REQUIRE_THROWS",
      message: known.requireError,
      errorCode: known.requireErrorCode ?? null,
    });
  else if (known.required === "value" && known.esmEntry)
    skip("require", { code: "DUAL_ENTRY" });
  else if (isDefault && known.required !== "namespace")
    add(
      "require 결과",
      `const ${names.required} = require(${from});\n`,
      member(names.required, rest)
    );
  else
    add(
      "require 구조 분해",
      `const { ${first}: ${names.required} } = require(${from});\n`,
      member(names.required, rest)
    );
  // 기본 내보내기는 정해진 철자가 없어 같은 이름의 지역 값을 만들지 않는다.
  if (local && !isDefault)
    add(
      "같은 이름의 지역 값",
      `const ${first} = fakeValue;\n`,
      member(first, rest),
      false
    );
  return { shapes, skipped };
}

/** @typedef {{ value: { module?: string, global?: string, path: string[] }, use: (ref: string) => string, head?: string, local?: boolean, localSkipped?: string }} AccessShapeOptions */

/**
 * 사례의 `same`이 참이면 정식 사례와 같은 판정, 거짓(같은 이름의 지역 값)이면 반대 판정이어야 한다. `head`는 모든 사례 앞에 둘 코드다.
 * `local: false`면 지역 값 사례를 만들지 않고 그 이유를 `localSkipped`에 적는다.
 * @param {AccessShapeOptions} options
 */
export function accessShapes({
  value,
  use,
  head = "",
  local = true,
  localSkipped,
}) {
  if (local === false && !localSkipped)
    throw new Error("a case that skips the same-named local needs the reason");
  return plan(value, local).shapes.map(({ shape, lines, ref, same }) => ({
    shape,
    code: `${lines}${head}${use(ref)}`,
    same,
  }));
}

export const skippedShapes = (value) => plan(value, false).skipped;
