// 파일이 다른 모듈을 가져오는 자리를 한곳에서 판정한다(#266 리뷰 SPEC-1). 가져오기 경로나 가져온 이름을 보는 저장소 lint 규칙은
// 모두 이 판정을 쓴다. 규칙마다 "무엇을 가져오기로 볼지"를 따로 짜면 한 규칙은 require를 보고 다른 규칙은 못 보는 식으로 범위가 어긋난다.
//
// 본보기는 eslint-plugin-import(import-x)의 module visitor다. 그 플러그인의 가져오기 규칙은 모두 visitor 하나를 함께 쓰고, visitor는
// `import`·`export … from`·문자열 `import()`·TS `import x = require()`·`require("…")`(옵션)를 같은 콜백으로 넘긴다
// (https://github.com/un-ts/eslint-plugin-import-x/blob/master/src/utils/module-visitor.ts). 여기서는 같은 자리에 더해
// 이 저장소가 쓰는 길을 본다: `createRequire(…)`·`module.createRequire(…)`가 만든 함수(어떤 이름에 담아도), `.resolve("…")`,
// `process.getBuiltinModule("…")`. 그리고 규칙들이 가져온 이름(그룹 끄기 함수, 실행 함수, 시험의 출처)을 봐야 해서 이름도 함께 넘긴다.
// AMD(`define`)는 이 저장소에 없어 보지 않는다. 계산한 경로는 무엇을 가져오는지 알 수 없어 보지 않는다.
//
// 불러오는 함수(`require`·`createRequire`가 만든 함수·`getBuiltinModule`)는 글자 이름이 아니라 출처로 알아본다(#266 리뷰 SPEC-2).
// 본보기는 @eslint-community/eslint-utils의 ReferenceTracker다(https://github.com/eslint-community/eslint-utils/blob/main/src/reference-tracker.mjs):
// 가려지지 않은 전역에서 시작하고, 가져온 이름은 원래 이름으로 보고, 변수 별칭·구조 분해·속성 사슬을 따라간다. 그 도구는
// createRequire가 만든 함수와 dynamic import를 따라가지 않아(eslint-plugin-n도 getBuiltinModule을 따로 본다) 같은 설계를 여기 둔다.
// 가져오는 경로는 대상(패키지·exports 입구·파일)으로 풀어 판정할 수 있게 `targetOf`를 둔다(#266 리뷰 SPEC-3). 본보기는 import-x
// no-restricted-paths가 경로 철자가 아니라 풀린 대상 파일로 판정하는 방식이다.
import { builtinModules } from "node:module";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  exportKeys,
  repositoryRelative,
  resolvePackageEntries,
} from "./package-exports.ts";
import { codeFormatPattern } from "./test-files.mjs";

/**
 * 가져오는 자리 하나.
 * - `kind`: `import`(정적 가져오기), `export`(다시 내보내기), `dynamic`(문자열 `import()`), `require`(`require`·createRequire가 만든
 *   함수·`getBuiltinModule`·TS `import x = require()`로 불러오기), `resolve`(`.resolve("…")`로 경로만 찾기).
 * - `names`: 가져오거나 다시 내보낸 이름. `imported`는 원래 이름이고 기본 가져오기는 `default`, 모듈 객체를 통째로 받으면 `*`다.
 *   `local`은 이 파일에서 그 값을 담은 이름(없으면 비움), `typeOnly`는 그 이름만 타입으로 가져왔는지다. `resolve`는 이름이 없다.
 * - `loader`: 메시지에 쓰는 가져오는 방법(`import`, `require`, `createRequire(…)`, 담은 이름, `getBuiltinModule`, `import =`).
 * @typedef {{ node: object, source: string, sourceNode: object, kind: string, loader: string, typeOnly: boolean,
 *   names: Array<{ imported: string, local?: string, node: object, typeOnly?: boolean }> }} ImportSite
 */

/** 문자열 그대로 적은 경로인가. */
const literalPath = (node) =>
  node?.type === "Literal" && typeof node.value === "string";

/** 글자 그대로 적은 이름(`"todo"`, 값을 끼우지 않은 `` `todo` ``)이면 그 값. */
const staticText = (node) =>
  node.type === "Literal"
    ? String(node.value)
    : node.type === "TemplateLiteral" && node.expressions.length === 0
      ? node.quasis[0].value.cooked
      : undefined;

/** 속성 이름. 계산한 이름이면 `undefined`, 글자 그대로면(`["todo"]`·`` [`todo`] ``) 그 값. */
export function propertyName(member) {
  if (!member.computed) return member.property.name;
  return staticText(member.property);
}

/** 객체·구조 분해 속성의 정적 이름(`todo`·`"todo"`·`["todo"]`·`` [`todo`] ``). 계산한 이름이면 undefined. */
export const keyName = (property) =>
  !property.computed && property.key.type === "Identifier"
    ? property.key.name
    : staticText(property.key);

/**
 * Vitest 설정의 구문 트리(`program`)에서 `setupFiles` 속성이 가리키는 경로들. 속성은 정적 이름(`keyName`)으로 찾고, 값은 글자 그대로
 * 적은 경로의 배열만 읽는다. 그 밖의 값(줄여 쓴 속성·변수·계산한 경로·한 경로)과 속성 접근으로 넣는 setupFiles(대입)는 읽을 수 없어
 * 설정 파일(`config`)을 밝혀 던진다.
 * 설정을 실행하지 않으므로 펼친 값(`...suiteTest(…)`)이 넣는 setupFiles는 따라가지 않는다.
 */
export function setupFilesIn(program, config) {
  const values = [];
  const unreadable = () =>
    new Error(
      `${config}: setupFiles must be a list of literal paths for the setup-file lint (tests/no-static-import-in-setup)`
    );
  const visit = (node) => {
    if (!node || typeof node.type !== "string") return;
    // 속성으로 적지 않은 setupFiles(`config.test.setupFiles = […]`)는 읽을 수 없다.
    if (node.type === "MemberExpression" && propertyName(node) === "setupFiles")
      throw unreadable();
    if (node.type === "Property" && keyName(node) === "setupFiles") {
      const { value } = node;
      if (
        node.kind !== "init" ||
        node.method ||
        node.shorthand ||
        value.type !== "ArrayExpression" ||
        !value.elements.every(
          (each) => each?.type === "Literal" && typeof each.value === "string"
        )
      )
        throw unreadable();
      values.push(...value.elements.map((each) => each.value));
    }
    for (const [key, child] of Object.entries(node))
      if (key !== "parent") [child].flat().forEach(visit);
  };
  visit(program);
  return values;
}

const builtins = new Set(builtinModules);
/** Node 기본 모듈 이름은 `node:`를 떼어 한 철자로 본다. `node:test`처럼 접두사로만 있는 모듈은 그대로 둔다. */
const moduleName = (source) =>
  source.startsWith("node:") && builtins.has(source.slice(5))
    ? source.slice(5)
    : source;
/** 전역 객체(`globalThis`·`global`)를 거쳐 읽은 전역은 그 전역 자체로 본다. */
const globalObjects = new Set(["globalThis", "global"]);

/** 이 scope에서 위로 올라가며 이름이 가리키는 변수. */
export function variableIn(scope, name) {
  for (let at = scope; at; at = at.upper) {
    const variable = at.set.get(name);
    if (variable) return variable;
  }
  return undefined;
}

/** 구조 분해 `pattern`에서 `target` 이름 노드에 이르는 속성 이름들. 찾지 못하면 `undefined`. */
function patternPath(pattern, target) {
  if (pattern === target) return [];
  if (pattern?.type === "AssignmentPattern")
    return patternPath(pattern.left, target);
  if (pattern?.type !== "ObjectPattern") return undefined;
  for (const property of pattern.properties) {
    if (property.type !== "Property") continue;
    const key = propertyName({
      computed: property.computed,
      property: property.key,
    });
    const rest = patternPath(property.value, target);
    if (rest !== undefined && key !== undefined) return [key, ...rest];
  }
  return undefined;
}

/**
 * 같은 값을 다른 이름으로도 내놓는 곳: 왼쪽 출처는 오른쪽 출처와 같은 값이다(#266 리뷰 SPEC-5). 출처를 이 표로 한 이름에 맞춰,
 * 규칙이 같은 값의 철자를 따로 적지 않게 한다. 근거는 각 모듈의 공식 문서와 이 저장소에 설치된 판의 실행·배포 파일 확인이다.
 * - Node: `node:process`·`node:console`은 전역 `process`·`console` 그 자체, node:timers의 타이머 함수와 node:perf_hooks의
 *   `performance`는 전역과 같은 함수·객체, node:timers의 `promises`는 `timers/promises`, node:fs의 `promises`는 `fs/promises`, `assert.strict`는 `assert/strict`,
 *   node:module의 `Module`은 모듈 자신, node:test는 모듈 자체가 `test`이고 `test`·`it`은 그 별칭이다.
 * - vitest: `it`은 `test`, `assert`·`expect.assert`는 `chai.assert`.
 * - Playwright(@playwright/test): 기본 내보내기는 `test`, `test.expect`는 `expect`, `expect.extend(…)`·`expect.configure(…)`가
 *   돌려준 값도 `expect`.
 * @typedef {{ module?: string, global?: string, path: string[] }} Origin
 */
/** @type {Array<[Origin, Origin]>} */
const sameValues = [
  [
    { module: "process", path: [] },
    { global: "process", path: [] },
  ],
  [
    { module: "console", path: [] },
    { global: "console", path: [] },
  ],
  ...[
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "setImmediate",
    "clearImmediate",
  ].map(
    /** @returns {[Origin, Origin]} */ (name) => [
      { module: "timers", path: [name] },
      { global: name, path: [] },
    ]
  ),
  [
    { module: "perf_hooks", path: ["performance"] },
    { global: "performance", path: [] },
  ],
  [
    { module: "timers", path: ["promises"] },
    { module: "timers/promises", path: [] },
  ],
  [
    { module: "fs", path: ["promises"] },
    { module: "fs/promises", path: [] },
  ],
  [
    { module: "assert", path: ["strict"] },
    { module: "assert/strict", path: [] },
  ],
  [
    { module: "assert/strict", path: ["strict"] },
    { module: "assert/strict", path: [] },
  ],
  [
    { module: "module", path: ["Module"] },
    { module: "module", path: [] },
  ],
  [
    { module: "node:test", path: ["test"] },
    { module: "node:test", path: [] },
  ],
  [
    { module: "node:test", path: ["it"] },
    { module: "node:test", path: [] },
  ],
  [
    { module: "vitest", path: ["it"] },
    { module: "vitest", path: ["test"] },
  ],
  [
    { module: "vitest", path: ["chai", "assert"] },
    { module: "vitest", path: ["assert"] },
  ],
  [
    { module: "vitest", path: ["expect", "assert"] },
    { module: "vitest", path: ["assert"] },
  ],
  [
    { module: "@playwright/test", path: ["default"] },
    { module: "@playwright/test", path: ["test"] },
  ],
  [
    { module: "@playwright/test", path: ["test", "expect"] },
    { module: "@playwright/test", path: ["expect"] },
  ],
  // Playwright: `expect.extend(…)`·`expect.configure(…)`는 새 expect를 돌려준다.
  [
    { module: "@playwright/test", path: ["expect", "extend()"] },
    { module: "@playwright/test", path: ["expect"] },
  ],
  [
    { module: "@playwright/test", path: ["expect", "configure()"] },
    { module: "@playwright/test", path: ["expect"] },
  ],
];

/** 출처를 같은 값의 한 이름으로 맞춘다(`sameValues`). 앞부분이 표의 왼쪽과 같으면 오른쪽으로 바꾸고 나머지 속성을 잇는다. */
function canonical(origin) {
  for (const [from, to] of sameValues)
    if (
      origin.global === from.global &&
      origin.module === from.module &&
      from.path.length <= origin.path.length &&
      from.path.every((name, i) => name === origin.path[i])
    )
      return canonical({
        ...to,
        path: [...to.path, ...origin.path.slice(from.path.length)],
      });
  return origin;
}

/** 가져온 모듈 값의 출처(모듈 객체 자체). */
const moduleOrigin = (source) =>
  canonical({ module: moduleName(source), path: [] });

/** 기본 모듈 자체가 전역 값인 것(`node:process` → `process`): 그 모듈의 기본 가져오기도 그 전역이다. */
const builtinGlobals = new Set(
  sameValues
    .filter(([from, to]) => from.path.length === 0 && to.global)
    .map(([, to]) => to.global)
);

/** 출처에 속성 하나를 더한다. 기본 모듈의 기본 가져오기(`default`)는 모듈 객체 자체이고, 전역 객체를 거친 전역은 그 전역이다. */
function extend(origin, name) {
  if (
    origin.global &&
    origin.path.length === 0 &&
    globalObjects.has(origin.global)
  )
    return { global: name, path: [] };
  if (
    origin.path.length === 0 &&
    name === "default" &&
    (builtins.has(origin.module) || builtinGlobals.has(origin.global))
  )
    return origin;
  return canonical({ ...origin, path: [...origin.path, name] });
}

const same = (origin, expected) =>
  origin !== undefined &&
  origin.global === expected.global &&
  origin.module === expected.module &&
  origin.path.length === expected.path.length &&
  origin.path.every((name, i) => name === expected.path[i]);

/** createRequire가 만든 불러오는 함수의 출처(호출 결과는 끝에 `()`를 붙여 적는다). */
const madeRequire = { module: "module", path: ["createRequire()"] };

/**
 * 식이 어디서 왔는가. 가져온 모듈에서 왔으면 `{ module, path }`(모듈 이름은 `node:`를 뗌), 가려지지 않은 전역에서 왔으면
 * `{ global, path }`, 알 수 없으면(지역 값, 매개변수, 계산한 이름) `undefined`. `scope`는 `node`가 있는 자리의 scope다.
 */
export function originOf(scope, node, depth = 0) {
  if (!node || depth > 30) return undefined;
  switch (node.type) {
    case "ChainExpression":
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
      return originOf(scope, node.expression, depth + 1);
    case "AwaitExpression":
      return originOf(scope, node.argument, depth + 1);
    case "ImportExpression":
      return literalPath(node.source)
        ? moduleOrigin(node.source.value)
        : undefined;
    case "MemberExpression": {
      const name = propertyName(node);
      const base = originOf(scope, node.object, depth + 1);
      return name === undefined || !base ? undefined : extend(base, name);
    }
    case "CallExpression": {
      const loaded = loadOf(scope, node, depth + 1);
      if (loaded) return moduleOrigin(loaded.source);
      // 호출 결과는 부른 함수의 출처 끝에 `()`를 붙여 적는다: createRequire(…)가 만든 불러오는 함수는 `createRequire()`,
      // `test.extend(…)`가 만든 시험 함수는 `test.extend()`(#266 리뷰 SPEC-7). 별칭·구조 분해로 받은 결과도 같은 출처다.
      const callee = originOf(scope, node.callee, depth + 1);
      return callee && callee.path.length > 0
        ? canonical({
            ...callee,
            path: [...callee.path.slice(0, -1), `${callee.path.at(-1)}()`],
          })
        : undefined;
    }
    case "Identifier": {
      const variable = variableIn(scope, node.name);
      if (!variable) {
        // 선언 없는 전역. 어디서든 대입했으면 무엇을 담는지 따라가지 않는다.
        let global = scope;
        while (global.upper) global = global.upper;
        const written = global.through.some(
          (ref) => ref.identifier.name === node.name && ref.isWrite()
        );
        return written ? undefined : { global: node.name, path: [] };
      }
      return originOfVariable(variable, node.name, depth + 1);
    }
    default:
      return undefined;
  }
}

/**
 * 자리 `node`의 식이 어디서 왔는지를 한 줄로: 전역이면 `global:이름.속성`, 모듈이면 `module:모듈:속성.속성`(모듈 객체 자체는
 * `module:모듈:`), 모르면 `undefined`. 규칙은 이 이름을 출처 목록과 견준다(가져온 지역 이름을 모아 글자로 견주지 않는다).
 */
export function originName(sourceCode, node) {
  const origin = originOf(sourceCode.getScope(node), node);
  if (!origin) return undefined;
  return origin.global !== undefined
    ? `global:${[origin.global, ...origin.path].join(".")}`
    : `module:${origin.module}:${origin.path.join(".")}`;
}

/** 변수가 어디서 왔는가(`originOf`와 같은 판정). 정의가 없는 전역 이름이면 전역, 다시 대입한 변수는 알 수 없다. */
function originOfVariable(variable, name, depth = 0) {
  if (
    !variable ||
    (variable.scope.type === "global" && variable.defs.length === 0)
  ) {
    const written = variable?.references.some((ref) => ref.isWrite());
    return written ? undefined : { global: name, path: [] };
  }
  const def = variable.defs[0];
  if (def.type === "ImportBinding") {
    const specifier = def.node;
    if (specifier.type === "TSImportEqualsDeclaration") {
      const reference = specifier.moduleReference;
      return reference.type === "TSExternalModuleReference" &&
        literalPath(reference.expression)
        ? moduleOrigin(reference.expression.value)
        : undefined;
    }
    const module = moduleOrigin(def.parent.source.value);
    if (specifier.type === "ImportNamespaceSpecifier") return module;
    return extend(
      module,
      specifier.type === "ImportDefaultSpecifier"
        ? "default"
        : (specifier.imported.name ?? specifier.imported.value)
    );
  }
  if (def.type !== "Variable" || !def.node.init) return undefined;
  // 처음 값 말고 다시 대입하면 무엇을 담는지 따라가지 않는다.
  if (variable.references.filter((ref) => ref.isWrite()).length > 1)
    return undefined;
  const keys = patternPath(def.node.id, def.name);
  if (keys === undefined) return undefined;
  let origin = originOf(variable.scope, def.node.init, depth + 1);
  for (const key of keys) origin = origin && extend(origin, key);
  return origin;
}

/**
 * vitest의 함수 이름(`vi.<이름>`)이면 그 이름. `vi`는 vitest에서 가져왔거나 가려지지 않은 전역(globals 설정)이다. 아니면 undefined.
 */
function vitestFunction(origin) {
  if (origin?.module === "vitest" && origin.path.length === 2)
    return origin.path[0] === "vi" ? origin.path[1] : undefined;
  if (origin?.global === "vi" && origin.path.length === 1)
    return origin.path[0];
  return undefined;
}
/** 모듈 값을 돌려주는 vitest 함수. */
const vitestLoaders = new Set(["importActual", "importMock"]);
/** 대역을 거는 vitest 함수. factory가 받는 `importOriginal`(factory가 없으면 자동 대역)이 원래 모듈을 불러온다. */
const vitestMocks = new Set(["mock", "doMock"]);

/**
 * 부른 함수가 불러오는 함수면 그 이름(메시지용): `require`, createRequire가 만든 함수를 담은 이름·`createRequire(…)`, `getBuiltinModule`,
 * `vi.importActual`·`vi.importMock`.
 */
export function loaderOf(scope, callee, depth = 0) {
  const origin = originOf(scope, callee, depth);
  const vitest = vitestFunction(origin);
  if (vitestLoaders.has(vitest)) return `vi.${vitest}`;
  if (same(origin, { global: "require", path: [] })) return "require";
  if (same(origin, madeRequire))
    return callee.type === "Identifier" ? callee.name : "createRequire(…)";
  // node:process에서 가져온 것도 전역 process로 맞춰진다(sameValues).
  if (same(origin, { global: "process", path: ["getBuiltinModule"] }))
    return "getBuiltinModule";
  return undefined;
}

/** 호출이 모듈을 불러오면 그 경로와 방법, 아니면 `undefined`. */
function loadOf(scope, call, depth = 0) {
  const [first] = call.arguments;
  if (!literalPath(first)) return undefined;
  const loader = loaderOf(scope, call.callee, depth);
  return loader === undefined ? undefined : { source: first.value, loader };
}

/**
 * 모듈 값을 만드는 식(`require(…)`·`await import(…)` 등)에서 꺼낸 이름. 구조 분해면 그 이름들, 이름 하나에 담으면 `*`,
 * 속성을 바로 읽으면 그 속성, 그 밖에는 통째로 쓴 것으로 `*`(담은 이름 없음)다.
 */
function namesOfValue(value) {
  let at = value;
  if (at.parent?.type === "AwaitExpression") at = at.parent;
  const parent = at.parent;
  if (parent?.type === "VariableDeclarator" && parent.init === at) {
    if (parent.id.type === "Identifier")
      return [{ imported: "*", local: parent.id.name, node: parent.id }];
    if (parent.id.type === "ObjectPattern")
      return parent.id.properties.flatMap((property) => {
        if (property.type !== "Property") return [];
        const imported = propertyName({
          computed: property.computed,
          property: property.key,
        });
        if (imported === undefined) return [];
        const target =
          property.value.type === "AssignmentPattern"
            ? property.value.left
            : property.value;
        return [
          {
            imported,
            local: target.type === "Identifier" ? target.name : undefined,
            node: property,
          },
        ];
      });
    return [];
  }
  if (parent?.type === "MemberExpression" && parent.object === at) {
    const imported = propertyName(parent);
    return [{ imported: imported ?? "*", node: parent }];
  }
  return [{ imported: "*", node: at }];
}

/** import·export 선언의 지정자에서 꺼낸 이름. */
function specifierNames(node) {
  return node.specifiers.map((specifier) => {
    const typeOnly =
      specifier.importKind === "type" || specifier.exportKind === "type";
    if (specifier.type === "ImportDefaultSpecifier")
      return {
        imported: "default",
        local: specifier.local.name,
        node: specifier,
        typeOnly,
      };
    if (specifier.type === "ImportNamespaceSpecifier")
      return {
        imported: "*",
        local: specifier.local.name,
        node: specifier,
        typeOnly,
      };
    if (specifier.type === "ImportSpecifier")
      return {
        imported: specifier.imported.name ?? specifier.imported.value,
        local: specifier.local.name,
        node: specifier,
        typeOnly,
      };
    // ExportSpecifier: local은 가져오는 모듈 안의 이름, exported는 이 파일이 내보내는 이름이다.
    return {
      imported: specifier.local.name ?? specifier.local.value,
      local: specifier.exported.name ?? specifier.exported.value,
      node: specifier,
      typeOnly,
    };
  });
}

/**
 * 가져오는 자리마다 `onSite(site)`를 부르는 visitor. 규칙은 자기 visitor와 `combineVisitors`로 합친다. `context`는 규칙의 문맥이다
 * (불러오는 함수의 출처를 그 자리의 scope에서 찾는다).
 * @param {(site: ImportSite) => void} onSite
 */
export function importSites(context, onSite) {
  const scopeOf = (node) => context.sourceCode.getScope(node);
  return {
    ImportDeclaration(node) {
      const names = specifierNames(node);
      onSite({
        node,
        source: node.source.value,
        sourceNode: node.source,
        kind: "import",
        loader: "import",
        typeOnly:
          node.importKind === "type" ||
          (names.length > 0 &&
            node.specifiers.every((each) => each.importKind === "type")),
        names,
      });
    },
    ExportNamedDeclaration(node) {
      if (!node.source) return;
      const names = specifierNames(node);
      onSite({
        node,
        source: node.source.value,
        sourceNode: node.source,
        kind: "export",
        loader: "export",
        typeOnly:
          node.exportKind === "type" ||
          (names.length > 0 &&
            node.specifiers.every((each) => each.exportKind === "type")),
        names,
      });
    },
    ExportAllDeclaration(node) {
      onSite({
        node,
        source: node.source.value,
        sourceNode: node.source,
        kind: "export",
        loader: "export",
        typeOnly: node.exportKind === "type",
        names: [
          {
            imported: "*",
            local: node.exported
              ? (node.exported.name ?? node.exported.value)
              : undefined,
            node,
          },
        ],
      });
    },
    ImportExpression(node) {
      if (!literalPath(node.source)) return;
      onSite({
        node,
        source: node.source.value,
        sourceNode: node.source,
        kind: "dynamic",
        loader: "import()",
        typeOnly: false,
        names: namesOfValue(node),
      });
    },
    TSImportEqualsDeclaration(node) {
      const reference = node.moduleReference;
      if (
        reference.type !== "TSExternalModuleReference" ||
        !literalPath(reference.expression)
      )
        return;
      onSite({
        node,
        source: reference.expression.value,
        sourceNode: reference.expression,
        kind: "require",
        loader: "import =",
        typeOnly: node.importKind === "type",
        names: [{ imported: "*", local: node.id.name, node: node.id }],
      });
    },
    CallExpression(node) {
      const [first] = node.arguments;
      if (!literalPath(first)) return;
      const { callee } = node;
      const scope = scopeOf(node);
      const loaded = loadOf(scope, node);
      if (loaded)
        return onSite({
          node,
          source: first.value,
          sourceNode: first,
          kind: "require",
          loader: loaded.loader,
          typeOnly: false,
          names: namesOfValue(node),
        });
      const mock = vitestFunction(originOf(scope, callee));
      if (vitestMocks.has(mock))
        return onSite({
          node,
          source: first.value,
          sourceNode: first,
          kind: "require",
          loader: `vi.${mock}`,
          typeOnly: false,
          names: [{ imported: "*", node }],
        });
      if (
        callee.type === "MemberExpression" &&
        propertyName(callee) === "resolve"
      ) {
        const base = loaderOf(scope, callee.object);
        if (
          base !== undefined &&
          base !== "getBuiltinModule" &&
          !base.startsWith("vi.")
        )
          onSite({
            node,
            source: first.value,
            sourceNode: first,
            kind: "resolve",
            loader: `${base}.resolve`,
            typeOnly: false,
            names: [],
          });
      }
    },
  };
}

/**
 * visitor 여럿을 하나로 합친다. 같은 노드 종류는 차례로 모두 부른다. 처리기 꼴은 ESLint의 visitor(`RuleVisitor`)와 같다.
 * @typedef {(...args: any[]) => void} VisitorHandler
 * @returns {Record<string, VisitorHandler>}
 */
export function combineVisitors(...visitors) {
  /** @type {Map<string, VisitorHandler>} 노드 종류 → 합친 처리기 */
  const combined = new Map();
  for (const visitor of visitors)
    for (const [key, handler] of Object.entries(visitor)) {
      const before = combined.get(key);
      combined.set(
        key,
        before
          ? (node) => {
              before(node);
              handler(node);
            }
          : handler
      );
    }
  return Object.fromEntries(combined);
}

/** 저장소 뿌리. */
const repositoryRoot = path.resolve(import.meta.dirname, "..");
const codeExtension = new RegExp(`\\.${codeFormatPattern}$`);
const withoutExtension = (file) => file.replace(codeExtension, "");

/**
 * workspace 패키지 하나: 폴더, 이름, 입구 이름(`exports`의 키, 메시지용)과 무늬 없는 입구가 Node 자신의 해석기
 * (scripts/package-exports.ts)로 가리키는 파일(확장자를 뗀 저장소 기준 경로, 상대 경로 가져오기의 입구 찾기용).
 * @param {string} folder 저장소 기준 패키지 폴더
 * @param {{ name: string, exports?: unknown }} manifest 그 package.json
 * @param {string} [root] 패키지 폴더가 있는 저장소 뿌리
 */
export function workspacePackage(
  folder,
  { name, exports = {} },
  root = repositoryRoot
) {
  const entries = exportKeys(exports);
  const pkg = { folder, name, root, entries, files: {} };
  pkg.files = Object.fromEntries(
    plainEntries(entries).flatMap((entry) => {
      const file = packageEntry(pkg, entry).file;
      return file === undefined ? [] : [[entry, file]];
    })
  );
  return pkg;
}

/**
 * 패키지 이름으로 적은 입구(`.`·`./recovery`)를 Node 자신의 해석기로 푼다. exported: 그 입구로 가져올 수 있는가(Node가 거부하면 아님),
 * file: 대상 파일(확장자를 뗀 저장소 기준 경로, 가져올 수 없으면 undefined).
 * @param {{ folder: string, name: string, root: string }} pkg
 * @param {string} entry
 * @returns {{ exported: boolean, file: string | undefined }}
 */
export function packageEntry(pkg, entry) {
  const resolved = resolvePackageEntries(
    path.join(pkg.root, pkg.folder),
    pkg.name,
    [entry]
  ).get(entry);
  if (!resolved || "refused" in resolved)
    return { exported: false, file: undefined };
  return {
    exported: true,
    file: withoutExtension(repositoryRelative(pkg.root, resolved.file)),
  };
}

/**
 * 무늬(`*`) 없는 입구. 패키지를 읽을 때 이 입구마다 대상 파일을 Node로 하나씩 푼다(`packageEntry`).
 * @param {string[]} entries
 */
const plainEntries = (entries) =>
  entries.filter((entry) => !entry.includes("*"));

/** 저장소의 workspace 패키지(apps·packages 아래 package.json). */
export const workspacePackages = ["apps", "packages"].flatMap((group) =>
  readdirSync(path.join(repositoryRoot, group), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const folder = `${group}/${entry.name}`;
      const manifest = path.join(repositoryRoot, folder, "package.json");
      if (!existsSync(manifest)) return [];
      return [
        workspacePackage(folder, JSON.parse(readFileSync(manifest, "utf8"))),
      ];
    })
);

/**
 * 이 모듈을 불러올 때 입구를 푸는 Node 실행 수(무늬 없는 입구마다 하나, `entryResolveMs`씩). 이 모듈을 불러오는 도구를 띄우는 시험과
 * CI 시한은 이 수로 불러올 때의 몫을 센다.
 */
export const workspaceEntryResolutions = workspacePackages.reduce(
  (sum, pkg) => sum + plainEntries(pkg.entries).length,
  0
);

/** 저장소 기준 경로(`/` 구분). */
export const repositoryPath = (filename) =>
  path.relative(repositoryRoot, filename).replaceAll("\\", "/");

/**
 * 가져오는 경로가 가리키는 대상(#266 리뷰 SPEC-3). 같은 대상을 상대 경로·자기 패키지 이름·확장자 없는 철자로 적어도 같은 답이다.
 * - `package`: 대상이 든 workspace 패키지(없으면 저장소 밖).
 * - `entry`: 패키지 이름으로 적었으면 그 하위 경로(`.`·`./recovery`), 상대 경로면 그 파일을 내보내는 입구(없으면 `undefined`).
 * - `exported`: 패키지 이름으로 적은 하위 경로가 exports에 있는가.
 * - `file`: 대상 파일(확장자를 뗀 저장소 기준 경로). 패키지 이름으로 적었는데 exports에 없으면 `undefined`.
 * - `relative`: 상대 경로로 적었는가.
 * workspace 패키지가 아닌 이름(저장소 밖 라이브러리, Node 기본 모듈)은 `undefined`다.
 */
export function targetOf(filename, source) {
  if (typeof source !== "string") return undefined;
  if (source.startsWith(".")) {
    const file = withoutExtension(
      path.posix.normalize(
        path.posix.join(path.posix.dirname(repositoryPath(filename)), source)
      )
    );
    const pkg = workspacePackages.find((each) =>
      file.startsWith(`${each.folder}/`)
    );
    const entry = pkg
      ? Object.keys(pkg.files).find((key) => pkg.files[key] === file)
      : undefined;
    return {
      package: pkg,
      entry,
      exported: entry !== undefined,
      file,
      relative: true,
    };
  }
  const pkg = workspacePackages.find(
    (each) => source === each.name || source.startsWith(`${each.name}/`)
  );
  if (!pkg) return undefined;
  const entry = source === pkg.name ? "." : `.${source.slice(pkg.name.length)}`;
  return { package: pkg, entry, ...packageEntry(pkg, entry), relative: false };
}
