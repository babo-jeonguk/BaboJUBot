// 지도 쓰는 규칙은 docs/agents/code-map.md › Maintenance Rules에, 표기마다의 판정은 scripts/check-code-map.test.mjs의 시험 제목에 있다.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { parseAllDocuments } from "yaml";
import { parseMarkdown, SKIP, visit } from "./markdown.mjs";
import { codeFormatNames, isTestFile } from "./test-files.mjs";
import {
  exportKeys,
  repositoryRelative,
  resolvePackageEntry,
} from "./package-exports.ts";

export const fileListMs = 60_000;
const segment = "[A-Za-z_$#][\\w$]*(?:-[\\w$]+)*";
const namePattern = new RegExp(
  `^(${segment}(?:\\.${segment})*)(?:\\((?:[^()]|\\([^()]*\\))*\\))?$`
);
const packageSpecifier = /^(@[\w.-]+\/[\w.-]+)(?:\/([\w./-]+))?$/;
/** `pnpm <이름>`이 스크립트가 아니라 pnpm 자체 명령인 이름(https://pnpm.io/cli/run). */
const pnpmCommands = new Set(
  (
    "add approve-builds audit bin cache cat-file cat-index config create dedupe deploy dlx doctor env exec fetch " +
    "find-hash help i ignored-builds import init install install-test it licenses link list ln ls outdated pack " +
    "patch patch-commit patch-remove prune publish rb rebuild remove rm root self-update server setup store un " +
    "uninstall unlink up update why"
  ).split(" ")
);

function isCodeMapFile(file) {
  return (
    file === "docs/agents/code-map.md" ||
    /^docs\/agents\/code-map\/[^/]+\.md$/.test(file)
  );
}

function shortForm(file) {
  return file.replace(
    /^(?:packages|apps)\/([^/]+)\/(?:(?:src|test|e2e)\/)?/,
    "$1/"
  );
}

/**
 * source: 줄에 파일이 없을 때 이름을 찾는 소스 코드인가. comments: 지울 주석 문법(구문 분석기가 없는 소스).
 * @typedef {{ script?: boolean, json?: boolean, yaml?: boolean, comments?: RegExp[], source: boolean }} Language
 */
/** @type {Map<string, Language>} */
const languages = new Map([
  [".json", { json: true, source: false }],
  [".yml", { yaml: true, source: false }],
  [".yaml", { yaml: true, source: false }],
  [".css", { comments: [/\/\*[\s\S]*?\*\//g], source: true }],
  [".sql", { comments: [/\/\*[\s\S]*?\*\//g, /--.*$/gm], source: true }],
  [".cs", { comments: [/\/\*[\s\S]*?\*\//g, /\/\/.*$/gm], source: true }],
  [".sh", { comments: [/(^|\s)#.*$/gm], source: true }],
  [".ps1", { comments: [/<#[\s\S]*?#>/g, /(^|\s)#.*$/gm], source: true }],
  [".html", { comments: [/<!--[\s\S]*?-->/g], source: true }],
]);
// TypeScript가 파일 이름으로 구문(TS·TSX·JS·JSX)을 고른다.
for (const format of codeFormatNames)
  languages.set(`.${format}`, { script: true, source: true });
const titleCallees = new Set(["describe", "it", "test", "suite"]);

/** 계산한 이름(`[key]`)은 undefined다. */
function textOf(name) {
  if (
    name &&
    (ts.isIdentifier(name) ||
      ts.isPrivateIdentifier(name) ||
      ts.isStringLiteral(name) ||
      ts.isNumericLiteral(name) ||
      ts.isNoSubstitutionTemplateLiteral(name))
  )
    return name.text;
  return undefined;
}

function unwrap(expression) {
  let current = expression;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current))
  )
    current = current.expression;
  return current;
}

function membersOf(node) {
  if (!node) return undefined;
  if (
    ts.isClassLike(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isTypeLiteralNode(node)
  )
    return node.members;
  if (ts.isTypeAliasDeclaration(node)) return membersOf(node.type);
  if (ts.isObjectLiteralExpression(node)) return node.properties;
  if (
    ts.isVariableDeclaration(node) ||
    ts.isPropertyAssignment(node) ||
    ts.isPropertyDeclaration(node)
  ) {
    const value = unwrap(node.initializer);
    if (
      value &&
      (ts.isObjectLiteralExpression(value) || ts.isClassExpression(value))
    )
      return membersOf(value);
  }
  if (ts.isPropertySignature(node)) return membersOf(node.type);
  return undefined;
}

function calleeRoot(expression) {
  let current = expression;
  while (ts.isPropertyAccessExpression(current) || ts.isCallExpression(current))
    current = current.expression;
  return ts.isIdentifier(current) ? current.text : undefined;
}

function isCallableValue(expression) {
  const value = unwrap(expression);
  return Boolean(
    value &&
    (ts.isFunctionExpression(value) ||
      ts.isArrowFunction(value) ||
      ts.isClassExpression(value))
  );
}

/** 타입 checker 없이 구문 트리만 읽으므로 부를 수 있는 선언 종류를 이 한곳에서 정한다. */
function isCallableDefinition(node) {
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isClassLike(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isMethodSignature(node)
  )
    return true;
  if (
    (ts.isPropertySignature(node) || ts.isPropertyDeclaration(node)) &&
    node.type &&
    ts.isFunctionTypeNode(node.type)
  )
    return true;
  return (
    (ts.isPropertyAssignment(node) ||
      ts.isPropertyDeclaration(node) ||
      ts.isVariableDeclaration(node)) &&
    isCallableValue(node.initializer)
  );
}

/** 구문 트리로 읽지 않는 파일(YAML·주석을 지운 낱말)은 무엇이 함수인지 알 수 없어 부를 수 있는 것이 없다. */
export function definitionsOf(file, text) {
  const found = {
    names: new Set(),
    paths: new Set(),
    strings: new Set(),
    titles: new Set(),
    callables: new Set(),
    callablePaths: new Set(),
  };
  /** @type {Partial<Language>} */
  const language = languages.get(path.extname(file)) ?? {};
  const addMembers = (prefix, members) => {
    for (const member of members ?? []) {
      // 생성자의 매개변수 속성(`constructor(private readonly clock)`)은 클래스 멤버다.
      if (ts.isConstructorDeclaration(member))
        addMembers(
          prefix,
          member.parameters.filter(
            (parameter) => ts.getModifiers(parameter)?.length
          )
        );
      const name = textOf(member.name);
      if (name === undefined) continue;
      const full = prefix ? `${prefix}.${name}` : name;
      found.names.add(name);
      found.paths.add(full);
      if (isCallableDefinition(member)) {
        found.callables.add(name);
        found.callablePaths.add(full);
      }
      addMembers(full, membersOf(member));
    }
  };
  const addBindings = (binding) => {
    if (ts.isIdentifier(binding)) found.names.add(binding.text);
    else
      for (const element of binding.elements)
        if (!ts.isOmittedExpression(element)) addBindings(element.name);
  };
  const addValue = (prefix, value) => {
    if (typeof value === "string") found.strings.add(value);
    else if (Array.isArray(value))
      for (const item of value) addValue(prefix, item);
    else if (value && typeof value === "object")
      for (const [key, inner] of Object.entries(value)) {
        const full = prefix ? `${prefix}.${key}` : key;
        found.names.add(key);
        found.paths.add(full);
        addValue(full, inner);
      }
  };

  if (language.script || language.json) {
    const source = language.json
      ? ts.parseJsonText(file, text)
      : ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
    const moduleSpecifiers = new Set();
    const visit = (node) => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
        moduleSpecifiers.add(node.moduleSpecifier);
      else if (ts.isExternalModuleReference(node))
        moduleSpecifiers.add(node.expression);
      else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
        moduleSpecifiers.add(node.argument.literal);
      else if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) &&
            node.expression.text === "require"))
      )
        moduleSpecifiers.add(node.arguments[0]);
      if (
        (ts.isStringLiteral(node) ||
          ts.isNoSubstitutionTemplateLiteral(node)) &&
        !moduleSpecifiers.has(node)
      )
        found.strings.add(node.text);
      if (
        (ts.isFunctionLike(node) || ts.isClassLike(node)) &&
        !ts.isMethodDeclaration(node) &&
        !ts.isMethodSignature(node)
      ) {
        const name = textOf(node.name);
        if (name !== undefined) {
          found.names.add(name);
          if (isCallableDefinition(node)) found.callables.add(name);
        }
      }
      if (
        ts.isClassLike(node) ||
        ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isEnumDeclaration(node)
      ) {
        const name = textOf(node.name);
        if (name !== undefined) found.names.add(name);
        addMembers(name ?? "", membersOf(node));
      } else if (ts.isVariableDeclaration(node)) {
        addBindings(node.name);
        if (ts.isIdentifier(node.name)) {
          if (isCallableDefinition(node)) found.callables.add(node.name.text);
          addMembers(node.name.text, membersOf(node));
        }
      } else if (
        ts.isObjectLiteralExpression(node) ||
        ts.isTypeLiteralNode(node)
      )
        addMembers("", membersOf(node));
      else if (ts.isJsxAttribute(node)) {
        const name = textOf(node.name);
        if (name !== undefined) found.names.add(name);
      } else if (ts.isModuleDeclaration(node) || ts.isExportSpecifier(node)) {
        const name = textOf(node.name);
        if (name !== undefined) found.names.add(name);
      } else if (
        ts.isPropertyAccessExpression(node) &&
        ((ts.isIdentifier(node.expression) && node.expression.text === "env") ||
          (ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === "env"))
      )
        found.names.add(node.name.text);
      else if (
        ts.isCallExpression(node) &&
        titleCallees.has(calleeRoot(node.expression) ?? "")
      ) {
        const title = node.arguments[0] && textOf(node.arguments[0]);
        if (title !== undefined) found.titles.add(title);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  }
  if (language.yaml) {
    for (const document of parseAllDocuments(text)) {
      if (document.errors.length)
        throw new Error(`${file}: YAML을 읽지 못했다`, {
          cause: document.errors[0],
        });
      addValue("", document.toJS());
    }
    return found;
  }
  let body = text;
  for (const pattern of language.comments ?? [])
    body = body.replace(pattern, "$1");
  for (const word of body.match(/[A-Za-z_$#][\w$-]*/g) ?? [])
    found.names.add(word.replace(/-+$/, ""));
  return found;
}

function defines(definitions, name) {
  return (
    definitions.strings.has(name) ||
    (name.includes(".")
      ? definitions.paths.has(name)
      : definitions.names.has(name))
  );
}

function definesCallable(definitions, name) {
  return name.includes(".")
    ? definitions.callablePaths.has(name)
    : definitions.callables.has(name);
}

function plainTextOf(node) {
  let text = "";
  visit(node, (child) => {
    if (child.type === "text" || child.type === "inlineCode")
      text += child.value;
  });
  return text;
}

/** @returns {{ units: { node: object, testColumn: boolean }[][], definitions: Map<string, string> }} */
function unitsOf(tree) {
  const definitions = new Map();
  // CommonMark(§4.7 Link reference definitions): 같은 이름(대소문자·공백을 맞춘 identifier)의 정의가 여럿이면 첫 정의를 쓴다.
  visit(tree, "definition", (node) => {
    if (!definitions.has(node.identifier))
      definitions.set(node.identifier, node.url);
  });
  const units = [];
  visit(tree, (node) => {
    if (node.type === "table") {
      const [header, ...rows] = node.children;
      const testColumn = header.children.findIndex(
        (cell) => plainTextOf(cell).trim() === "Tests"
      );
      for (const row of rows)
        units.push(
          row.children.map((cell, column) => ({
            node: cell,
            testColumn: column === testColumn,
          }))
        );
      return SKIP;
    }
    if (node.type === "paragraph" || node.type === "heading") {
      units.push([{ node, testColumn: false }]);
      return SKIP;
    }
    return undefined;
  });
  return { units, definitions };
}

function readCell(node, definitions) {
  const links = [];
  const texts = [];
  const spans = [];
  const addSpan = (child) => {
    spans.push({ value: child.value, line: child.position.start.line });
  };
  visit(node, (child) => {
    if (child.type === "link" || child.type === "image") {
      links.push(child.url);
      visit(child, "inlineCode", addSpan);
      return SKIP;
    }
    if (child.type === "linkReference" || child.type === "imageReference") {
      const url = definitions.get(child.identifier);
      if (url !== undefined) links.push(url);
      visit(child, "inlineCode", addSpan);
      return SKIP;
    }
    if (child.type === "inlineCode") addSpan(child);
    else if (child.type === "text")
      texts.push({ value: child.value, line: child.position.start.line });
    return undefined;
  });
  return {
    links: links
      .filter((target) => !/^(https?:|mailto:|#)/.test(target))
      .map((target) => target.split("#")[0]),
    texts,
    spans,
  };
}

function readManifests(present, read) {
  const manifests = present
    .filter((file) =>
      /^(?:(?:packages|apps)\/[^/]+\/)?package\.json$/.test(file)
    )
    .map((file) => ({ file, json: JSON.parse(read(file)) }));
  const declared = new Set(
    manifests.flatMap(({ json }) =>
      [
        json.dependencies,
        json.devDependencies,
        json.peerDependencies,
        json.optionalDependencies,
      ].flatMap((dependencies) => Object.keys(dependencies ?? {}))
    )
  );
  return {
    root: manifests.find(({ file }) => file === "package.json"),
    byName: new Map(
      manifests.map((manifest) => [manifest.json.name, manifest])
    ),
    declared,
  };
}

function literal(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function exclusionOf(span) {
  if (/[\s"'`]|[^ -~]/.test(span)) return "문구";
  if (span.startsWith("/")) return "HTTP 경로";
  if (/[*{]/.test(span)) return "무늬";
  if (/^[.-]/.test(span)) return "점·대시로 시작";
  if (!/[A-Za-z0-9]/.test(span)) return "기호만";
  return undefined;
}

/**
 * 이름·시험 이름을 찾은 범위. `POINTED`는 그 줄이 가리키는 파일들, `ALL`은 저장소 전체(이름은 소스, 시험 이름은 시험 파일)다.
 * @typedef {{ code: "POINTED", files: string[] } | { code: "ALL" }} Scope
 */

/** @typedef {{ code: "FOLDER_UNMATCHED", notation: string } | { code: "FILE_UNMATCHED", notation: string }} NotationProblem */

/** @typedef {{ code: "FILE_AMBIGUOUS", notation: string, matches: string[] }} AmbiguousProblem */

/** @typedef {{ code: "NOTATION_UNCLASSIFIED", span: string }} UnclassifiedProblem */

/** @typedef {{ code: "PACKAGE_MISSING", specifier: string }} PackageProblem */

/** @typedef {{ specifier: string, manifest: string, target: string }} EntryFields */

/** @typedef {({ code: "PACKAGE_ENTRY_NO_EXPORTS" } & EntryFields) | ({ code: "PACKAGE_ENTRY_TARGET_MISSING" } & EntryFields)} EntryProblem */

/** @typedef {{ code: "PACKAGE_ENTRY_REFUSED", specifier: string, manifest: string, refused: string, exportKeys: string[] }} RefusedEntryProblem */

/** @typedef {{ code: "PNPM_NO_ROOT", command: string }} NoRootProblem */

/** @typedef {{ code: "PNPM_NO_PACKAGE", command: string, target: string }} NoPackageProblem */

/** @typedef {{ code: "PNPM_NO_SCRIPT", command: string, manifest: string, script: string }} NoScriptProblem */

/** @typedef {{ code: "NAME_MISSING", name: string, scope: Scope } | { code: "TEST_NAME_OR_NAME_MISSING", name: string, scope: Scope }} NameProblem */

/** @typedef {{ code: "CALLABLE_MISSING", span: string, scope: Scope }} CallableProblem */

/** @typedef {{ code: "TEST_NAME_MISSING", testName: string, scope: Scope }} TestNameProblem */

/** @typedef {NoRootProblem | NoPackageProblem | NoScriptProblem} CommandProblem */

/** @typedef {PackageProblem | EntryProblem | RefusedEntryProblem} SpecifierProblem */

/**
 * 코드 지도의 문제 하나. `file`·`line`은 지도 파일과 그 줄이다.
 * @typedef {{ file: string, line: number } & (NotationProblem | AmbiguousProblem | UnclassifiedProblem | SpecifierProblem | CommandProblem | NameProblem | CallableProblem | TestNameProblem)} CodeMapProblem
 */

/** @type {readonly CodeMapProblem["code"][]} */
export const problemCodes = [
  "FOLDER_UNMATCHED",
  "FILE_UNMATCHED",
  "FILE_AMBIGUOUS",
  "NOTATION_UNCLASSIFIED",
  "PACKAGE_MISSING",
  "PACKAGE_ENTRY_NO_EXPORTS",
  "PACKAGE_ENTRY_REFUSED",
  "PACKAGE_ENTRY_TARGET_MISSING",
  "PNPM_NO_ROOT",
  "PNPM_NO_PACKAGE",
  "PNPM_NO_SCRIPT",
  "NAME_MISSING",
  "TEST_NAME_OR_NAME_MISSING",
  "CALLABLE_MISSING",
  "TEST_NAME_MISSING",
];

/** @param {Scope} scope */
const sourceScopeText = (scope) =>
  scope.code === "POINTED"
    ? `이 줄이 가리키는 파일: ${scope.files.join(", ")}`
    : "저장소 소스 코드 전체에서 찾음";

/** @param {CodeMapProblem} problem */
function problemBody(problem) {
  switch (problem.code) {
    case "FOLDER_UNMATCHED":
      return `맞는 폴더가 없는 폴더 표기 \`${problem.notation}\``;
    case "FILE_UNMATCHED":
      return `맞는 파일이 없는 파일 표기 \`${problem.notation}\``;
    case "FILE_AMBIGUOUS":
      return `여러 파일과 맞는 파일 표기 \`${problem.notation}\`: ${problem.matches.join(", ")} — 경로를 더 적어 하나로 좁히세요`;
    case "NOTATION_UNCLASSIFIED":
      return `분류할 수 없는 코드 표기 \`${problem.span}\` — 파일·폴더·패키지·pnpm 명령·이름·제외 규칙(문구, HTTP 경로, 무늬, 점·대시로 시작, 기호만) 어디에도 맞지 않음`;
    case "PACKAGE_MISSING":
      return `없는 패키지 \`${problem.specifier}\` — workspace 패키지가 아니고 어느 package.json에도 의존성으로 없음`;
    case "PACKAGE_ENTRY_NO_EXPORTS":
      return `없는 패키지 입구 \`${problem.specifier}\` — ${problem.manifest}에 exports가 없고 ${problem.target} 파일도 없음`;
    case "PACKAGE_ENTRY_REFUSED":
      return `없는 패키지 입구 \`${problem.specifier}\` — Node가 ${problem.manifest}의 exports로 풀지 못함(${problem.refused}); exports: ${problem.exportKeys.join(", ")}`;
    case "PACKAGE_ENTRY_TARGET_MISSING":
      return `없는 패키지 입구 \`${problem.specifier}\` — ${problem.manifest} exports가 푼 ${problem.target} 파일이 없음`;
    case "PNPM_NO_ROOT":
      return `없는 pnpm 스크립트 \`${problem.command}\` — 뿌리 package.json 없음`;
    case "PNPM_NO_PACKAGE":
      return `없는 pnpm 스크립트 \`${problem.command}\` — workspace 패키지 ${problem.target} 없음`;
    case "PNPM_NO_SCRIPT":
      return `없는 pnpm 스크립트 \`${problem.command}\` — ${problem.manifest}의 scripts에 ${problem.script} 없음`;
    case "NAME_MISSING":
      return `없는 이름 \`${problem.name}\` — ${sourceScopeText(problem.scope)}`;
    case "TEST_NAME_OR_NAME_MISSING":
      return `없는 시험 이름·이름 \`${problem.name}\` — ${sourceScopeText(problem.scope)}`;
    case "CALLABLE_MISSING":
      return `부를 수 있는 정의가 없는 호출 표기 \`${problem.span}\` — ${sourceScopeText(problem.scope)}`;
    case "TEST_NAME_MISSING":
      return problem.scope.code === "POINTED"
        ? `없는 시험 이름 \`${problem.testName}\` — 이 줄이 가리키는 시험 파일: ${problem.scope.files.join(", ")}`
        : `없는 시험 이름 \`${problem.testName}\` — 저장소 시험 파일 전체에서 찾음`;
    default: {
      /** @type {never} */
      const unknown = problem;
      return unknown;
    }
  }
}

/** @param {CodeMapProblem} problem */
export const problemText = (problem) =>
  `${problem.file}:${problem.line}: ${problemBody(problem)}`;

/**
 * 문제가 있을 때 명령이 stderr로 내보내는 글 전체: 문제마다 한 줄과 맺음 줄. 줄마다 끝에 줄바꿈이 붙는다.
 * @param {readonly CodeMapProblem[]} problems
 */
export const renderProblems = (problems) =>
  [
    ...problems.map(problemText),
    `코드 지도에서 문제 ${problems.length}개를 찾았습니다. 지도를 코드에 맞게 고치세요(규칙: scripts/check-code-map.mjs 머리말).`,
  ]
    .map((line) => `${line}\n`)
    .join("");

/**
 * Git이 파일 하나로 적는 폴더 링크처럼 일반 파일이 아닌 것과 작업 트리에서 지운 파일은 뺀다.
 * @param {{ root: string, files: string[] }} options
 * @returns {CodeMapProblem[]}
 */
export function findCodeMapProblems({ root, files }) {
  const present = files
    .filter((file) =>
      fs.statSync(path.join(root, file), { throwIfNoEntry: false })?.isFile()
    )
    .sort();
  const presentFiles = new Set(present);
  const isCodeFile = new Set(present.filter((file) => !file.endsWith(".md")));
  const sourceFiles = present.filter(
    (file) => languages.get(path.extname(file))?.source
  );
  const testFiles = sourceFiles.filter((file) => isTestFile(file));

  const extensions = [
    ...new Set([
      ...present.map((file) => path.extname(file).slice(1)).filter(Boolean),
      ...[...languages.keys()].map((extension) => extension.slice(1)),
    ]),
  ].sort((a, b) => b.length - a.length);
  const fileShape = `(?:[\\w.-]+/)*[\\w.-]*[\\w-]\\.(?:${extensions.map(literal).join("|")})`;
  const fileNotation = new RegExp(`^${fileShape}$`);
  const fileInText = new RegExp(`(?<![\\w./@-])${fileShape}(?![\\w/-])`, "g");
  const folderNotation = /^(?:[\w.-]+\/)+$/;

  const contents = new Map();
  const read = (file) => {
    if (!contents.has(file))
      contents.set(file, fs.readFileSync(path.join(root, file), "utf8"));
    return contents.get(file);
  };
  const manifests = readManifests(present, read);
  const forms = (file) => [file, shortForm(file)];
  const resolve = (notation) =>
    present.filter((file) =>
      forms(file).some(
        (form) => form === notation || form.endsWith(`/${notation}`)
      )
    );
  const folderExists = (notation) =>
    present.some((file) =>
      forms(file).some(
        (form) => form.startsWith(notation) || form.includes(`/${notation}`)
      )
    );
  const definitionCache = new Map();
  const definitions = (file) => {
    if (!definitionCache.has(file))
      definitionCache.set(file, definitionsOf(file, read(file)));
    return definitionCache.get(file);
  };

  /** @returns {SpecifierProblem | undefined} */
  const specifierProblem = (specifier) => {
    const match = packageSpecifier.exec(specifier);
    if (!match) throw new Error(`패키지 표기가 아니다: ${specifier}`);
    const [, name, subpath] = match;
    const manifest = manifests.byName.get(name);
    if (!manifest)
      return manifests.declared.has(name)
        ? undefined
        : { code: "PACKAGE_MISSING", specifier };
    if (manifest.json.exports === undefined) {
      const file = path.posix.join(
        path.posix.dirname(manifest.file),
        subpath ?? ""
      );
      if (subpath === undefined || presentFiles.has(file)) return undefined;
      return {
        code: "PACKAGE_ENTRY_NO_EXPORTS",
        specifier,
        manifest: manifest.file,
        target: file,
      };
    }
    const entry = subpath === undefined ? "." : `./${subpath}`;
    // Node 해석기는 대상 파일이 있는지 보지 않으므로 그것은 여기서 본다.
    const resolved = resolvePackageEntry(
      path.join(root, path.dirname(manifest.file)),
      manifest.json.name,
      entry
    );
    if ("refused" in resolved)
      return {
        code: "PACKAGE_ENTRY_REFUSED",
        specifier,
        manifest: manifest.file,
        refused: resolved.refused,
        exportKeys: exportKeys(manifest.json.exports),
      };
    const file = repositoryRelative(root, resolved.file);
    if (presentFiles.has(file)) return undefined;
    return {
      code: "PACKAGE_ENTRY_TARGET_MISSING",
      specifier,
      manifest: manifest.file,
      target: file,
    };
  };
  /** @returns {CommandProblem | undefined} */
  const commandProblem = (command) => {
    const words = command.split(/\s+/).slice(1);
    const filters = [];
    while (words[0]?.startsWith("-")) {
      const flag = words.shift();
      if (flag === "-r" || flag === "--recursive") return undefined;
      if (flag === "--filter" || flag === "-F") filters.push(words.shift());
      else if (flag.startsWith("--filter=")) filters.push(flag.slice(9));
    }
    const [first, second] = words;
    const script = first === "run" ? second : first;
    if (script === undefined || (first !== "run" && pnpmCommands.has(first)))
      return undefined;
    for (const target of filters.length ? filters : [undefined]) {
      const manifest =
        target === undefined ? manifests.root : manifests.byName.get(target);
      if (!manifest)
        return target === undefined
          ? { code: "PNPM_NO_ROOT", command }
          : { code: "PNPM_NO_PACKAGE", command, target };
      if (!Object.hasOwn(manifest.json.scripts ?? {}, script))
        return {
          code: "PNPM_NO_SCRIPT",
          command,
          manifest: manifest.file,
          script,
        };
    }
    return undefined;
  };

  /** @type {CodeMapProblem[]} */
  const problems = [];
  for (const mapFile of present.filter(isCodeMapFile)) {
    const folder = path.dirname(path.join(root, mapFile));
    const at = (line) => ({ file: mapFile, line });
    const { units, definitions: references } = unitsOf(
      parseMarkdown(read(mapFile))
    );
    for (const cells of units) {
      const pointed = new Set();
      const pointedTests = new Set();
      const names = [];
      const testNames = [];
      const titlesOrNames = [];
      for (const { node, testColumn } of cells) {
        const { links, texts, spans } = readCell(node, references);
        const notations = texts.flatMap(({ value, line }) =>
          [...value.matchAll(fileInText)].map((match) => ({
            value: match[0],
            line:
              line + (value.slice(0, match.index).match(/\n/g) ?? []).length,
          }))
        );
        for (const { value: span, line } of spans) {
          const name = namePattern.exec(span)?.[1];
          if (fileNotation.test(span)) notations.push({ value: span, line });
          else if (folderNotation.test(span)) {
            if (!folderExists(span))
              problems.push({
                ...at(line),
                code: "FOLDER_UNMATCHED",
                notation: span,
              });
          } else if (packageSpecifier.test(span)) {
            const problem = specifierProblem(span);
            if (problem) problems.push({ ...at(line), ...problem });
          } else if (/^pnpm\s/.test(span)) {
            const problem = commandProblem(span);
            if (problem) problems.push({ ...at(line), ...problem });
          } else if (span === name && manifests.declared.has(span)) continue;
          else if (testColumn && name !== undefined)
            titlesOrNames.push({ value: name, line, span });
          else if (
            testColumn &&
            [undefined, "문구"].includes(exclusionOf(span))
          )
            testNames.push({ value: span, line });
          else if (name !== undefined) names.push({ value: name, line, span });
          else if (exclusionOf(span) === undefined)
            problems.push({ ...at(line), code: "NOTATION_UNCLASSIFIED", span });
        }
        const cellFiles = links
          .map((target) =>
            path
              .relative(root, path.resolve(folder, target))
              .split(path.sep)
              .join("/")
          )
          .filter((file) => isCodeFile.has(file));
        for (const { value: notation, line } of notations) {
          const matches = resolve(notation);
          if (matches.length === 1) {
            for (const only of matches)
              if (isCodeFile.has(only)) cellFiles.push(only);
          } else if (matches.length === 0)
            problems.push({ ...at(line), code: "FILE_UNMATCHED", notation });
          else
            problems.push({
              ...at(line),
              code: "FILE_AMBIGUOUS",
              notation,
              matches,
            });
        }
        for (const file of cellFiles) {
          pointed.add(file);
          if (isTestFile(file)) pointedTests.add(file);
        }
      }

      const nameScope = pointed.size ? [...pointed] : sourceFiles;
      /** @type {Scope} */
      const scope = pointed.size
        ? { code: "POINTED", files: nameScope }
        : { code: "ALL" };
      const defined = ({ value: name, span }) =>
        span === name
          ? nameScope.some((file) => defines(definitions(file), name))
          : nameScope.some((file) => definesCallable(definitions(file), name));
      /**
       * @param {{ value: string, line: number, span: string }} notation
       * @param {NameProblem["code"]} code
       * @returns {CodeMapProblem}
       */
      const missing = ({ value: name, line, span }, code) =>
        span === name
          ? { ...at(line), code, name, scope }
          : { ...at(line), code: "CALLABLE_MISSING", span, scope };
      const titleScope = pointedTests.size ? [...pointedTests] : testFiles;
      const hasTitle = (testName) => {
        const start = testName.replace(/…$/, "");
        const titled = (title) =>
          testName.endsWith("…") ? title.startsWith(start) : title === start;
        return titleScope.some((file) =>
          [...definitions(file).titles].some(titled)
        );
      };
      for (const notation of names)
        if (!defined(notation))
          problems.push(missing(notation, "NAME_MISSING"));
      for (const notation of titlesOrNames)
        if (!hasTitle(notation.value) && !defined(notation))
          problems.push(missing(notation, "TEST_NAME_OR_NAME_MISSING"));
      for (const { value: testName, line } of testNames)
        if (!hasTitle(testName))
          problems.push({
            ...at(line),
            code: "TEST_NAME_MISSING",
            testName,
            scope: pointedTests.size
              ? { code: "POINTED", files: titleScope }
              : { code: "ALL" },
          });
    }
  }
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  // check-project.mjs처럼 Git이 아는 파일만 본다. 무시된 worktree·캐시 폴더의 같은 이름을 찾은 것으로 치지 않는다.
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf8", timeout: fileListMs, killSignal: "SIGKILL" }
  )
    .split("\0")
    .filter(Boolean);
  const problems = findCodeMapProblems({ root, files });
  if (problems.length) {
    process.stderr.write(renderProblems(problems));
    process.exitCode = 1;
  } else
    console.log(
      "Checked file notations, names, test names, package entries and pnpm scripts in the code map. No product functionality was tested."
    );
}
