import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { compilerOptions, roleOf } from "./check-unreached-code.ts";
import {
  ImportUnresolved,
  UnreachedCode,
  analyzeUnreached,
} from "./unreached-code.ts";

const root = path.resolve(import.meta.dirname, "..");
const at = (file: string) => path.join(root, file);

const disk = ts.createCompilerHost(compilerOptions);
/** 라이브러리의 형 파일은 사례마다 같아 한 번만 읽는다. */
const libraries = new Map<string, ts.SourceFile | undefined>();
function library(
  ...[file, options]: Parameters<ts.CompilerHost["getSourceFile"]>
) {
  if (!libraries.has(file))
    libraries.set(file, disk.getSourceFile(file, options));
  return libraries.get(file);
}

/** 글로 주는 저장소. 라이브러리의 형만 디스크에서 읽는다. */
function analyzed(texts: Record<string, string>) {
  const written = new Map(
    Object.entries(texts).map(([file, text]) => [at(file), text])
  );
  const role = (file: string) => roleOf(path.relative(root, file));
  const program = ts.createProgram({
    rootNames: [...written.keys()].filter((file) => role(file) !== undefined),
    options: compilerOptions,
    host: {
      ...disk,
      fileExists: (file) => written.has(file) || disk.fileExists(file),
      readFile: (file) => written.get(file) ?? disk.readFile(file),
      getSourceFile: (file, options) => {
        const text = written.get(file);
        return text === undefined
          ? library(file, options)
          : ts.createSourceFile(file, text, options);
      },
    },
  });
  return analyzeUnreached(
    program,
    (file) => (written.has(file) ? role(file) : undefined),
    root
  );
}

const place = "packages/db/src/part.ts";
const main = "apps/server/src/main.ts";
const found = (texts: Record<string, string>) =>
  analyzed(texts).unreached.map((each) => {
    assert.ok(each instanceof UnreachedCode);
    return `${each.code} ${each.file}:${each.line} ${each.declared}`;
  });
/** `part`를 `use`가 부르는 저장소에서 닿지 않는 이름들. */
const names = (part: string, use: string) =>
  analyzed({
    [place]: part,
    [main]: `import * as part from "../../../packages/db/src/part.ts";\n${use}\n`,
  }).unreached.map(({ declared }) => declared);

test("names what only a test uses, with its place", () => {
  assert.deepEqual(
    found({
      [place]: `export const used = () => 1;\nexport function forTests() { return used(); }\n`,
      [main]: `import { used } from "../../../packages/db/src/part.ts";\nused();\n`,
      "packages/db/src/part.test.ts": `import { forTests } from "./part.ts";\nforTests();\n`,
    }),
    [`UNREACHED_CODE ${place}:2 forTests`]
  );
});

test("judges functions, classes, methods, function fields and constants", () => {
  const unreached: Record<string, [string, string, string[]]> = {
    "a function nothing calls": [`export function a() {}`, ``, ["a"]],
    "a constant nothing reads": [`export const limitMs = 5;`, ``, ["limitMs"]],
    "a constant taken out of a value": [
      `export const { a, b } = { a: 1, b: 2 };`,
      `console.log(part.a);`,
      ["b"],
    ],
    "a class, once for all its methods": [
      `export class A { run() {} }`,
      ``,
      ["A"],
    ],
    "a method of a class in use": [
      `export class A { run() {} left() { return 1; } }`,
      `new part.A().run();`,
      ["A.left"],
    ],
    "a getter of a class in use": [
      `export class A { get size() { return 1; } }`,
      `new part.A();`,
      ["A.size"],
    ],
    "a private method": [
      `export class A { #left() {} }`,
      `new part.A();`,
      ["A.#left"],
    ],
    "a function field the product only fills in": [
      `export type Running = { close: () => void; drain: () => void };
       export const start = (): Running => ({ close: () => {}, drain: () => {} });`,
      `part.start().close();`,
      ["Running.drain"],
    ],
    "a field no function kept behind another type reads": [
      `export type Options = { now: () => number; left: () => number };\nconst read = ({ now }: { now: () => number }) => now();\nconst kinds: ((options: Options) => number)[] = [read];\nexport const run = (options: Options) => kinds.map((each) => each(options));`,
      `part.run({ now: () => 1, left: () => 2 });`,
      ["Options.left"],
    ],
    "what only unreached code calls": [
      `const inner = () => 1;\nexport const outer = () => inner();`,
      ``,
      ["inner", "outer"],
    ],
    "a function that calls itself": [
      `export function again(n: number): number { return n ? again(n - 1) : 0; }`,
      ``,
      ["again"],
    ],
    "a function whose type is all that is read": [
      `export const made = () => 1;\nexport type Made = ReturnType<typeof made>;`,
      `const n: part.Made = 1;\nconsole.log(n);`,
      ["made"],
    ],
    "a method of an object without a written type": [
      `export const parts = { run() {}, drain() {} };`,
      `part.parts.run();`,
      ["parts.drain"],
    ],
    "a function field of an object without a written type": [
      `export const keys = { all: () => ["a"], runs: (id: string) => [id] } as const;`,
      `part.keys.all();`,
      ["keys.runs"],
    ],
    "a getter of an object without a written type": [
      `export const parts = { get size() { return 1; }, count: 1 };`,
      `console.log(part.parts.count);`,
      ["parts.size"],
    ],
    "a function field of what a factory returns without a written type": [
      `export function start() { const drain = () => {}; return { close: () => {}, drain }; }`,
      `part.start().close();`,
      ["start.drain"],
    ],
    "what only an unread field of an object calls": [
      `const inner = () => 1;\nexport const parts = { run: () => 2, left: () => inner() };`,
      `part.parts.run();`,
      ["inner", "parts.left"],
    ],
    "what only an unread getter of an object calls": [
      `const inner = () => 1;\nexport const parts = { run: () => 2, get left() { return inner(); } };`,
      `part.parts.run();`,
      ["inner", "parts.left"],
    ],
    "an object nothing uses, once for all its functions": [
      `export const parts = { run() {}, drain() {} };`,
      ``,
      ["parts"],
    ],
    "a constant nothing reads, but not what its initial value calls": [
      `class Log { constructor() { this.open(); } open() {} }\nconst load = () => new Log();\nexport const log = load();`,
      ``,
      ["log"],
    ],
    "a constant nothing reads, but not what its initial value runs in place": [
      `const make = () => 1;\nexport const made = (() => make())();`,
      ``,
      ["made"],
    ],
    "what the body of a function kept in an unread constant calls": [
      `const inner = () => 1;\nconst once = (run: () => number) => run;\nexport const kept = once(() => inner());`,
      ``,
      ["inner", "kept"],
    ],
  };
  for (const [shape, [part, use, expected]] of Object.entries(unreached))
    assert.deepEqual(names(part, use), expected, shape);
});

test("follows a use through every way the repository hands code on", () => {
  const reached: Record<string, [string, string]> = {
    "a call from a development script's entry": [
      `export const a = () => 1;`,
      `part.a();`,
    ],
    "a schema whose type is used": [
      `export const schema = { parse: 1 };\nexport type Parsed = typeof schema;`,
      ``,
    ],
    "a method behind another type": [
      `export class Timer { stop() {} }`,
      `const end = (each: { stop(): void }) => each.stop();\nend(new part.Timer());`,
    ],
    "a method behind a type inside another": [
      `export class Timer { stop() {} }`,
      `const end = (each: { timer?: { stop(): void } }) => each.timer?.stop();\nend({ timer: new part.Timer() });`,
    ],
    "a method behind a promise": [
      `export class Timer { stop() {} }`,
      `const end = async (each: Promise<{ stop(): void }>) => (await each).stop();\nvoid end(Promise.resolve(new part.Timer()));`,
    ],
    "a method a library calls": [
      `export class Entries { *[Symbol.iterator]() {} toJSON() { return 1; } }\nexport class Told extends Error { override toString() { return ""; } }`,
      `JSON.stringify(new part.Entries().toJSON());\nconsole.log(new part.Told());`,
    ],
    "a method of the parent class": [
      `export abstract class Base { run() { this.step(); } abstract step(): void }\nexport class Own extends Base { step() {} }`,
      `new part.Own().run();`,
    ],
    "a field taken by a pattern": [
      `export type Running = { close: () => void };\nexport const start = (): Running => ({ close: () => {} });`,
      `const { close } = part.start();\nclose();`,
    ],
    "a field read by its name in brackets": [
      `export type Running = { close: () => void };\nexport const start = (): Running => ({ close: () => {} });`,
      `part.start()["close"]();`,
    ],
    "a field read by a function kept behind another type": [
      `export type Options = { now: () => number };\nconst read = ({ now }: { now: () => number }) => now();\nconst kinds: ((options: Options) => number)[] = [read];\nexport const run = (options: Options) => kinds.map((each) => each(options));`,
      `part.run({ now: () => 1 });`,
    ],
    "a function put in an object by its own name": [
      `export type Parts = { clean: () => void };\nexport const run = (parts: Parts) => parts.clean();\nexport function clean() {}`,
      `const { clean } = part;\npart.run({ clean });`,
    ],
    "a field of an object without a written type, through a written one": [
      `export const parts = { stop() {} };`,
      `const end = (each: { stop(): void }) => each.stop();\nend(part.parts);`,
    ],
    "a field of an object without a written type, through one that takes any name":
      [
        `export const parts = { stop() {} };`,
        `const end = (each: Record<string, () => void>) => Object.values(each);\nend(part.parts);`,
      ],
    "a field of an object without a written type, chosen by a key known only to the caller":
      [
        `export const parts = { a: () => 1, b: () => 2 };`,
        `const run = <K extends "a" | "b">(key: K) => part.parts[key]();\nrun("a");`,
      ],
    "a field of an object without a written type, spread into another": [
      `const base = { stop() {} };\nexport const parts = { ...base };`,
      `part.parts.stop();`,
    ],
    "a field of an object without a written type, chosen by a key": [
      `export const parts = { a: () => 1, b: () => 2 };`,
      `declare const key: "a" | "b";\npart.parts[key]();`,
    ],
  };
  for (const [shape, [part, use]] of Object.entries(reached))
    assert.deepEqual(names(part, use), [], shape);
});

test("follows a default export loaded on demand", () => {
  assert.deepEqual(
    found({
      "apps/web/src/chart.tsx": `export default function Chart() { return null; }\n`,
      "apps/web/src/main.tsx": `const lazy = <T,>(load: () => Promise<{ default: T }>) => load;\nconst Chart = lazy(() => import("./chart.tsx"));\nconsole.log(Chart);\n`,
    }),
    []
  );
});

test("a development script's use keeps product code", () => {
  assert.deepEqual(
    found({
      [place]: `export const lastLog = () => 1;\n`,
      "scripts/show-log.ts": `import { lastLog } from "../packages/db/src/part.ts";\nlastLog();\n`,
    }),
    []
  );
});

test("a development script's function that nothing runs keeps no product code", () => {
  const script = (last: string) => ({
    [place]: `export const lastLog = () => 1;\n`,
    "scripts/show-log.ts": `import { lastLog } from "../packages/db/src/part.ts";\nexport function show() { return lastLog(); }\n${last}\n`,
  });
  assert.deepEqual(found(script("")), [`UNREACHED_CODE ${place}:1 lastLog`]);
  assert.deepEqual(found(script("show();")), []);
});

test("stops at an import it cannot follow", () => {
  assert.throws(
    () => analyzed({ [main]: `import { gone } from "./gone.ts";\ngone();\n` }),
    (failure) => {
      assert.ok(failure instanceof ImportUnresolved);
      assert.deepEqual(
        {
          code: failure.code,
          file: failure.file,
          specifier: failure.specifier,
        },
        { code: "IMPORT_UNRESOLVED", file: main, specifier: "./gone.ts" }
      );
      return true;
    }
  );
});

test("counts nothing as judged when there is nothing to judge", () => {
  const { declarations, entered } = analyzed({
    "scripts/empty.ts": `export {};\n`,
  });
  assert.deepEqual({ declarations, entered }, { declarations: 0, entered: 0 });
});

test("gives tests, their helpers and fake programs no part, and splits the rest by folder", () => {
  assert.deepEqual(
    [
      "packages/db/src/client.ts",
      "docker/runner/relay.mjs",
      "scripts/verify-plan.ts",
      ".agents/scripts/worker-run.ts",
      "packages/db/src/client.test.ts",
      "packages/process/src/test-tiers.ts",
      "packages/process/src/within-support.ts",
      "packages/runtime/test-fixtures/fake-docker.mjs",
      "packages/db/README.md",
    ].map((file) => roleOf(file)),
    [
      "product",
      "product",
      "tool",
      "tool",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]
  );
});
