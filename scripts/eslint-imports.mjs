// 가져오기 경로나 가져온 이름을 보는 lint 규칙은 모두 이 판정을 쓴다. 규칙마다 가져오기 범위를 따로 짜면 한 규칙만 require를 보는 식으로 어긋난다.
// 불러오는 함수는 글자 이름이 아니라 출처로 알아본다(본보기: import-x의 module visitor, @eslint-community/eslint-utils의 ReferenceTracker).
// 계산한 경로는 무엇을 가져오는지 알 수 없어 보지 않는다.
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
 * `imported`는 원래 이름이고 기본 가져오기는 `default`, 모듈 객체를 통째로 받으면 `*`다. `local`은 이 파일에서 그 값을 담은 이름(없으면 비움)이다.
 * @typedef {{ imported: string, local?: string, node: object, typeOnly?: boolean }} ImportedName
 */

/** @typedef {"import" | "export" | "dynamic" | "require" | "resolve"} ImportKind */

/**
 * `resolve`는 `.resolve("…")`로 경로만 찾는 자리라 `names`가 비고, `loader`는 메시지에 쓰는 가져오는 방법이다.
 * @typedef {{ node: object, source: string, sourceNode: object, kind: ImportKind, loader: string, typeOnly: boolean, names: ImportedName[] }} ImportSite
 */

const literalPath = (node) =>
  node?.type === "Literal" && typeof node.value === "string";

/** 문자열 리터럴(바꿀 자리 없는 템플릿 포함)의 값. 숫자 같은 다른 리터럴은 글이 아니라 undefined다. */
export const stringOf = (node) =>
  node?.type === "Literal" && typeof node.value === "string"
    ? node.value
    : node?.type === "TemplateLiteral" && node.expressions.length === 0
      ? node.quasis[0].value.cooked
      : undefined;

/** 속성 자리에 적은 값의 이름: 리터럴이면 `obj[0]`의 "0"처럼 글로 바꾼 것이다. */
const staticText = (node) =>
  node.type === "Literal" ? String(node.value) : stringOf(node);

/** 읽는 속성의 정적 이름(`.todo`·`["todo"]`·`` [`todo`] ``). 계산한 이름이거나 속성 읽기가 아니면 undefined. */
export function propertyName(member) {
  if (member?.type !== "MemberExpression") return undefined;
  if (member.computed) return staticText(member.property);
  return member.property.type === "Identifier"
    ? member.property.name
    : undefined;
}

/** 부른 메서드의 정적 이름. 메서드 호출이 아니면 undefined. */
export const methodOf = (node) =>
  node?.type === "CallExpression" ? propertyName(node.callee) : undefined;

/** 객체·구조 분해 속성의 정적 이름(`todo`·`"todo"`·`["todo"]`·`` [`todo`] ``). 계산한 이름이면 undefined. */
export const keyName = (property) =>
  !property.computed && property.key.type === "Identifier"
    ? property.key.name
    : staticText(property.key);

/** @typedef {"MEMBER" | "ACCESSOR" | "METHOD" | "SHORTHAND" | "NOT_ARRAY" | "NON_LITERAL_ELEMENT"} SetupFilesShape */

/** 설정의 `setupFiles`를 글자 그대로의 목록으로 읽지 못했다. 모양(`shape`)마다 고칠 곳은 같아 글은 하나다. */
export class SetupFilesUnreadable extends Error {
  name = "SetupFilesUnreadable";
  code = "SETUP_FILES_NOT_LITERAL";
  /** @param {string} config @param {SetupFilesShape} shape */
  constructor(config, shape) {
    super(
      `${config}: setupFiles must be a list of literal paths for the setup-file lint (tests/no-static-import-in-setup)`
    );
    this.config = config;
    this.shape = shape;
  }
}

/** @param {Extract<import("eslint").Rule.Node, { type: "Property" }>} property @returns {SetupFilesShape | undefined} */
const unreadableShape = ({ kind, method, shorthand, value }) => {
  switch (kind) {
    case "get":
    case "set":
      return "ACCESSOR";
    case "init":
      break;
    default: {
      /** @type {never} */
      const unknown = kind;
      return unknown;
    }
  }
  if (method) return "METHOD";
  if (shorthand) return "SHORTHAND";
  const list = value.type === "ArrayExpression" ? value : undefined;
  if (list === undefined) return "NOT_ARRAY";
  if (
    !list.elements.every(
      (each) => each?.type === "Literal" && typeof each.value === "string"
    )
  )
    return "NON_LITERAL_ELEMENT";
  return undefined;
};

export function setupFilesIn(program, config) {
  const values = [];
  const visit = (node) => {
    if (!node || typeof node.type !== "string") return;
    if (node.type === "MemberExpression" && propertyName(node) === "setupFiles")
      throw new SetupFilesUnreadable(config, "MEMBER");
    if (node.type === "Property" && keyName(node) === "setupFiles") {
      const shape = unreadableShape(node);
      if (shape) throw new SetupFilesUnreadable(config, shape);
      values.push(...node.value.elements.map((each) => each.value));
    }
    for (const [key, child] of Object.entries(node))
      if (key !== "parent") [child].flat().forEach(visit);
  };
  visit(program);
  return values;
}

const builtins = new Set(builtinModules);
/** Node 기본 모듈 이름은 `node:`를 떼어 한 철자로 본다. `node:test`처럼 접두사로만 있는 모듈은 그대로 둔다. */
export const moduleName = (source) =>
  source.startsWith("node:") && builtins.has(source.slice(5))
    ? source.slice(5)
    : source;
const globalObjects = new Set(["globalThis", "global"]);

/** child_process의 비동기 띄우기. */
export const asyncLaunchers = new Set(["spawn", "fork", "exec", "execFile"]);

/** 이름과 code가 없는 내장 오류의 생성자. 실패를 모으는 `AggregateError`는 넣지 않는다. */
export const builtInErrors = new Set(
  [
    "Error",
    "TypeError",
    "RangeError",
    "SyntaxError",
    "ReferenceError",
    "URIError",
    "EvalError",
    "DOMException",
  ].map((name) => `global:${name}`)
);

export function variableIn(scope, name) {
  for (let at = scope; at; at = at.upper) {
    const variable = at.set.get(name);
    if (variable) return variable;
  }
  return undefined;
}

/** 이름이 가리키는 이 파일의 선언. 선언 없는 전역(설정한 전역 포함)이면 undefined. */
export function bindingOf(sourceCode, identifier) {
  const variable = variableIn(sourceCode.getScope(identifier), identifier.name);
  return variable && variable.defs.length > 0 ? variable : undefined;
}

/** 구조 분해 `pattern`에서 `target` 이름 노드에 이르는 속성 이름들. 찾지 못하면 `undefined`. */
function patternPath(pattern, target) {
  if (pattern === target) return [];
  if (pattern?.type === "AssignmentPattern")
    return patternPath(pattern.left, target);
  if (pattern?.type !== "ObjectPattern") return undefined;
  for (const property of pattern.properties) {
    if (property.type !== "Property") continue;
    const key = keyName(property);
    const rest = patternPath(property.value, target);
    if (rest !== undefined && key !== undefined) return [key, ...rest];
  }
  return undefined;
}

/**
 * 왼쪽 출처는 오른쪽 출처와 같은 값이다. 근거는 각 모듈의 공식 문서와 이 저장소에 설치된 판의 실행·배포 파일 확인이다.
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

const moduleOrigin = (source) =>
  canonical({ module: moduleName(source), path: [] });

const builtinGlobals = new Set(
  sameValues
    .filter(([from, to]) => from.path.length === 0 && to.global)
    .map(([, to]) => to.global)
);

/** 기본 모듈의 기본 가져오기(`default`)는 모듈 객체 자체이고, 전역 객체(`globalThis`·`global`)를 거친 전역은 그 전역이다. */
export function extend(origin, name) {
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

const madeRequire = { module: "module", path: ["createRequire()"] };

// 호출 결과(태그 붙은 템플릿 포함)는 부른 함수의 출처 끝에 `()`를 붙여 적는다(createRequire(…)가 만든 함수는 `createRequire()`,
// `test.extend(…)`의 결과는 `test.extend()`, `` it.each`…` ``의 결과는 `it.each()`).
const calledOrigin = (callee) =>
  callee && callee.path.length > 0
    ? canonical({
        ...callee,
        path: [...callee.path.slice(0, -1), `${callee.path.at(-1)}()`],
      })
    : undefined;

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
      return calledOrigin(originOf(scope, node.callee, depth + 1));
    }
    case "TaggedTemplateExpression":
      return calledOrigin(originOf(scope, node.tag, depth + 1));
    case "Identifier": {
      const variable = variableIn(scope, node.name);
      if (!variable) {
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

/** 모르면 `undefined`. 규칙은 이 이름을 출처 목록과 견준다(가져온 지역 이름을 모아 글자로 견주지 않는다). */
export function originName(sourceCode, node) {
  const origin = originOf(sourceCode.getScope(node), node);
  if (!origin) return undefined;
  return origin.global !== undefined
    ? `global:${[origin.global, ...origin.path].join(".")}`
    : `module:${origin.module}:${origin.path.join(".")}`;
}

function originOfVariable(variable, name, depth = 0) {
  if (
    !variable ||
    (variable.scope.type === "global" && variable.defs.length === 0)
  ) {
    const written = variable?.references.some((ref) => ref.isWrite());
    return written ? undefined : { global: name, path: [] };
  }
  const def = variable.defs[0];
  // 함수의 `arguments`처럼 선언이 없는 이름은 출처를 모른다.
  if (!def) return undefined;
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
  if (variable.references.filter((ref) => ref.isWrite()).length > 1)
    return undefined;
  const keys = patternPath(def.node.id, def.name);
  if (keys === undefined) return undefined;
  let origin = originOf(variable.scope, def.node.init, depth + 1);
  for (const key of keys) origin = origin && extend(origin, key);
  return origin;
}

/** `vi`는 vitest에서 가져왔거나 가려지지 않은 전역(vitest의 globals 설정)이다. */
function vitestFunction(origin) {
  if (origin?.module === "vitest" && origin.path.length === 2)
    return origin.path[0] === "vi" ? origin.path[1] : undefined;
  if (origin?.global === "vi" && origin.path.length === 1)
    return origin.path[0];
  return undefined;
}
const vitestLoaders = new Set(["importActual", "importMock"]);
/** factory가 받는 `importOriginal`(factory가 없으면 자동 대역)이 원래 모듈을 불러온다. */
const vitestMocks = new Set(["mock", "doMock"]);
/** `importSites`가 `vi.mock`·`vi.doMock` 자리에 붙이는 loader 이름. */
export const mockLoaders = new Set(
  [...vitestMocks].map((name) => `vi.${name}`)
);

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

/** 약속을 돌려주는 불러오기(`import()`, `vi.importActual`·`vi.importMock`)인가. 그 값은 곧바로 await해야 모듈 객체다. */
export const loadsPromise = (scope, node) =>
  node.type === "ImportExpression" ||
  (node.type === "CallExpression" &&
    vitestLoaders.has(vitestFunction(originOf(scope, node.callee))));

function loadOf(scope, call, depth = 0) {
  const [first] = call.arguments;
  if (!literalPath(first)) return undefined;
  const loader = loaderOf(scope, call.callee, depth);
  return loader === undefined ? undefined : { source: first.value, loader };
}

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
        const imported = keyName(property);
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

/** @param {(site: ImportSite) => void} onSite */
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
 * @typedef {(...args: any[]) => void} VisitorHandler
 * @returns {Record<string, VisitorHandler>}
 */
export function combineVisitors(...visitors) {
  /** @type {Map<string, VisitorHandler>} */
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

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const codeExtension = new RegExp(`\\.${codeFormatPattern}$`);
const withoutExtension = (file) => file.replace(codeExtension, "");

/**
 * @param {string} folder 저장소 기준 패키지 폴더
 * @param {{ name: string, exports?: unknown }} manifest
 * @param {string} [root]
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

/** @param {string[]} entries */
const plainEntries = (entries) =>
  entries.filter((entry) => !entry.includes("*"));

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

export const repositoryPath = (filename) =>
  path.relative(repositoryRoot, filename).replaceAll("\\", "/");

function relativeTarget(filename, source) {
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

/**
 * 같은 대상을 상대 경로·자기 패키지 이름·확장자 없는 철자로 적어도 같은 답이다. workspace 패키지가 아닌 이름은 `undefined`다.
 * `package`가 없으면 저장소 밖, `entry`는 상대 경로면 그 파일을 내보내는 입구(없으면 `undefined`), `file`은 확장자를 뗀 저장소 기준 경로이고
 * 패키지 이름으로 적었는데 exports에 없으면 `undefined`다.
 */
export function targetOf(filename, source) {
  if (typeof source !== "string") return undefined;
  if (source.startsWith(".")) return relativeTarget(filename, source);
  const pkg = workspacePackages.find(
    (each) => source === each.name || source.startsWith(`${each.name}/`)
  );
  if (!pkg) return undefined;
  const entry = source === pkg.name ? "." : `.${source.slice(pkg.name.length)}`;
  return { package: pkg, entry, ...packageEntry(pkg, entry), relative: false };
}
