import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import {
  diagnostic,
  times,
  lintIdentifiers,
  ruleLinter,
} from "./lint-rule-testing.mjs";
import {
  testPlaces,
  e2ePlaces,
  e2eHead,
  onDiskTypeScript,
  e2eOnly,
  droppedRules,
  laterRules,
  laterImport,
  laterHead,
  rejectsLate,
} from "./lint-samples.ts";

const lint = ruleLinter(path.resolve(import.meta.dirname, ".."));
const { idsOf, reportedAs } = lintIdentifiers(lint);

const hoistedRules = ["tests/hoisted-state-at-call"];
const hoistedHead = `import { vi } from "vitest";\nconst state = vi.hoisted(() => ({ seen: [], fails: undefined, release: undefined }));\n`;
const mocked = (double: string) =>
  `${hoistedHead}vi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal();\n  ${double}\n  return { ...real, open: double };\n});\n`;

test("a module double may not look up state the tests swap after an await or in a callback that runs later", async () => {
  // 모양마다 걸리는 칸 참조의 수(다른 경로로 통과하지 않게 정확히 센다).
  const late: Record<string, [double: string, count: number]> = {
    "a read after an await": [
      `const double = async (file) => {\n  const handle = await real.open(file);\n  if (state.fails) throw state.fails;\n  return handle;\n};`,
      2,
    ],
    "a write after an await": [
      `const double = async (file) => {\n  const handle = await real.open(file);\n  state.seen.push(file);\n  return handle;\n};`,
      1,
    ],
    "a string property after an await": [
      `const double = async (file) => {\n  const handle = await real.open(file);\n  state["seen"].push(file);\n  return handle;\n};`,
      1,
    ],
    // 실행 순서로는 그 분기가 던지고 끝나도 글의 차례로 본다: 맞는 모양은 첫 await 전에 모두 잡기 하나다.
    "a read after an await in a branch that throws": [
      `const double = async (file) => {\n  if (file === "x") {\n    await real.open(file);\n    throw new Error("x");\n  }\n  state.seen.push(file);\n  return real.open(file);\n};`,
      1,
    ],
    "a read in a loop that awaits": [
      `const double = async (files) => {\n  for (const file of files) {\n    state.seen.push(file);\n    await real.open(file);\n  }\n};`,
      1,
    ],
    "a read after for await": [
      `const double = async (files) => {\n  for await (const file of files) void file;\n  return state.fails;\n};`,
      1,
    ],
    "a close callback": [
      `const double = (server, done) => server.close((error) => done(state.fails ?? error));`,
      1,
    ],
    "a then callback": [
      `const double = (file) => real.open(file).then((handle) => {\n  state.seen.push(file);\n  return handle;\n});`,
      1,
    ],
    "a Promise executor": [
      `const double = (file) => new Promise((resolve) => {\n  state.release = resolve;\n});`,
      1,
    ],
    "an array callback": [
      `const double = (files) => files.filter((file) => state.seen.includes(file));`,
      1,
    ],
    "an alias of the state": [
      `const kept = state;\n  const double = async (file) => {\n  const handle = await real.open(file);\n  kept.seen.push(file);\n  return handle;\n};`,
      1,
    ],
    "an alias assigned later": [
      `let kept;\n  kept = state;\n  const double = async (file) => {\n  const handle = await real.open(file);\n  kept.seen.push(file);\n  return handle;\n};`,
      1,
    ],
    "an alias taken inside the double": [
      `const double = async (file) => {\n  let kept;\n  kept = state;\n  const handle = await real.open(file);\n  kept.seen.push(file);\n  return handle;\n};`,
      1,
    ],
    "a helper called after an await": [
      `const fault = () => state.fails;\n  const double = async (file) => {\n  const handle = await real.open(file);\n  if (fault()) throw new Error("x");\n  return handle;\n};`,
      1,
    ],
    "a helper defined and called after an await": [
      `const double = async (file) => {\n  const handle = await real.open(file);\n  const later = () => state.seen.push(file);\n  later();\n  return handle;\n};`,
      1,
    ],
    "a helper passed by name as a callback": [
      `const record = (handle) => {\n    state.seen.push(handle);\n    return handle;\n  };\n  const double = (file) => real.open(file).then(record);`,
      1,
    ],
    "a callback wrapped in vi.fn": [
      `const double = (file) => real.open(file).then(vi.fn((handle) => {\n  state.seen.push(handle);\n  return handle;\n}));`,
      1,
    ],
    "a named vi.fn passed as a callback": [
      `const record = vi.fn((handle) => state.seen.push(handle));\n  const double = (file) => real.open(file).then(record);`,
      1,
    ],
    // 아는 모양만 통과한다: 아래는 모두 짚는다.
    "a read inside the awaited call": [
      `const double = async (file) => {\n  const handle = await real.open(state.seen.at(-1) ?? file);\n  return handle;\n};`,
      1,
    ],
    "a double returned by a double": [
      `const double = (file) => {\n  const handle = { read: async () => {\n    state.seen.push(file);\n    return real.readFile(file);\n  } };\n  return handle;\n};`,
      1,
    ],
    "a double wrapped in vi.fn": [
      `const double = vi.fn(async (file) => {\n  const { seen } = state;\n  const handle = await real.open(file);\n  seen.push(file);\n  return handle;\n});`,
      1,
    ],
    "a double given to mockImplementation": [
      `const double = vi.fn().mockImplementation(async (file) => {\n  const { fails } = state;\n  await real.open(file);\n  if (fails) throw fails;\n});`,
      1,
    ],
    "an inner function a maker returns, reading after its await": [
      `const wrap = (call) => async (...args) => {\n  const result = await call(...args);\n  if (state.fails) throw state.fails;\n  return result;\n};\n  const double = wrap(real.open);`,
      2,
    ],
    // 만드는 함수를 대역 안에서 부르면(결과를 건네지 않음) 그 안쪽 함수는 대역이 아니다.
    "an inner function a maker returns inside a double": [
      `const wrap = (call) => async (...args) => {\n  const { fails } = state;\n  const result = await call(...args);\n  if (fails) throw fails;\n  return result;\n};\n  const double = async (file) => wrap(real.open)(file);`,
      1,
    ],
    "a method of an object passed as an argument": [
      `const double = () => new Proxy({}, { get() {\n  const { fails } = state;\n  return fails;\n} });`,
      1,
    ],
    "a method of a named object passed as an argument": [
      `const sink = { write(chunk) {\n  state.seen.push(chunk);\n} };\n  const double = () => new Proxy({}, sink);`,
      1,
    ],
    "a helper called before the first await": [
      `const fault = () => state.fails;\n  const double = async (file) => {\n  const failure = fault();\n  const handle = await real.open(file);\n  if (failure) throw failure;\n  return handle;\n};`,
      1,
    ],
    "an alias of a helper": [
      `const fault = () => state.fails;\n  const later = fault;\n  const double = async (file) => {\n  await real.open(file);\n  return later();\n};`,
      1,
    ],
    "a helper in an object property": [
      `const helpers = { fault: () => state.fails };\n  const double = async (file) => {\n  await real.open(file);\n  return helpers.fault();\n};`,
      1,
    ],
    "a class method another method calls": [
      `class Server {\n  async close() {\n    await work();\n    return this.check();\n  }\n  check() {\n    return state.fails;\n  }\n}\n  const double = () => new Server();`,
      1,
    ],
    "a helper wrapped in vi.fn": [
      `const fault = vi.fn(() => state.fails);\n  const double = async (file) => {\n  await real.open(file);\n  return fault();\n};`,
      1,
    ],
    "the state handed on as a value": [
      `const pick = (source) => () => source.fails;\n  const double = async (file) => {\n  const fail = pick(state);\n  await real.open(file);\n  return fail();\n};`,
      1,
    ],
    "a generator double": [
      `const double = async function* (folder) {\n  const { seen } = state;\n  seen.push(folder);\n  yield folder;\n};`,
      1,
    ],
  };
  for (const [shape, [double, count]] of Object.entries(late))
    for (const place of testPlaces)
      await reportedAs(
        mocked(double),
        place,
        hoistedRules,
        times(count, diagnostic("tests/hoisted-state-at-call", "late")),
        `${place}: ${shape}`
      );
  const fs = `vi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal();\n`;
  const otherState = {
    "a destructured hoisted declaration": [
      `import { vi } from "vitest";\nconst { faults } = vi.hoisted(() => ({ faults: { open: undefined } }));\n${fs}  const open = async (file) => {\n    const handle = await real.open(file);\n    if (faults.open) throw faults.open;\n    return handle;\n  };\n  return { ...real, open };\n});\n`,
      2,
    ],
    "a module let binding": [
      `import { vi } from "vitest";\nlet race;\n${fs}  const rename = async (from, to) => {\n    await real.rename(from, to);\n    await race?.afterRename?.(from, to);\n  };\n  return { ...real, rename };\n});\n`,
      1,
    ],
    "a module let container": [
      `import { vi } from "vitest";\nlet faults = { open: undefined };\n${fs}  const open = async (file) => {\n    const handle = await real.open(file);\n    if (faults.open) throw faults.open;\n    return handle;\n  };\n  return { ...real, open };\n});\n`,
      2,
    ],
    "a module const container": [
      `import { vi } from "vitest";\nconst faults = { open: undefined };\n${fs}  const open = async (file) => {\n    const handle = await real.open(file);\n    if (faults.open) throw faults.open;\n    return handle;\n  };\n  return { ...real, open };\n});\n`,
      2,
    ],
    "a module mock function": [
      `import { vi } from "vitest";\nconst hook = vi.fn();\n${fs}  const open = async (file) => {\n    const handle = await real.open(file);\n    hook(file);\n    return handle;\n  };\n  return { ...real, open };\n});\n`,
      1,
    ],
    "a helper at module scope": [
      `import { vi } from "vitest";\nconst state = vi.hoisted(() => ({ fails: undefined }));\nfunction fault() {\n  return state.fails;\n}\n${fs}  const open = async (file) => {\n    const handle = await real.open(file);\n    if (fault()) throw new Error("x");\n    return handle;\n  };\n  return { ...real, open };\n});\n`,
      1,
    ],
    // 모듈 범위 도움이 자기 안에서 await 뒤나 콜백에서 칸을 읽으면, 대역이 첫 await 전에 불러도 늦다.
    "a module helper reading after its own await": [
      `import { vi } from "vitest";\nconst state = vi.hoisted(() => ({ seen: [] }));\nasync function record(file) {\n  await work();\n  state.seen.push(file);\n}\n${fs}  const open = async (file) => {\n    await record(file);\n    return real.open(file);\n  };\n  return { ...real, open };\n});\n`,
      1,
    ],
    "a module helper reading in its own callback": [
      `import { vi } from "vitest";\nconst state = vi.hoisted(() => ({ fails: undefined }));\nfunction closeWith(server, done) {\n  server.close((error) => done(state.fails ?? error));\n}\n${fs}  const createServer = (...args) => {\n    const server = real.createServer(...args);\n    return { close: (done) => closeWith(server, done) };\n  };\n  return { ...real, createServer };\n});\n`,
      1,
    ],
    "a named callback inside a module helper": [
      `import { vi } from "vitest";\nconst state = vi.hoisted(() => ({ fails: undefined }));\nfunction closeWith(server, done) {\n  const onClose = (error) => done(state.fails ?? error);\n  server.close(onClose);\n}\n${fs}  const createServer = (...args) => {\n    const server = real.createServer(...args);\n    return { close: (done) => closeWith(server, done) };\n  };\n  return { ...real, createServer };\n});\n`,
      1,
    ],
    "a local function called after a module helper's await": [
      `import { vi } from "vitest";\nconst state = vi.hoisted(() => ({ seen: [] }));\nasync function record(file) {\n  const push = () => state.seen.push(file);\n  await work();\n  push();\n}\n${fs}  const open = async (file) => {\n    await record(file);\n    return real.open(file);\n  };\n  return { ...real, open };\n});\n`,
      1,
    ],
    "a module function the factory returns": [
      `${hoistedHead}async function open(file) {\n  await work();\n  state.seen.push(file);\n}\nvi.mock("node:fs/promises", () => open);\n`,
      1,
    ],
    "a module function in the returned object": [
      `${hoistedHead}async function open(file) {\n  await work();\n  state.seen.push(file);\n}\nvi.mock("node:fs/promises", async (importOriginal) => ({ ...(await importOriginal()), open }));\n`,
      1,
    ],
    "a module function returned through another variable": [
      `${hoistedHead}async function open(file) {\n  await work();\n  state.seen.push(file);\n}\nvi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal();\n  const doubled = open;\n  return { ...real, open: doubled };\n});\n`,
      1,
    ],
    "a factory declared outside the call": [
      `${hoistedHead}const factory = async (importOriginal) => {\n  const real = await importOriginal();\n  return { ...real, open: async (file) => {\n    await real.open(file);\n    state.seen.push(file);\n  } };\n};\nvi.mock("node:fs/promises", factory);\n`,
      1,
      "factory",
    ],
    "a module helper reached through a module function": [
      `${hoistedHead}async function helper(file) {\n  await work();\n  state.seen.push(file);\n}\nasync function open(file) {\n  return helper(file);\n}\nvi.mock("node:fs/promises", () => ({ open }));\n`,
      1,
    ],
    "a module alias of a module function": [
      `${hoistedHead}async function open(file) {\n  await work();\n  state.seen.push(file);\n}\nconst impl = open;\nvi.mock("node:fs/promises", () => ({ open: impl }));\n`,
      1,
    ],
    "vi.doMock": [
      `${hoistedHead}vi.doMock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal();\n  const open = async (file) => {\n    const handle = await real.open(file);\n    state.seen.push(file);\n    return handle;\n  };\n  return { ...real, open };\n});\n`,
      1,
    ],
  };
  for (const [shape, [code, count, kind = "late"]] of Object.entries(
    otherState
  ))
    for (const place of testPlaces)
      await reportedAs(
        code,
        place,
        hoistedRules,
        times(count, diagnostic("tests/hoisted-state-at-call", kind)),
        `${place}: ${shape}`
      );
  const supportHead = `export const faults = { fails: undefined };\n`;
  const supportCases = {
    "a double an exported maker hands over, reading after its await": [
      `${supportHead}export function lateDouble(real) {\n  return {\n    ...real,\n    open: async (file) => {\n      const handle = await real.open(file);\n      if (faults.fails) throw faults.fails;\n      return handle;\n    },\n  };\n}\n`,
      2,
    ],
    "a double an exported maker hands over, taking first": [
      `${supportHead}export function takingDouble(real) {\n  return {\n    ...real,\n    open: async (file) => {\n      const { fails } = faults;\n      const handle = await real.open(file);\n      if (fails) throw fails;\n      return handle;\n    },\n  };\n}\n`,
      0,
    ],
    "a callback an exported function registers": [
      `${supportHead}export function watching(emitter) {\n  emitter.on("close", () => {\n    if (faults.fails) throw faults.fails;\n  });\n}\n`,
      2,
    ],
    "an exported helper the tests call": [
      `${supportHead}export function failWith(error) {\n  faults.fails = error;\n}\n`,
      0,
    ],
    "a factory handing its work to an imported maker": [
      `import { vi } from "vitest";\nvi.mock("node:fs/promises", async (importOriginal) => (await import("./lint-sample-shared.ts")).lateDouble(await importOriginal()));\n`,
      0,
    ],
  };
  for (const place of testPlaces)
    for (const [shape, [code, count]] of Object.entries(supportCases))
      await reportedAs(
        code,
        place,
        hoistedRules,
        times(count, diagnostic("tests/hoisted-state-at-call", "late")),
        `${place}: ${shape}`
      );
  for (const place of testPlaces) {
    const head = `import { vi } from "vitest";\n`;
    const kitHere = (body: string) =>
      `${head}const faults = vi.hoisted(() => ({ fails: undefined }));\nconst kit = { ${body} };\nvi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal();\n  return {\n    ...real,\n    open: async (file) => {\n      const { current } = kit;\n      const handle = await real.open(file);\n      if (current()) throw new Error("failed");\n      return handle;\n    },\n  };\n});\n`;
    await reportedAs(
      kitHere("current: () => faults.fails"),
      place,
      hoistedRules,
      times(1, diagnostic("tests/hoisted-state-at-call", "late")),
      `${place}: a kit's function in the same file`
    );
    assert.deepEqual(
      await lint(kitHere("current: () => undefined"), place, hoistedRules),
      [],
      `${place}: a kit's function that reads no state`
    );
  }
  const hoistedLocal = `import { vi } from "vitest";\nconst queries = vi.hoisted(() => {\n  let held = false;\n  return {\n    hold: () => {\n      held = true;\n    },\n    query: async () => {\n      if (!held) return;\n      held = false;\n    },\n  };\n});\nvi.mock("m", async () => ({ run: async () => {\n  const { query } = queries;\n  await query();\n} }));\n`;
  for (const place of testPlaces)
    await reportedAs(
      hoistedLocal,
      place,
      hoistedRules,
      times(3, diagnostic("tests/hoisted-state-at-call", "late")),
      `${place}: hoisted locals read in its functions`
    );
  const wrapped = {
    "a container under as": `import { vi } from "vitest";\nconst made = [] as string[];\n${fs}  const mkdtemp = async (prefix: string) => {\n    const folder = await real.mkdtemp(prefix);\n    made.push(folder);\n    return folder;\n  };\n  return { ...real, mkdtemp };\n});\n`,
    "an awaited hoisted value": `import { vi } from "vitest";\nconst state = await vi.hoisted(async () => ({ made: [] as string[] }));\n${fs}  const mkdtemp = async (prefix: string) => {\n    const folder = await real.mkdtemp(prefix);\n    state.made.push(folder);\n    return folder;\n  };\n  return { ...real, mkdtemp };\n});\n`,
  };
  for (const [shape, code] of Object.entries(wrapped))
    for (const place of testPlaces.filter((each) => each.endsWith(".ts")))
      await reportedAs(
        code,
        place,
        hoistedRules,
        times(1, diagnostic("tests/hoisted-state-at-call", "late")),
        `${place}: ${shape}`
      );
});

test("the look that beforeCall makes is judged as the body of the double it makes", async () => {
  const shared = `const { beforeCall } = await import("@babojubot/contracts/testing");\n  `;
  const other = `const { beforeCall } = await import("./own-doubles.ts");\n  `;
  const seen = `([file]) => {\n    state.seen.push(file);\n  }`;
  /** @satisfies {Record<string, [string, number]>} */
  const looks: Record<string, [double: string, count: number]> = {
    "state taken when it is called": [
      `${shared}const double = beforeCall(real.open, ${seen});`,
      0,
    ],
    "a look handed over in place": [
      `${shared}const double = { open: beforeCall(real.open, ${seen}) };`,
      0,
    ],
    "state read by work the look leaves behind": [
      `${shared}const double = beforeCall(real.open, ([file]) => {\n    queueMicrotask(() => {\n      state.seen.push(file);\n    });\n  });`,
      1,
    ],
    "state read after an await": [
      `${shared}const double = beforeCall(real.open, async ([file]) => {\n    await real.open(file);\n    state.seen.push(file);\n  });`,
      1,
    ],
    "state read by the function put in the real one's place": [
      `${shared}const double = beforeCall(async (file) => {\n    await real.open(file);\n    state.seen.push(file);\n  }, () => undefined);`,
      1,
    ],
    "a function of another file with the same name": [
      `${other}const double = beforeCall(real.open, ${seen});`,
      1,
    ],
  };
  for (const [shape, [double, count]] of Object.entries(looks))
    for (const place of testPlaces)
      await reportedAs(
        mocked(double),
        place,
        hoistedRules,
        times(count, diagnostic("tests/hoisted-state-at-call", "late")),
        `${place}: ${shape}`
      );
});

test("what a Proxy does when it is called is judged as the body of the double, and its other traps are not", async () => {
  const taking = `async (target, receiver, args) => {\n    const { seen } = state;\n    const handle = await Reflect.apply(target, receiver, args);\n    seen.push(handle);\n    return handle;\n  }`;
  const late = `async (target, receiver, args) => {\n    const handle = await Reflect.apply(target, receiver, args);\n    state.seen.push(handle);\n    return handle;\n  }`;
  /** @satisfies {Record<string, [string, number]>} */
  const proxies: Record<string, [double: string, count: number]> = {
    "state taken before the first await": [
      `const double = new Proxy(real.open, { apply: ${taking} });`,
      0,
    ],
    "state read by a method": [
      `const double = new Proxy(real.open, { apply(target, receiver, args) {\n    state.seen.push(args[0]);\n    return Reflect.apply(target, receiver, args);\n  } });`,
      0,
    ],
    "a function given by name": [
      `const opening = ${taking};\n  const double = new Proxy(real.open, { apply: opening });`,
      0,
    ],
    "a maker's Proxy": [
      `const wrap = (call) => new Proxy(call, { apply: ${taking} });\n  const double = wrap(real.open);`,
      0,
    ],
    "state read after an await": [
      `const double = new Proxy(real.open, { apply: ${late} });`,
      1,
    ],
    "state read after an await by a function given by name": [
      `const opening = ${late};\n  const double = new Proxy(real.open, { apply: opening });`,
      1,
    ],
    "state read by work the call leaves behind": [
      `const double = new Proxy(real.open, { apply(target, receiver, args) {\n    queueMicrotask(() => {\n      state.seen.push(args[0]);\n    });\n    return Reflect.apply(target, receiver, args);\n  } });`,
      1,
    ],
    "state read by another trap beside it": [
      `const double = new Proxy(real.open, { apply: ${taking}, get() {\n    return state.fails;\n  } });`,
      1,
    ],
    "a function under another trap's name": [
      `const double = new Proxy(real.open, { apply: ${taking}, construct: { apply: ${taking} } });`,
      1,
    ],
    "a target that has an apply": [
      `const double = new Proxy({ apply: ${taking} }, {});`,
      1,
    ],
    "another Proxy than the global one": [
      `const { Proxy } = await import("./own-proxy.ts");\n  const double = new Proxy(real.open, { apply: ${taking} });`,
      1,
    ],
  };
  for (const [shape, [double, count]] of Object.entries(proxies))
    for (const place of testPlaces)
      await reportedAs(
        mocked(double),
        place,
        hoistedRules,
        times(count, diagnostic("tests/hoisted-state-at-call", "late")),
        `${place}: ${shape}`
      );
});

test("a module double may take the state the tests swap before its first await and use only what it took", async () => {
  const allowed = {
    "taking before the first await": `const double = async (file) => {\n  const { seen, fails } = state;\n  const handle = await real.open(file);\n  seen.push(file);\n  if (fails) throw fails;\n  return handle;\n};`,
    "a synchronous double": `const double = (file) => {\n  state.seen.push(file);\n  if (state.fails) throw state.fails;\n  return real.open(file);\n};`,
    "a callback that uses what was taken": `const double = (server, done) => {\n  const failure = state.fails;\n  return server.close((error) => done(failure ?? error));\n};`,
    "Promise.withResolvers instead of an executor": `const double = (file) => {\n  const { promise, resolve } = Promise.withResolvers();\n  state.release = resolve;\n  return promise.then(() => real.open(file));\n};`,
    // 만드는 함수가 돌려준 안쪽 함수가 첫 await 전에 잡는 모양은 공용 `swapAfter`·`failingNet`과 같다.
    "an inner function a maker returns, taking first": `const wrap = (call) => async (...args) => {\n  const { fails } = state;\n  const result = await call(...args);\n  if (fails) throw fails;\n  return result;\n};\n  const double = wrap(real.open);`,
    "a method of a class the factory hands over": `class Server {\n  close(done) {\n    const failure = state.fails;\n    return done(failure);\n  }\n}\n  const double = () => new Server();`,
  };
  for (const [shape, double] of Object.entries(allowed))
    for (const place of testPlaces)
      assert.deepEqual(
        await lint(mocked(double), place, hoistedRules),
        [],
        `${place}: ${shape}`
      );
  // 시험 본문·hook은 대역이 아니다(본문의 늦은 일은 본문이 기다린다).
  const outside = `${hoistedHead}afterEach(async () => {\n  await settle();\n  state.seen = [];\n});\nit("reads", async () => {\n  await work();\n  expect(state.seen).toEqual([]);\n});\n`;
  // 건네는 const 객체의 속성에 담은 대역(`watched[name] = 대역`)과, 모듈 범위 함수를 factory가 돌려주는 객체에 넣은 대역.
  const handedOverShapes = [
    `${hoistedHead}vi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal();\n  const watched = {};\n  for (const name of ["open", "stat"])\n    watched[name] = async (file) => {\n      const { seen } = state;\n      const result = await real[name](file);\n      seen.push(file);\n      return result;\n    };\n  return { ...real, ...watched };\n});\n`,
    `${hoistedHead}async function open(file) {\n  const { seen } = state;\n  await work();\n  seen.push(file);\n}\nvi.mock("node:fs/promises", async (importOriginal) => ({ ...(await importOriginal()), open }));\n`,
  ];
  for (const place of testPlaces)
    for (const code of handedOverShapes)
      assert.deepEqual(
        await lint(code, place, hoistedRules),
        [],
        `${place}: ${code}`
      );
  const hoistedForTests = `import { vi } from "vitest";\nconst counter = vi.hoisted(() => {\n  let count = 0;\n  count += 1;\n  return { next: () => ++count };\n});\nvi.mock("m", async () => ({ run: () => 1 }));\nit("counts", () => {\n  expect(counter.next()).toBe(2);\n});\n`;
  for (const place of testPlaces)
    assert.deepEqual(
      await lint(hoistedForTests, place, hoistedRules),
      [],
      `${place}: hoisted locals used only by tests`
    );
  // 바인딩을 바꿔 끼우는 let 칸은 쓸 멤버를 지역 값으로 잡으면 그것을 잡은 것이다. 바뀔 수 있는 값을 통째로 지역 별칭으로 담는 것은
  // 같은 값이라(제자리에서 바뀌면 늦은 읽기가 다음 시험 값을 본다) 걸린다.
  const takenLet = `import { vi } from "vitest";\nlet race;\nvi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal();\n  const rename = async (from, to) => {\n    const afterRename = race?.afterRename;\n    await real.rename(from, to);\n    await afterRename?.(from, to);\n  };\n  return { ...real, rename };\n});\n`;
  const aliasedContainer = mocked(
    `const double = async (file) => {\n  const kept = state;\n  const handle = await real.open(file);\n  kept.seen.push(file);\n  return handle;\n};`
  );
  for (const place of testPlaces) {
    assert.deepEqual(
      await lint(takenLet, place, hoistedRules),
      [],
      `${place}: a let taken as a local value`
    );
    await reportedAs(
      aliasedContainer,
      place,
      hoistedRules,
      times(1, diagnostic("tests/hoisted-state-at-call", "late")),
      `${place}: a container aliased inside the double`
    );
  }
  const helperInBody = `import { vi } from "vitest";\nconst state = vi.hoisted(() => ({ seen: [] }));\nasync function record(file) {\n  await work();\n  state.seen.push(file);\n}\nvi.mock("node:fs/promises", async (importOriginal) => ({ ...(await importOriginal()) }));\nit("records", async () => {\n  await record("a");\n});\n`;
  for (const place of testPlaces)
    assert.deepEqual(
      await lint(helperInBody, place, hoistedRules),
      [],
      `${place}: a late helper called only from a test body`
    );
  // 모듈 범위의 const 값(그릇이 아닌 것: 글자·함수)은 시험이 바꿔 끼우지 않는다.
  const constants = `import { vi } from "vitest";\nconst prefix = "babojubot-";\nconst label = (file) => prefix + file;\nvi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal();\n  const open = async (file) => {\n    const handle = await real.open(file);\n    return label(prefix + file) ? handle : handle;\n  };\n  return { ...real, open };\n});\n`;
  for (const place of testPlaces)
    assert.deepEqual(
      await lint(constants, place, hoistedRules),
      [],
      `${place}: constants`
    );
  const local = mocked(
    `const double = async (file) => {\n  const state = { seen: [] };\n  await real.open(file);\n  state.seen.push(file);\n};`
  );
  for (const place of testPlaces)
    for (const code of [outside, local])
      assert.deepEqual(
        await lint(code, place, hoistedRules),
        [],
        `${place}: ${code}`
      );
});

const promiseRules = [
  "@typescript-eslint/no-floating-promises",
  "@typescript-eslint/no-misused-promises",
];

// 타입 정보는 TypeScript 프로젝트에 든 파일에만 생기므로 있는 시험 파일 자리를 빌린다.
const promisePlaces = Object.freeze([
  "apps/server/test/main.test.ts",
  "apps/web/src/live-refresh.test.ts",
  "packages/runtime/src/providers/process.test.ts",
  "packages/db/src/client.test.ts",
  "apps/web/e2e/home.spec.ts",
  "apps/web/e2e/support/organization.ts",
]);
const isE2E = (place: string) => place.startsWith("apps/web/e2e/");
const promiseHead = (place: string) =>
  `import { expect } from "${isE2E(place) ? "@playwright/test" : "vitest"}";\nimport http from "node:http";\ndeclare const reply: Promise<number>;\ndeclare function work(): Promise<void>;\nexport {};\n`;

test("tests may not leave a promise unawaited, drop it with void, or hand an async function to a callback that ignores its result", async () => {
  const found = {
    "an unawaited resolves assertion": [
      `expect(reply).resolves.toBe(1);\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    "an unawaited rejects assertion": [
      `expect(reply).rejects.toThrow("x");\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    "an unawaited poll": [
      `expect.poll(() => 1).toBe(1);\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    "background work left running": [
      `work();\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    "a then without a failure handler": [
      `reply.then((value) => value + 1);\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    "work dropped with void": [
      `void work();\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    "an assertion dropped with void": [
      `void expect(reply).resolves.toBe(1);\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    "an async request handler": [
      `http.createServer(async (_req, res) => {\n  await work();\n  res.end();\n});\n`,
      diagnostic(
        "@typescript-eslint/no-misused-promises",
        "voidReturnArgument"
      ),
    ],
    "an async listener": [
      `process.once("beforeExit", async () => {\n  await work();\n});\n`,
      diagnostic(
        "@typescript-eslint/no-misused-promises",
        "voidReturnArgument"
      ),
    ],
  };
  for (const [shape, [code, id]] of Object.entries(found))
    for (const place of promisePlaces) {
      await reportedAs(
        promiseHead(place) + code,
        place,
        promiseRules,
        [id],
        `${place}: ${shape}`
      );
    }
  for (const place of promisePlaces.filter(isE2E))
    for (const code of [
      `expect(status).toHaveText("저장됨");\n`,
      `expect(status).not.toBeVisible();\n`,
      `void expect(status).toBeChecked();\n`,
    ]) {
      await reportedAs(
        promiseHead(place) + e2eOnly + code,
        place,
        promiseRules,
        [diagnostic("@typescript-eslint/no-floating-promises", "floating")],
        `${place}: ${code}`
      );
    }
});

// 획득은 Promise가 아니어서 그냥 기다리면 바로 지나간다. 그 끝은 소유자의 기다림만 본다.
test("test code may not await an owner's acquisition except through the owner", async () => {
  const rules = ["@typescript-eslint/await-thenable"];
  const head = `import { testFolders } from "@babojubot/process/testing";\nconst owner = testFolders({ tier: "quick" });\nconst started = owner.acquire(async () => "up", "ends by itself", "a start");\n`;
  for (const place of onDiskTypeScript) {
    for (const [code, kind] of [
      [`await started;\n`, "await"],
      [`await Promise.all([started]);\n`, "invalidPromiseAggregatorInput"],
      [`await Promise.race([started]);\n`, "invalidPromiseAggregatorInput"],
    ])
      await reportedAs(
        head + code,
        place,
        rules,
        [diagnostic("@typescript-eslint/await-thenable", kind)],
        `${place}: ${code}`
      );
    assert.deepEqual(
      await idsOf(
        `${head}await Promise.all([owner.within(started, "STARTED")]);\n`,
        place,
        rules
      ),
      [],
      place
    );
  }
});

test("tests may await, return, collect or later await a promise and hand failures of a fake server back to its caller", async () => {
  const allowed = [
    `await expect(reply).resolves.toBe(1);\nawait expect.poll(() => 1).toBe(1);\nawait work();\n`,
    `export function started() {\n  return work();\n}\nexport const arrow = () => work();\n`,
    `await Promise.all([work(), work()]);\n`,
    `const later = work();\nawait reply;\nawait later;\n`,
    `import { awaitedLater } from "@babojubot/process/test-cleanup";\nconst exited = awaitedLater(work());\nawait exited;\n`,
    `reply.then(\n  (value) => value,\n  (error: unknown) => {\n    throw error;\n  }\n);\n`,
    `import { answering } from "@babojubot/runtime/testing";\nhttp.createServer(\n  answering(async (_req, res) => {\n    await work();\n    res.end();\n  })\n);\n`,
  ];
  for (const code of allowed)
    for (const place of promisePlaces)
      assert.deepEqual(
        await lint(promiseHead(place) + code, place, promiseRules),
        [],
        `${place}: ${code}`
      );
  for (const place of promisePlaces.filter(isE2E))
    assert.deepEqual(
      await lint(
        promiseHead(place) +
          e2eOnly +
          `await expect(status).toHaveText("저장됨");\nawait expect(status).not.toBeVisible();\n`,
        place,
        promiseRules
      ),
      [],
      place
    );
});
const handlerRules = ["tests/no-dropped-handler-errors"];
const droppedHead = `declare const p: Promise<number>;\ndeclare const failures: unknown[];\nexport {};\n`;

test("tests may not end a rejection handler normally without looking at the error it got", async () => {
  const found = {
    "an empty catch": `p.catch(() => {});\n`,
    "an empty catch dropped with void": `void p.catch(() => {});\n`,
    "a catch returning undefined": `p.catch(() => undefined);\n`,
    "a catch returning a fixed value": `p.catch(() => false);\n`,
    "a catch that only returns": `p.catch(function () {\n  return;\n});\n`,
    "a catch ignoring its error": `p.catch((_error) => {});\n`,
    "an optional catch": `p?.catch(() => {});\n`,
    "an empty failure handler of then": `p.then(undefined, () => {});\n`,
    "then with both handlers dropping": `p.then(\n  () => 1,\n  () => void 0\n);\n`,
    "a named empty function": `const ignore = () => {};\np.catch(ignore);\n`,
    "a declared empty function": `function ignore() {}\np.catch(ignore);\n`,
    "a catch on a promise another function keeps": `export function keep(q: Promise<number>) {\n  q.catch(() => {});\n  failures.push(q);\n}\n`,
    "a catch on a promise only an inner function returns": `export function keep(q: Promise<number>) {\n  q.catch(() => {});\n  return () => {\n    return q;\n  };\n}\n`,
    "a used catch returning undefined": `export const value = await p.catch(() => undefined);\n`,
    "a catch turning every rejection into a value": `export const value = await p.catch(() => "aborted");\n`,
    "a caught value kept in a variable that is read": `const settled = p.catch(() => 0);\nexport const value = await settled;\n`,
    "a catch calling something without the error": `declare function look(): void;\nawait p.catch(() => {\n  look();\n});\n`,
    "a catch that only logs the error": `p.catch((error: unknown) => {\n  console.warn(error);\n});\n`,
    "a catch that logs the error and returns a value": `export const value = await p.catch((error: unknown) => {\n  console.warn(error);\n  return 0;\n});\n`,
    "an empty catch clause": `export async function read() {\n  try {\n    await p;\n  } catch {}\n}\n`,
    "a catch clause calling something without the error": `declare function look(): void;\nexport async function read() {\n  try {\n    await p;\n  } catch (error) {\n    look();\n  }\n}\n`,
    "a catch clause returning a value": `export async function read() {\n  try {\n    return await p;\n  } catch {\n    return 0;\n  }\n}\n`,
    // 받은 오류를 조건으로만 묻고 다시 던지지 않으면 어느 길이든 정상으로 끝나, 물은 종류 밖의 거절도 이행이 된다.
    "a catch that asks the kind and returns": `declare function missing(error: unknown): boolean;\np.catch((error: unknown) => {\n  if (missing(error)) return;\n});\n`,
    "a catch that turns each kind into a value": `declare function missing(error: unknown): boolean;\nexport const value = await p.catch((error: unknown) => (missing(error) ? "missing" : "other"));\n`,
    "a catch clause that asks the kind and returns": `declare function missing(error: unknown): boolean;\nexport async function read() {\n  try {\n    return await p;\n  } catch (error) {\n    if (missing(error)) return 0;\n    return 1;\n  }\n}\n`,
    // console에 남기는 글 안에서 다른 호출로 읽어도 로그로만 남긴 것이다.
    "a catch that logs the error through a call": `declare function codeOf(error: unknown): string;\np.catch((error: unknown) => {\n  console.warn(\`failed: \${codeOf(error)}\`);\n});\n`,
    // 오류를 통째로 받지 않고 구조 분해로 받으면 받은 오류를 다시 던지지 못해, 꺼낸 칸 밖의 거절이 정상으로 끝난다.
    "a catch clause taking the error apart": `export async function read() {\n  try {\n    await p;\n  } catch ({ code }) {\n    if (code === "ENOENT") return;\n  }\n}\n`,
    "a catch taking the error apart": `export const value = await p.catch(({ code }: { code?: string }) => code);\n`,
    "a catch clause taking the error apart and throwing anew": `export async function read() {\n  try {\n    await p;\n  } catch ({ code }) {\n    if (code === "ENOENT") return;\n    throw new Error(String(code));\n  }\n}\n`,
  };
  for (const [shape, code] of Object.entries(found))
    for (const place of testPlaces)
      await reportedAs(
        droppedHead + code,
        place,
        droppedRules,
        [diagnostic("tests/no-dropped-rejection", "dropped")],
        `${place}: ${shape}`
      );
});

// Playwright의 `behavior: "ignoreErrors"`는 떼어 낸 route 처리기가 그 뒤 낸 오류를 Playwright가 버리게 한다.
test("an E2E may not have Playwright drop the errors of the handlers it takes off", async () => {
  const found = {
    "a page dropping handler errors": `await page.unrouteAll({ behavior: "ignoreErrors" });\n`,
    "a context dropping handler errors": `await context.unrouteAll({ behavior: "ignoreErrors" });\n`,
    "another tab dropping handler errors": `await other.unrouteAll({ behavior: "ignoreErrors" });\n`,
    "a quoted option name": `await page.unrouteAll({ "behavior": "ignoreErrors" });\n`,
    "a bracket call": `await page["unrouteAll"]({ behavior: "ignoreErrors" });\n`,
    "listeners taken off dropping their errors": `await page.removeAllListeners("request", { behavior: "ignoreErrors" });\n`,
    "a behavior from a variable": `declare const behavior: "wait" | "ignoreErrors";\nawait page.unrouteAll({ behavior });\n`,
    "options from a variable": `const options = { behavior: "wait" } as const;\nawait page.unrouteAll(options);\n`,
    "spread options": `const options = { behavior: "wait" } as const;\nawait page.unrouteAll({ ...options });\n`,
    "a computed option name": `declare const key: "behavior";\nawait page.unrouteAll({ [key]: "wait" });\n`,
  };
  for (const [shape, code] of Object.entries(found))
    for (const place of e2ePlaces)
      await reportedAs(
        e2eHead + code,
        place,
        handlerRules,
        [diagnostic("tests/no-dropped-handler-errors", "handlerErrorsDropped")],
        `${place}: ${shape}`
      );
  const allowed = [
    `await page.unroute("**/api/**");\n`,
    `await page.removeAllListeners("request", { "behavior": "default" });\n`,
    `declare const fake: { unrouteAll(options: { behavior: string }): Promise<void> };\nawait fake.unrouteAll({ behavior: "ignoreErrors" });\n`,
  ];
  for (const code of allowed)
    for (const place of e2ePlaces)
      assert.deepEqual(
        await idsOf(e2eHead + code, place, handlerRules),
        [],
        `${place}: ${code}`
      );
});

// 그 page에 공용 fixture가 건 route까지 함께 떼인다. 소유자의 정리만 page의 route를 모두 뗀다.
test("only the route owner's cleanup detaches every route of a page", async () => {
  const found = {
    "a page's routes waited for": `await page.unrouteAll({ behavior: "wait" });\n`,
    "a page's routes without options": `await page.unrouteAll();\n`,
    "a context's routes": `await context.unrouteAll({ "behavior": "default" });\n`,
    "another tab's routes": `await other.unrouteAll({ behavior: "wait" });\n`,
    "a bracket call": `await page["unrouteAll"]();\n`,
  };
  const owner = "apps/web/e2e/support/route-work.ts";
  for (const [shape, code] of Object.entries(found)) {
    for (const place of e2ePlaces)
      await reportedAs(
        e2eHead + code,
        place,
        handlerRules,
        [diagnostic("tests/no-dropped-handler-errors", "everyRouteDetached")],
        `${place}: ${shape}`
      );
    await reportedAs(e2eHead + code, owner, handlerRules, [], shape);
  }
  await reportedAs(
    e2eHead + `await page.unrouteAll({ behavior: "ignoreErrors" });\n`,
    owner,
    handlerRules,
    [diagnostic("tests/no-dropped-handler-errors", "handlerErrorsDropped")]
  );
  const fake = `declare const fake: { unrouteAll(): Promise<void> };\nawait fake.unrouteAll();\n`;
  for (const place of e2ePlaces)
    await reportedAs(e2eHead + fake, place, handlerRules, []);
});

test("tests may not drop a rejection through an unread variable, a chain, an awaited empty handler or a handler that throws only in one branch", async () => {
  const found = {
    "a catch kept in a variable nobody reads": `const _chain = p.catch(() => {});\n`,
    "an empty catch in the middle of a chain": `p.catch(() => {}).then(() => 1);\n`,
    "an awaited empty catch in the middle of a chain": `await p.catch(() => {}).then(() => 1);\n`,
    "an awaited empty catch whose result is dropped": `await p.catch(() => {});\n`,
    "an awaited waitUntil with an empty catch": `import { vi } from "vitest";\nawait vi.waitUntil(() => true).catch(() => {});\n`,
    "a void around an awaited empty catch": `void (await p.catch(() => {}));\n`,
    "an empty catch assigned to a let nobody reads": `let _chain;\n_chain = p.catch(() => {});\n`,
  };
  for (const [shape, code] of Object.entries(found))
    for (const place of testPlaces)
      assert.deepEqual(
        await idsOf(droppedHead + code, place, droppedRules),
        [diagnostic("tests/no-dropped-rejection", "dropped")],
        `${place}: ${shape}`
      );
  // 던지지 않는 길이 그 밖의 거절을 이행으로 바꾼다. 값으로 써도 같다. 넘길 것을 확인해 return하고 마지막 문에서 다시 던지는 모양만 받는다.
  const oneBranch = {
    "a catch rethrowing in one branch": `p.catch((error: unknown) => {\n  if (error instanceof TypeError) throw error;\n});\n`,
    "a then failure handler rethrowing in one branch": `p.then(undefined, (error: unknown) => {\n  if (error instanceof TypeError) throw error;\n});\n`,
    // 넘기는 길의 조건이 받은 오류를 부정으로 보면 이름 붙인 것 밖의 모든 거절을 넘긴다.
    "a return under a negated check of the error": `p.catch((error: unknown) => {\n  if (!(error instanceof TypeError)) return;\n  throw error;\n});\n`,
    "a used value of a catch rethrowing in one branch": `export const value = await p.catch((error: unknown) => {\n  if (error instanceof TypeError) throw error;\n});\n`,
    // 넘기는 조건이 받은 오류를 보지 않으면 그 동안의 모든 거절을 넘긴다.
    "a return under a condition that does not read the error": `let stopping = false;\nexport const stop = () => {\n  stopping = true;\n};\np.catch((error: unknown) => {\n  if (stopping) return;\n  throw error;\n});\n`,
    "a catch clause rethrowing in one branch": `export async function read() {\n  try {\n    await p;\n  } catch (error) {\n    if (error instanceof TypeError) throw error;\n  }\n}\n`,
    // 판정할 수 있는 모양은 받은 오류를 그 자리에서 종류로 확인한 조건 하나다. 다른 조건과의 `||`, const에 담은 확인(부정이든 긍정이든),
    // 겹친 if 안의 return, 오류 문구 확인은 판정할 수 없다.
    "a return under an error check or another condition": `let stopping = false;\nexport const stop = () => {\n  stopping = true;\n};\np.catch((error: unknown) => {\n  if (error instanceof TypeError || stopping) return;\n  throw error;\n});\n`,
    "a return under a const that negates an error check": `p.catch((error: unknown) => {\n  const ignored = !(error instanceof TypeError);\n  if (ignored) return;\n  throw error;\n});\n`,
    "a return under a const that names the kind": `p.catch((error: unknown) => {\n  const missing = (error as { code?: string }).code === "ENOENT";\n  if (missing) return;\n  throw error;\n});\n`,
    "a nested return before the last throw": `let stopping = false;\nexport const stop = () => {\n  stopping = true;\n};\np.catch((error: unknown) => {\n  if (stopping) {\n    if (error instanceof TypeError) return;\n  }\n  throw error;\n});\n`,
    "a return under a check of the message text": `p.catch((error: unknown) => {\n  if ((error as Error).message.includes("timed out")) return;\n  throw error;\n});\n`,
    "a catch clause passing under a condition that does not read the error": `let stopping = false;\nexport const stop = () => {\n  stopping = true;\n};\nexport async function read() {\n  try {\n    await p;\n  } catch (error) {\n    if (stopping) return;\n    throw error;\n  }\n}\n`,
    // 오류를 받는 호출이라도 이 파일에 정의·선언·import한 판정이 아니면(전역 변환, 메서드) 종류 확인이 아니다. 비교 대상은 비어 있지
    // 않은 글자뿐이다(`code == null`은 code 없는 모든 오류를 넘긴다).
    "a return under a conversion of the error": `p.catch((error: unknown) => {\n  if (String(error)) return;\n  throw error;\n});\n`,
    "a return under a method call taking the error": `p.catch((error: unknown) => {\n  if (failures.push(error)) return;\n  throw error;\n});\n`,
    "a return when the error has no code": `p.catch((error: unknown) => {\n  if ((error as { code?: string }).code == null) return;\n  throw error;\n});\n`,
    "a rethrow only when the error has a code": `p.catch((error: unknown) => {\n  if ((error as { code?: string }).code != null) throw error;\n});\n`,
    // 받은 오류를 자기 자신과 견주면 언제나 참이라 종류 확인이 아니다.
    "a return under a comparison of the error with itself": `p.catch((error: unknown) => {\n  if (error === error) return;\n  throw error;\n});\n`,
    "a rethrow under a comparison of the error with itself": `p.catch((error: unknown) => {\n  if (error !== error) throw error;\n});\n`,
  };
  for (const [shape, code] of Object.entries(oneBranch))
    for (const place of testPlaces)
      assert.deepEqual(
        await idsOf(droppedHead + code, place, droppedRules),
        [diagnostic("tests/no-dropped-rejection", "oneBranch")],
        `${place}: ${shape}`
      );
  const allowed = [
    `p.catch((error: unknown) => {\n  if ((error as { code?: string }).code === "ENOENT") return;\n  throw error;\n});\n`,
    `export const value = await p.catch((error: unknown) => {\n  if ((error as Error).name === "AbortError") return "aborted";\n  throw error;\n});\n`,
    `declare function aborted(error: unknown): boolean;\nexport const value = await p.catch((error: unknown) => {\n  if (aborted(error)) return "aborted";\n  throw error;\n});\n`,
    `declare function hasCode(...codes: string[]): (error: unknown) => boolean;\np.catch((error: unknown) => {\n  if (hasCode("EPERM")((error as Error).cause)) return;\n  throw error;\n});\n`,
    `declare function codeOf(error: unknown): string | undefined;\np.catch((error: unknown) => {\n  if (codeOf(error) === "ESRCH") return;\n  throw error;\n});\n`,
    `export async function read() {\n  for (const _ of [1, 2]) {\n    try {\n      await p;\n    } catch (error) {\n      if (error instanceof TypeError) continue;\n      throw error;\n    }\n  }\n}\n`,
    `export const outcome = await p.then(\n  () => undefined,\n  (error: unknown) => error\n);\n`,
    // 던지지 않고 처리하는 catch 절은 이 판정이 아니다.
    `export async function read() {\n  try {\n    await p;\n  } catch (error) {\n    if ((error as { code?: string }).code === "ENOENT") return;\n    throw error;\n  }\n}\n`,
    `export async function read() {\n  try {\n    await p;\n  } catch (error) {\n    failures.push(error);\n  }\n}\n`,
    // 마지막 문이 늘 다시 던지면 그 앞의 조건부 throw는 던지지 않는 길을 만들지 않는다.
    `p.catch((error: unknown) => {\n  if (Math.random() > 0.5) throw error;\n  throw new Error("wrapped", { cause: error });\n});\n`,
    // 넘길 것을 이름 붙인 조건의 부정에서 다시 던져도 된다. 던지지 않는 길은 그 종류를 확인한 길이다. catch 뒤의 코드도 그대로 돈다.
    `p.catch((error: unknown) => {\n  if ((error as { code?: string }).code !== "ENOENT") throw error;\n});\n`,
    `export async function read() {\n  try {\n    await p;\n  } catch (error) {\n    if (!(error instanceof TypeError)) throw error;\n  }\n  await p;\n}\n`,
    `export async function read(expected: unknown) {\n  try {\n    await p;\n  } catch (error) {\n    if (expected === undefined || (error !== expected && !(error instanceof Error && error.cause === expected))) throw error;\n  }\n}\n`,
    `declare function endingOf(error: unknown): string;\np.catch((error: unknown) => {\n  if (["stopped: SIGKILL", "stopped: SIGTERM"].includes(endingOf(error))) return;\n  throw error;\n});\n`,
    // 알려진 오류 목록에 그 오류 자신이 있는지 보는 것은 그 오류와의 `===`와 같다.
    `declare const injected: unknown[];\np.catch((error: unknown) => {\n  if (injected.includes(error)) return;\n  throw error;\n});\n`,
    // 한 종류를 넘기고 나머지는 받은 오류째 남기면 본 것이다.
    `declare function missing(error: unknown): boolean;\np.catch((error: unknown) => {\n  if (missing(error)) return;\n  failures.push(error);\n});\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(
        await idsOf(droppedHead + code, place, droppedRules),
        [],
        `${place}: ${code}`
      );
});

test("tests may not throw another error that leaves out the one they caught", async () => {
  const caught = (body: string) =>
    `export async function read() {\n  try {\n    await p;\n  } catch (error) {\n${body}  }\n}\n`;
  const kinds = `declare function missing(error: unknown): boolean;\ndeclare function codeOf(error: unknown): string;\ndeclare class Failure extends Error {\n  constructor(detail: unknown, options?: ErrorOptions);\n}\n`;
  const found = {
    "a catch that takes no error": `p.catch(() => {\n  throw new Error("timed out");\n});\n`,
    "a then failure handler that takes no error": `p.then(undefined, () => {\n  throw new Error("timed out");\n});\n`,
    "a catch clause that takes no error": `export async function read() {\n  try {\n    await p;\n  } catch {\n    throw new Error("timed out");\n  }\n}\n`,
    "a catch clause that takes the error apart": `export async function read() {\n  try {\n    await p;\n  } catch ({ message }) {\n    throw new Error(message);\n  }\n}\n`,
    "only the text of the error": caught(
      `    throw new Failure((error as Error).message);\n`
    ),
    "the error inside a template": caught(
      "    throw new Failure(`failed: ${error}`);\n"
    ),
    "only what a call reads from the error": caught(
      `    throw new Failure({ code: codeOf(error) });\n`
    ),
    "the error only logged": caught(
      `    console.warn(error);\n    throw new Failure("failed");\n`
    ),
    "one kind replaced before the rest is rethrown": caught(
      `    if (missing(error)) throw new Failure("missing");\n    throw error;\n`
    ),
    // 바꾼 값을 이름에 담아도 그 이름을 던지는 자리에서 원인이 없다.
    "the text of the error kept in a const": caught(
      `    const message = error instanceof Error ? error.message : String(error);\n    throw new Failure(message);\n`
    ),
    "a property of the error taken out into a const": caught(
      `    const { message } = error as Error;\n    throw new Failure(message);\n`
    ),
    "what a call reads from the error kept in consts": caught(
      `    const code = codeOf(error);\n    const detail = { code };\n    throw new Failure(detail);\n`
    ),
    "a wrapped error that is never thrown": caught(
      `    const wrapped = new Failure("failed", { cause: error });\n    throw new Failure("late");\n`
    ),
    "the text of the error as the cause": caught(
      `    throw new Failure("failed", { cause: String(error) });\n`
    ),
    "the JSON of the error as the cause": caught(
      `    throw new Failure("failed", { cause: JSON.stringify(error) });\n`
    ),
    // 내장 오류의 문구 자리에 놓인 값은 글이 된다. 부르거나 만들거나 같다.
    "the caught error as the text of an error": caught(
      `    throw new Error(error as string);\n`
    ),
    "the caught error as the text of an error that is called": caught(
      `    throw TypeError(error as string);\n`
    ),
    "the text of the error in an error that is called": caught(
      `    const text = codeOf(error);\n    throw Error(text);\n`
    ),
    "the caught error as the text of an aggregate": caught(
      `    throw new AggregateError(failures, error as string);\n`
    ),
    "what a call reads from the error in an aggregate that is called": caught(
      `    throw AggregateError([codeOf(error)]);\n`
    ),
    // 자기 이름을 다시 쓰는 초기값에서도 끝까지 판정한다.
    "a const that names itself": caught(
      `    const code = [codeOf(error), () => code];\n    throw new Failure(code);\n`
    ),
    "the rest replaced after one kind is passed over": caught(
      `    if (missing(error)) return;\n    throw new Failure("failed");\n`
    ),
  };
  for (const [shape, code] of Object.entries(found))
    for (const place of testPlaces)
      await reportedAs(
        droppedHead + kinds + code,
        place,
        droppedRules,
        [diagnostic("tests/no-dropped-rejection", "replaced")],
        `${place}: ${shape}`
      );
  const allowed = [
    caught(`    throw error;\n`),
    caught(`    throw new Failure(codeOf(error), { cause: error });\n`),
    caught(`    throw new AggregateError([...failures, error], "failed");\n`),
    caught(`    throw AggregateError([...failures, error], "failed");\n`),
    caught(`    throw Error(codeOf(error), { cause: error });\n`),
    caught(`    throw new Failure(error);\n`),
    // 내장 오류와 이름만 같은 것은 받은 값을 어떻게 담는지 모른다.
    `import { TypeError } from "./failures.ts";\n${caught(`    throw new TypeError(error);\n`)}`,
    caught(
      `    failures.push(error);\n    throw new AggregateError(failures);\n`
    ),
    caught(
      `    const wrapped = new Failure("failed", { cause: error });\n    throw wrapped;\n`
    ),
    caught(
      `    if (missing(error)) return;\n    throw new Failure("failed", { cause: error });\n`
    ),
    `declare function wrapped(error: unknown): Error;\n${caught(`    throw wrapped(error);\n`)}`,
    // 이름에 담은 뒤에도 오류째 던지거나 모으거나 원인으로 주면 남는다.
    `declare function wrapped(error: unknown): Error;\n${caught(`    const failure = wrapped(error);\n    throw failure;\n`)}`,
    `declare function wrapped(error: unknown): Error;\n${caught(`    const failure = wrapped(error);\n    failures.push(failure);\n    throw new AggregateError(failures);\n`)}`,
    caught(
      `    const kept = error;\n    throw new Failure("failed", { cause: kept });\n`
    ),
    // 안에서 만든 함수가 던지는 것은 이 처리기의 끝이 아니다.
    caught(
      `    failures.push(() => {\n      throw new Failure("later");\n    });\n    throw error;\n`
    ),
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(
        await idsOf(droppedHead + kinds + code, place, droppedRules),
        [],
        `${place}: ${code}`
      );
});

test("tests may handle the error they catch or mark a promise they hand back for a later wait", async () => {
  const allowed = [
    `p.catch((error: unknown) => {\n  failures.push(error);\n});\n`,
    `p.catch((error: unknown) => {\n  throw new Error("failed", { cause: error });\n});\n`,
    `p.then(undefined, (error: unknown) => failures.push(error));\n`,
    `export function awaitedLater<T>(promise: Promise<T>) {\n  promise.catch(() => {});\n  return promise;\n}\n`,
    `export const mark = <T,>(promise: Promise<T>) => {\n  promise.catch(() => {});\n  return promise;\n};\n`,
    // 돌려주는 객체에 같은 Promise를 넣어도 부른 쪽이 그 거절을 받는다.
    `export function watch(q: Promise<number>) {\n  let settled = false;\n  const done = () => {\n    settled = true;\n  };\n  q.then(done, done);\n  return { q, settled: () => settled };\n}\n`,
    // 오류를 남기고 실패 코드로 프로세스를 끝내면 정상으로 끝나지 않는다.
    `p.then(undefined, (error: unknown) => {\n  console.error("failed", error);\n  process.exit(1);\n});\n`,
    `p.finally(() => {});\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(
        await lint(droppedHead + code, place, droppedRules),
        [],
        `${place}: ${code}`
      );
});

test("code outside tests may drop a rejection", async () => {
  assert.deepEqual(
    await lint(
      droppedHead + `p.catch(() => {});\n`,
      "scripts/lint-sample.mjs",
      droppedRules
    ),
    []
  );
});

// agent 도구의 시험은 TypeScript라 scripts/script-lint-rules.test.mjs가 Promise 규칙을 본다.
const jsPromisePlaces = [
  "scripts/gh-post.test.mjs",
  "scripts/live/provider-scenes.test.mjs",
  "apps/server/test/chaos-harness.test.mjs",
];
const jsFakePlace = "apps/web/e2e/support/misbehaving-server.mjs";
const jsPromiseHead = `import assert from "node:assert/strict";\nimport { describe, test } from "node:test";\nasync function work() {}\n`;

const markRules = ["tests/no-unmarked-later-await"];

test("tests may not make a promise, wait for something else and only then wait for it, unless they mark it with awaitedLater", async () => {
  const found = {
    "an exit event taken before another wait": `import { once } from "node:events";\nimport { spawn } from "node:child_process";\nconst child = spawn("node");\nconst exited = once(child, "exit");\nawait work();\nawait exited;\n`,
    "a promise kept while a loop waits": `const answer = reply.then((n) => n);\nfor (const _ of [1, 2]) await work();\nawait answer;\n`,
    "a promise only a later callback waits for": `const answer = work();\nconst later = async () => {\n  await answer;\n};\nawait work();\nawait later();\n`,
    "a let assigned before another wait": `let answer: Promise<void> | undefined;\nanswer = work();\nawait work();\nawait answer;\n`,
    "a promise that can reject": `import { EventEmitter } from "node:events";\nconst emitter = new EventEmitter();\nconst settled = new Promise<void>((resolve, reject) => {\n  emitter.once("done", resolve);\n  emitter.once("error", reject);\n});\nawait work();\nawait settled;\n`,
    "inside a function": `export async function run() {\n  const first = work();\n  await work();\n  await first;\n}\n`,
    // 함수 안에서 넘기지 않고 나중에 도는 콜백(정리 등)만 기다리면 그 사이의 거절은 처리기가 없다.
    "a promise only a cleanup step waits for": `export function start(defer: (step: () => Promise<void>) => void) {\n  const exited = work();\n  defer(async () => {\n    await exited;\n  });\n}\n`,
    "a module promise only a later function waits for": `const started = work();\nexport const stop = async () => {\n  await started;\n};\n`,
    // 결과를 받지 않는 호출의 인자로 넣는 것은 넘김이 아니다.
    "a promise passed to a call that does not take its result": `const answer = work();\nconst seen = (value: unknown) => value !== undefined;\nseen(answer);\nawait work();\nawait answer;\n`,
    "a promise checked with expect before another wait": `const answer = work();\nexpect(answer).toBeDefined();\nawait work();\nawait answer;\n`,
    "a destructured promise": `const [answer] = [work()];\nawait work();\nawait answer;\n`,
    "a withResolvers whose reject is handed out": `const settle = Promise.withResolvers<void>();\nprocess.once("beforeExit", () => settle.reject(new Error("exit")));\nawait work();\nawait settle.promise;\n`,
    "a destructured withResolvers with its reject": `const { promise, reject } = Promise.withResolvers<void>();\nprocess.once("beforeExit", () => reject(new Error("exit")));\nawait work();\nawait promise;\n`,
    // reject가 없어도 resolve에 거절될 수 있는 값(thenable일 수 있는 값)을 넘기거나, 무엇을 넘길지 모르는 자리에 resolve를 넘기거나,
    // 실행기가 나머지 인수로 reject까지 받으면 거절될 수 있다.
    "a gate resolved with a promise that can reject": `const gate = new Promise<void>((resolve) => resolve(work()));\nawait work();\nawait gate;\n`,
    "a gate whose executor takes the rest of its arguments": `const gate = new Promise<void>((...settle) => process.once("beforeExit", () => settle[1](new Error("exit"))));\nawait work();\nawait gate;\n`,
    "a gate whose resolve goes to a callback that may pass anything": `declare function later(callback: (...values: any[]) => void): void;\nconst gate = new Promise<void>((resolve) => later(resolve));\nawait work();\nawait gate;\n`,
    // object·{}처럼 무엇이든 담는 타입은 thenable이 아님을 증명하지 못한다. function 실행기는 arguments로 reject에 닿는다.
    "a gate resolved with an open object": `declare function make(): object;\nconst gate = new Promise<object>((resolve) => resolve(make()));\nawait work();\nawait gate;\n`,
    "a gate whose function executor reaches its reject through arguments": `const gate = new Promise<void>(function (resolve) {\n  process.once("beforeExit", () => arguments[1](new Error("exit")));\n  process.once("exit", () => resolve());\n});\nawait work();\nawait gate;\n`,
    "a withResolvers resolved with a promise": `const gate = Promise.withResolvers<void>();\nprocess.once("beforeExit", () => gate.resolve(work()));\nawait work();\nawait gate.promise;\n`,
    "a destructured withResolvers resolved with a promise": `const { promise, resolve } = Promise.withResolvers<void>();\nprocess.once("beforeExit", () => resolve(work()));\nawait work();\nawait promise;\n`,
    // 값을 넘긴 Promise.resolve는 그 값의 거절을 따른다.
    "a resolved promise of a promise": `const answer = Promise.resolve(work());\nawait work();\nawait answer;\n`,
    // 자기 생성자를 둔 하위 클래스는 실행기를 어떻게 부르는지 모른다.
    "a subclass with its own constructor": `class Watched extends Promise<void> {\n  constructor(executor: (resolve: () => void, reject: (error: unknown) => void) => void) {\n    super(executor);\n  }\n}\nlet release = () => {};\nconst gate = new Watched((resolve) => (release = resolve));\nawait work();\nrelease();\nawait gate;\n`,
    // 받은 Promise도 함수가 시작할 때 만든 것과 같다.
    "a promise parameter waited after another wait": `export async function expectExit(exited: Promise<void>) {\n  await work();\n  await exited;\n}\n`,
    // 다른 값이 먼저 이행할 수 있는 race는 그 Promise의 뒤 거절을 보지 않는다(awaitedLater의 기다림 판정과 같다).
    "a race another value may win": `const answer = work();\nawait Promise.race([answer, work()]);\nawait work();\n`,
    // 한 분기에서만 넘기면 다른 길에서는 넘기지 않은 채 다른 것을 기다린다.
    "a hand-over in one branch": `const answer = work();\nif (Math.random() > 0.5) await answer;\nawait work();\nawait answer;\n`,
    // 기다린 것은 대입의 결과가 아니라 다른 값이다.
    "a let assigned beside another wait": `let answer: Promise<void> | undefined;\nawait [(answer = work())];\nawait work();\nawait answer;\n`,
    // 돌려주는 객체에 넣어도 그 전에 다른 것을 기다리면 그 사이는 처리기가 없다. 객체를 기다리는 것은 그 속성을 기다리는 것이 아니다.
    "a promise returned in an object after another wait": `export async function start() {\n  const exited = work();\n  await work();\n  return { exited };\n}\n`,
    "a promise put in an awaited object": `const answer = work();\nawait { answer };\nawait work();\nawait answer;\n`,
    // if·조건식이 양쪽에서 넘겨도, 조건 안에서 먼저 기다리거나 한쪽이 먼저 다른 것을 기다리면 그 사이는 처리기가 없다.
    "a wait in the condition of an if that hands over on both sides": `const answer = work();\nif ((await reply) > 0) await answer;\nelse await answer;\n`,
    "a wait in the condition of a conditional that hands over on both sides": `const answer = work();\nexport const seen = (await reply) > 0 ? await answer : await answer;\n`,
    "one side waits for something else first": `const answer = work();\nif (Math.random() > 0.5) {\n  await work();\n  await answer;\n} else await answer;\n`,
    // 같은 파일의 함수는 몸으로 본다: 받은 Promise를 담아 두기만 하면 넘김이 아니다. 함수 타입만 있는 콜백은 무엇을 하는지 모른다.
    "a same-file function that keeps the promise": `const tasks: Promise<void>[] = [];\nfunction remember(task: Promise<void>) {\n  tasks.push(task);\n}\nconst answer = work();\nremember(answer);\nawait work();\nawait Promise.all(tasks);\n`,
    "a callback parameter typed as a function": `export async function run(hold: (p: Promise<void>) => void) {\n  const answer = work();\n  hold(answer);\n  await work();\n  await answer;\n}\n`,
  };
  for (const [shape, code] of Object.entries(found))
    for (const place of promisePlaces)
      assert.deepEqual(
        await idsOf(promiseHead(place) + code, place, markRules),
        [diagnostic("tests/no-unmarked-later-await", "unmarked")],
        `${place}: ${shape}`
      );
  assert.deepEqual(
    await idsOf(
      `import { once } from "node:events";\nimport { spawn } from "node:child_process";\nconst child = spawn("node");\nconst exited = once(child, "exit");\nawait once(child, "spawn");\nawait exited;\n`,
      "scripts/live/provider-scenes.test.mjs",
      markRules
    ),
    [diagnostic("tests/no-unmarked-later-await", "unmarked")]
  );
  const allowed = [
    `const a = work();\nconst b = work();\nawait Promise.all([a, b]);\nawait work();\n`,
    `import { awaitedLater } from "@babojubot/process/test-cleanup";\nconst a = awaitedLater(work());\nawait work();\nawait a;\n`,
    // 거절할 수 없는 gate: 실행기가 reject를 받지 않고 resolve만 밖에 넘긴다.
    `let release = () => {};\nconst gate = new Promise<void>((resolve) => {\n  release = resolve;\n});\nawait work();\nrelease();\nawait gate;\n`,
    `const held: { release?: () => void } = {};\nconst gate = new Promise<void>((resolve) => (held.release = resolve));\nawait work();\nawait gate;\n`,
    `const count = 1;\nawait work();\nexport const total = count + 1;\n`,
    // 같은 함수에서 넘긴 뒤에는 콜백이 다시 기다려도 된다. 표시한 것, 거절할 수 없는 gate도 콜백이 기다려도 된다.
    `export function start(defer: (step: () => Promise<void>) => void) {\n  const exited = work();\n  defer(async () => {\n    await exited;\n  });\n  return exited;\n}\n`,
    `import { awaitedLater } from "@babojubot/process/test-cleanup";\nexport function start(defer: (step: () => Promise<void>) => void) {\n  const exited = awaitedLater(work());\n  defer(async () => {\n    await exited;\n  });\n}\n`,
    `export function start(defer: (step: () => Promise<void>) => void) {\n  let release = () => {};\n  const gate = new Promise<void>((resolve) => (release = resolve));\n  defer(async () => {\n    release();\n    await gate;\n  });\n}\n`,
    // reject를 쓰지 않는 withResolvers는 거절할 수 없는 gate다.
    `const gate = Promise.withResolvers<void>();\nawait work();\ngate.resolve();\nawait gate.promise;\n`,
    `const { promise, resolve } = Promise.withResolvers<void>();\nawait work();\nresolve();\nawait promise;\n`,
    `const answer = work();\nconst both = Promise.all([answer, work()]);\nawait both;\n`,
    // allSettled는 결과로 받고, 다른 값이 거절만 하는 race(시한)는 그 Promise로 끝난다.
    `const answer = work();\nconst [first] = await Promise.allSettled([answer]);\nexpect(first.status).toBe("fulfilled");\nawait work();\n`,
    `const answer = work();\nawait Promise.race([answer, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 1000))]);\nawait work();\n`,
    // 결과를 받는 호출에 그 자리에서 넘긴 콜백이 돌려주면 그 호출이 받은 것이다.
    `const answer = work();\nawait expect(() => answer).rejects.toThrow("x");\nawait work();\n`,
    // reject를 받지 않는 실행기는 거절할 수 없다(실행기가 동기로 던지는 것만 빼고).
    `const stuck = new Promise<void>(() => {\n  work();\n});\nawait work();\nawait stuck;\n`,
    `const closed = new Promise<void>((resolve) => process.once("beforeExit", () => resolve()));\nawait work();\nawait closed;\n`,
    // thenable이 아님이 타입으로 증명되는 값으로만 이행해도 거절할 수 없다(값을 넘기는 콜백 자리의 첫 인수 타입도 같다).
    `const code = new Promise<number>((resolve) => process.once("beforeExit", () => resolve(1)));\nawait work();\nawait code;\n`,
    `declare function later(callback: (code: number) => void): void;\nconst code = new Promise<number>((resolve) => later(resolve));\nawait work();\nawait code;\n`,
    // 반복의 몸 안에서 만들고 넘기면 그 몸 안에서는 한 길이다.
    `for (const n of [1, 2]) {\n  const answer = work();\n  await answer;\n  await work();\n}\n`,
    // if와 else가 모두 넘기면 그 if가 넘긴 것이다.
    `const answer = work();\nif (Math.random() > 0.5) await expect(answer).rejects.toThrow("x");\nelse await answer;\nawait work();\n`,
    // then이 함수가 아닌 속성은 Promise가 아니다.
    `type Scene = { then?: "hold" | "stop" };\nexport async function start(scene: Scene) {\n  await work();\n  return scene;\n}\n`,
    // 거절만 하는 시한은 const에 담아도 시한이고, race에 넣은 시한 자신도 넘긴 것이다(시한은 경주를 끝내려고만 있다).
    `const expired = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("late")), 1000));\nconst answer = work();\nawait Promise.race([answer, expired]);\nawait work();\n`,
    // Promise의 실행기는 그 자리에서 돈다.
    `export function unless<T>(until: Promise<T>) {\n  return new Promise<T>((resolve, reject) => {\n    until.then(resolve, reject);\n  });\n}\n`,
    `export async function both(exited: Promise<void>) {\n  await Promise.all([exited, work()]);\n  await work();\n}\n`,
    // 값 없이 이행한 Promise는 거절할 수 없다.
    `let pending = Promise.resolve();\nawait work();\nawait pending;\npending = Promise.resolve();\n`,
    // 생성자를 두지 않은 Promise 하위 클래스의 gate는 전역 Promise의 실행기를 그대로 쓴다.
    `class Watched extends Promise<void> {}\nlet release = () => {};\nconst gate = new Watched((resolve) => (release = resolve));\nawait work();\nrelease();\nawait gate;\n`,
    // 대입한 그 자리에서 기다리면 넘겨받은 것이다.
    `let answer: Promise<void> | undefined;\nawait (answer = work());\nawait work();\nawait answer;\n`,
    // 돌려주는 객체(화살표 함수의 몸 포함)에 넣으면 부른 쪽에 넘긴 것이다. 부른 쪽이 받은 이름을 다시 본다.
    `export function start(defer: (step: () => Promise<void>) => void) {\n  const exited = work();\n  defer(async () => {\n    await exited;\n  });\n  return { exited, other: 1 };\n}\n`,
    `export const start = () => {\n  const exited = work();\n  const later = () => exited;\n  return { done: { exited }, later } as const;\n};\n`,
    `export const start = (made: Promise<void>) => ({ made });\n`,
    // 실행기가 아무것도 받지 않고 아무것도 하지 않으면 끝나지 않는 Promise다. 거절할 수 없다.
    `const stuck = new Promise<void>(() => undefined);\nawait work();\nawait Promise.race([stuck, work()]);\n`,
    `const stuck = new Promise<void>(() => {});\nawait work();\nawait Promise.race([stuck, work()]);\n`,
  ];
  for (const code of allowed)
    for (const place of promisePlaces)
      assert.deepEqual(
        await idsOf(promiseHead(place) + code, place, markRules),
        [],
        `${place}: ${code}`
      );
  // 저장소의 도움이 Promise 타입으로 받는 인자는 어느 자리든 넘긴 것이다. 그 도움은 자기 파일에서 같은 검사를 받는다.
  assert.deepEqual(
    await idsOf(
      `import { withinOn, type Timers } from "./within.ts";\ndeclare function work(): Promise<void>;\ndeclare const timers: Timers;\nconst held = work();\nawait withinOn(timers, held, 10, () => new Error("the held work"));\nawait work();\nawait held;\n`,
      "packages/process/src/main.test.ts",
      markRules
    ),
    []
  );
});

test("JS tests may not leave a promise unawaited either, while node:test's own test calls stay as they are", async () => {
  const found = [
    [
      `work();\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    [
      `void work();\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    [
      `assert.rejects(work());\n`,
      diagnostic("@typescript-eslint/no-floating-promises", "floating"),
    ],
    [
      `process.once("beforeExit", async () => {\n  await work();\n});\n`,
      diagnostic(
        "@typescript-eslint/no-misused-promises",
        "voidReturnArgument"
      ),
    ],
  ];
  for (const [code, id] of found)
    for (const place of [...jsPromisePlaces, jsFakePlace]) {
      await reportedAs(
        jsPromiseHead + code,
        place,
        promiseRules,
        [id],
        `${place}: ${code}`
      );
    }
  const awaited = `await work();\nawait assert.rejects(work());\n`;
  assert.deepEqual(
    await lint(jsPromiseHead + awaited, jsFakePlace, promiseRules),
    [],
    jsFakePlace
  );
  const allowed = `${awaited}test("runs", async () => {\n  await work();\n});\ndescribe("group", () => {\n  test("inside", () => {});\n});\n`;
  for (const place of jsPromisePlaces)
    assert.deepEqual(
      await lint(jsPromiseHead + allowed, place, promiseRules),
      [],
      place
    );
});

test("a promise marked with awaitedLater must be stored and awaited later in the same file", async () => {
  const found: Record<string, [string, string]> = {
    "a dropped call": [
      `${laterImport}${laterHead}awaitedLater(p);\n`,
      "notStored",
    ],
    "an awaited call": [
      `${laterImport}${laterHead}await awaitedLater(p);\n`,
      "notStored",
    ],
    "a call passed on": [
      `${laterImport}${laterHead}use(awaitedLater(p));\n`,
      "notStored",
    ],
    "a let": [
      `${laterImport}${laterHead}let later = awaitedLater(p);\nawait later;\n`,
      "notStored",
    ],
    "a const never awaited": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nuse(later);\n`,
      "notAwaited",
    ],
    "a const only chained": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nlater.then(() => 1);\n`,
      "notAwaited",
    ],
    // 돌려주지 않은 객체 식에 넣기, 객체를 기다리기는 기다림이 아니다.
    "a const put in an object kept": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nexport const kept = { later };\n`,
      "notAwaited",
    ],
    "a const put in an awaited object": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait { later };\n`,
      "notAwaited",
    ],
    "a property never awaited": [
      `${laterImport}${laterHead}child.exited = awaitedLater(p);\nuse(child.exited);\n`,
      "notAwaited",
    ],
    "a same-name property of another object": [
      `${laterImport}${laterHead}const other = {};\nchild.exited = awaitedLater(p);\nawait other.exited;\n`,
      "notAwaited",
    ],
    "the same object under another name": [
      `${laterImport}${laterHead}child.exited = awaitedLater(p);\nconst alias = child;\nawait alias.exited;\n`,
      "notAwaited",
    ],
    "a shorter path": [
      `${laterImport}${laterHead}child.run = {};\nchild.run.exited = awaitedLater(p);\nawait child.exited;\n`,
      "notAwaited",
    ],
    "a property of a call result": [
      `${laterImport}${laterHead}const make = () => child;\nmake().exited = awaitedLater(p);\nawait make().exited;\n`,
      "notAwaited",
    ],
    "a computed property": [
      `${laterImport}${laterHead}const key = "exited";\nchild[key] = awaitedLater(p);\nawait child[key];\n`,
      "notAwaited",
    ],
    "an aliased import": [
      `import { awaitedLater as later } from "@babojubot/process/test-cleanup";\n${laterHead}later(p);\n`,
      "notStored",
    ],
    // 상대 경로로 가져온 것은 자리마다 실제 test-cleanup.ts를 가리키는 경로로 아래 "awaitedLater is told by the file it comes from"이
    // 본다. 모든 자리에 같은 `../test-cleanup.ts`를 쓰면 다른 파일을 가리킨다.
    "a namespace import": [
      `import * as cleanup from "@babojubot/process/test-cleanup";\n${laterHead}cleanup.awaitedLater(p);\n`,
      "notStored",
    ],
    "a const alias": [
      `${laterImport}${laterHead}const mark = awaitedLater;\nmark(p);\n`,
      "notStored",
    ],
    "the function passed as a value": [
      `${laterImport}${laterHead}[p].map(awaitedLater);\n`,
      "notCalled",
    ],
    "a const taken from the namespace": [
      `import * as cleanup from "@babojubot/process/test-cleanup";\n${laterHead}const mark = cleanup.awaitedLater;\nmark(p);\n`,
      "notStored",
    ],
    "a name destructured from the namespace": [
      `import * as cleanup from "@babojubot/process/test-cleanup";\n${laterHead}const { awaitedLater: mark } = cleanup;\nmark(p);\n`,
      "notStored",
    ],
    "an alias of the namespace": [
      `import * as cleanup from "@babojubot/process/test-cleanup";\n${laterHead}const tools = cleanup;\ntools.awaitedLater(p);\n`,
      "notStored",
    ],
    "a name destructured from a dynamic import": [
      `${laterHead}const { awaitedLater } = await import("@babojubot/process/test-cleanup");\nawaitedLater(p);\n`,
      "notStored",
    ],
    "a const alias of a name taken from the namespace": [
      `import * as cleanup from "@babojubot/process/test-cleanup";\n${laterHead}const { awaitedLater } = cleanup;\nconst mark = awaitedLater;\nmark(p);\n`,
      "notStored",
    ],
    "a name taken from a renamed createRequire": [
      `import { createRequire as make } from "node:module";\nconst load = make(import.meta.url);\nconst { awaitedLater: mark } = load("@babojubot/process/test-cleanup");\n${laterHead}mark(p);\n`,
      "notStored",
    ],
    "a name taken from a createRequire function": [
      `import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nconst { awaitedLater: mark } = load("@babojubot/process/test-cleanup");\n${laterHead}mark(p);\n`,
      "notStored",
    ],
    // 다시 내보내면 다른 파일에서 부른 결과를 따라갈 수 없다.
    "a re-export": [
      `export { awaitedLater } from "@babojubot/process/test-cleanup";\n`,
      "notCalled",
    ],
    // 상대 경로의 다시 내보내기는 자리마다 실제 파일을 가리키는 경로로 "awaitedLater is told by the file it comes from"이 본다.
    "a renamed re-export": [
      `export { awaitedLater as later } from "@babojubot/process/test-cleanup";\n`,
      "notCalled",
    ],
    "a re-export of the whole module": [
      `export * from "@babojubot/process/test-cleanup";\n`,
      "notCalled",
    ],
    // 기다림은 그 Promise의 결과를 받는 호출만이다. 무관한 호출의 인자로 넣고 그 호출을 기다려도 기다린 것이 아니다.
    "an await around an unrelated call": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait Boolean(later);\n`,
      "notAwaited",
    ],
    "an await around a global method": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait console.log(later);\n`,
      "notAwaited",
    ],
    "an await around a local function that drops its argument": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nconst noop = (value) => value !== undefined;\nawait noop(later);\n`,
      "notAwaited",
    ],
    // 내장·외부 패키지의 함수는 결과를 받는지 알 수 없다. 이 저장소의 시험 도움만 따라갈 수 없어도 기다림으로 본다.
    "an await around an imported built-in function": [
      `${laterImport}import { inspect } from "node:util";\n${laterHead}const later = awaitedLater(p);\nawait inspect(later);\n`,
      "notAwaited",
    ],
    "an await around a method of a built-in namespace": [
      `${laterImport}import * as fsp from "node:fs/promises";\n${laterHead}const later = awaitedLater(p);\nawait fsp.readFile(later);\n`,
      "notAwaited",
    ],
    "a second argument of Promise.all": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait Promise.all([], later);\n`,
      "notAwaited",
    ],
    "a second argument of Promise.race": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait Promise.race([p], later);\n`,
      "notAwaited",
    ],
    "a promise passed to Promise.all without an array": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait Promise.all(later);\n`,
      "notAwaited",
    ],
    "the message argument of expect": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait expect(p, later).resolves.toBe(1);\n`,
      "notAwaited",
    ],
    "a later argument of an imported helper": [
      `${laterImport}import { within } from "./support.ts";\n${laterHead}const later = awaitedLater(p);\nawait within(1000, later);\n`,
      "notAwaited",
    ],
    "a later argument of a helper from a namespace import": [
      `${laterImport}import * as support from "./support.ts";\n${laterHead}const later = awaitedLater(p);\nawait support.within(1000, later);\n`,
      "notAwaited",
    ],
    "an await of an array that holds it": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait [later];\n`,
      "notAwaited",
    ],
    "a switch without default that awaits in every case": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nswitch (Math.random() > 0.5) {\n  case true:\n    await later;\n    break;\n  case false:\n    await later;\n}\n`,
      "awaitedInBranch",
    ],
    "nested ifs with one leaf that does not await": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nif (Math.random() > 0.5) {\n  if (Math.random() > 0.5) await later;\n  else use(1);\n} else await later;\n`,
      "awaitedInBranch",
    ],
    "an expect that neither rejects nor resolves": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait expect(later).toBeInstanceOf(Promise);\n`,
      "notAwaited",
    ],
    "a property read that is not then, catch or finally": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait later.constructor;\n`,
      "notAwaited",
    ],
    // 한 분기에서만 기다리면 다른 길에서 거절이 감춰진다.
    "an await in one branch of an if": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nif (Math.random() > 0.5) await later;\n`,
      "awaitedInBranch",
    ],
    "an await behind &&": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nconst wanted = Math.random() > 0.5;\nwanted && (await later);\n`,
      "awaitedInBranch",
    ],
    "an await in one arm of a conditional expression": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait (Math.random() > 0.5 ? later : p);\n`,
      "awaitedInBranch",
    ],
    "an await in a loop that may not run": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nfor (const _ of []) await later;\n`,
      "awaitedInBranch",
    ],
    "an await only in a catch": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\ntry {\n  use(1);\n} catch {\n  await later;\n}\n`,
      "awaitedInBranch",
    ],
    "a property awaited in one branch": [
      `${laterImport}${laterHead}child.exited = awaitedLater(p);\nif (Math.random() > 0.5) await child.exited;\n`,
      "awaitedInBranch",
    ],
    "a local function that awaits its argument in one branch": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nconst wait = async (value) => {\n  if (Math.random() > 0.5) await value;\n};\nawait wait(later);\n`,
      "awaitedInBranch",
    ],
    "an await in a function nobody calls": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nconst never = async () => {\n  await later;\n};\n`,
      "notAwaited",
    ],
    "an await in a function only an uncalled function calls": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nasync function inner() {\n  await later;\n}\nconst outer = () => inner();\n`,
      "notAwaited",
    ],
    // 함수를 읽기만 하는 것(인자로 넘기기·다른 이름에 담기)은 부르는 것이 아니다. 넘겨받은 쪽이 부르는지는 모른다.
    "an await in a function that is only logged": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nconst never = async () => {\n  await later;\n};\nconsole.log(never);\n`,
      "notAwaited",
    ],
    "an await in a function that is only given another name": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nasync function never() {\n  await later;\n}\nconst alias = never;\nuse(alias);\n`,
      "notAwaited",
    ],
    "an await in a named function handed to another function as a callback": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nconst wait = async () => {\n  await later;\n};\nsetTimeout(wait, 0);\n`,
      "notAwaited",
    ],
    "an await after an early return": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nexport async function run() {\n  return 1;\n  await later;\n}\n`,
      "notAwaited",
    ],
    // 다른 Promise가 먼저 이행할 수 있는 race·any는 표시한 Promise가 정해지기 전에 끝나, 그 뒤의 거절을 기다리지 않고 지나간다.
    // 시한은 거절로 설계한다(공용 within, @babojubot/process/test-support).
    "a Promise.race with a promise that may settle first": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait Promise.race([later, Promise.resolve()]);\n`,
      "notAwaited",
    ],
    "a Promise.any with a promise that may fulfil first": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait Promise.any([p, later]);\n`,
      "notAwaited",
    ],
    "an await in a function called in one branch": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nconst wait = async () => {\n  await later;\n};\nif (Math.random() > 0.5) await wait();\n`,
      "awaitedInBranch",
    ],
    "an await in a callback written in one branch": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nif (Math.random() > 0.5)\n  test("waits", async () => {\n    await later;\n  });\n`,
      "awaitedInBranch",
    ],
    "an await in a function only a function called in one branch calls": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nasync function inner() {\n  await later;\n}\nconst outer = async () => {\n  await inner();\n};\nconst wanted = Math.random() > 0.5;\nwanted && (await outer());\n`,
      "awaitedInBranch",
    ],
    // 다른 값이 거절만 하는 race·any도, 그 조합의 거절을 받아 성공으로 바꾸는 자리(expect(…).rejects, .catch, then의 거절 처리기,
    // try/catch)에서는 시한의 거절로 끝나 표시한 Promise를 보지 않고 통과한다.
    "a deadline race whose rejection an expect takes as success": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait expect(Promise.race([later, new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 1000))])).rejects.toThrow("late");\n`,
      "notAwaited",
    ],
    "a deadline race whose rejection a catch handler takes": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait Promise.race([later, new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 1000))]).catch(() => undefined);\n`,
      "notAwaited",
    ],
    "a deadline race whose rejection a then handler takes": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nawait Promise.any([later, new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 1000))]).then(use, () => undefined);\n`,
      "notAwaited",
    ],
    // try/catch로 받으면 거절이 나지 않은 길만 덮는다. catch에서 다시 기다려야 모든 길이다.
    "a deadline race awaited in a try whose catch does not await again": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\ntry {\n  await Promise.race([later, new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 1000))]);\n} catch {\n  use(1);\n}\n`,
      "awaitedInBranch",
    ],
    "a repository timeout helper whose rejection an expect takes as success": [
      `${laterImport}${laterHead}import { within } from "./support.ts";\nconst later = awaitedLater(p);\nawait expect(within(later, 1000)).rejects.toThrow();\n`,
      "notAwaited",
    ],
    "a local timeout helper that fulfils when the time runs out": [
      `${laterImport}${laterHead}const later = awaitedLater(p);\nconst within = async (value, ms) =>\n  Promise.race([value, new Promise((resolve) => setTimeout(() => resolve(undefined), ms))]);\nawait within(later, 1000);\n`,
      "notAwaited",
    ],
  };
  for (const [shape, [code, kind]] of Object.entries(found))
    for (const place of testPlaces)
      await reportedAs(
        code,
        place,
        laterRules,
        [diagnostic("tests/no-unawaited-later", kind)],
        `${place}: ${shape}`
      );
});

test("a deadline wait whose rejection is wrapped with its cause and thrown again on every path still waits", async () => {
  const allowed = [
    `import { within } from "./support.ts";\nconst later = awaitedLater(p);\nawait within(later, 1000).catch((error) => {\n  throw new Error("the work did not end", { cause: error });\n});\n`,
    `import { within } from "./support.ts";\nconst later = awaitedLater(p);\ntry {\n  await within(later, 1000);\n} catch (error) {\n  throw new Error("the work did not end", { cause: error });\n}\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(
        await idsOf(laterImport + laterHead + code, place, laterRules),
        [],
        `${place}: ${code}`
      );
  // 한 분기에서만 다시 던지면 나머지 길에서 시한의 거절을 삼킨다.
  const oneBranch = `import { within } from "./support.ts";\nconst later = awaitedLater(p);\nawait within(later, 1000).catch((error) => {\n  if (error instanceof TypeError) throw new Error("failed", { cause: error });\n});\n`;
  for (const place of testPlaces)
    assert.deepEqual(
      await idsOf(laterImport + laterHead + oneBranch, place, laterRules),
      [diagnostic("tests/no-unawaited-later", "notAwaited")],
      place
    );
});

test("a promise marked with awaitedLater may be awaited, collected, expected, returned or read back from its property", async () => {
  const allowed = [
    `const later = awaitedLater(p);\nawait later;\n`,
    `const later = awaitedLater(p);\nawait Promise.all([later, p]);\n`,
    `const later = awaitedLater(p);\nawait expect(later).rejects.toThrow("x");\n`,
    `const later = awaitedLater(p);\nawait use(later.catch(() => undefined));\n`,
    `export function start() {\n  const later = awaitedLater(p);\n  return later;\n}\n`,
    `const later = awaitedLater(p);\nexport const read = () => later;\n`,
    // 대입 식의 값은 대입한 값이다: 한 번만 만들어 두는 stopped ??= stop()도 그 결과를 돌려준다.
    `const later = awaitedLater(p);\nlet stopped;\nconst stopOnce = async () => {\n  await Promise.race([later, ${rejectsLate}]);\n};\nexport const stop = () => (stopped ??= stopOnce());\n`,
    `child.exited = awaitedLater(p);\nexport async function wait() {\n  return await Promise.race([child.exited, ${rejectsLate}]);\n}\n`,
    `child.exited = awaitedLater(p);\nawait child.exited;\n`,
    // 깊은 경로, this.
    `child.run = {};\nchild.run.exited = awaitedLater(p);\nawait child.run.exited;\n`,
    `export class Server {\n  start() {\n    this.exited = awaitedLater(p);\n  }\n  async stop() {\n    await this.exited;\n  }\n}\n`,
    // 같은 파일의 함수는 받은 인자를 기다리는지 따라간다.
    `const later = awaitedLater(p);\nconst wait = async (value) => {\n  await value;\n};\nawait wait(later);\n`,
    `const later = awaitedLater(p);\nfunction race(value) {\n  return Promise.race([value, ${rejectsLate}]);\n}\nawait race(later);\n`,
    // race·any는 다른 쪽이 거절만 할 수 있을 때(시한) 표시한 Promise의 결과를 받는다.
    `const later = awaitedLater(p);\nawait Promise.any([later, ${rejectsLate}]);\n`,
    `const later = awaitedLater(p);\nconst run = async () => {\n  await later;\n};\nawait run();\n`,
    `const later = awaitedLater(p);\nexport async function run() {\n  await later;\n}\n`,
    `const later = awaitedLater(p);\ntest("waits", async () => {\n  await later;\n});\n`,
    `const later = awaitedLater(p);\nasync function inner() {\n  await later;\n}\nexport const outer = () => inner();\n`,
    // 시한 race를 try에서 기다리고 catch에서 표시한 Promise를 다시 기다리면 모든 길이다.
    `const later = awaitedLater(p);\ntry {\n  await Promise.race([later, ${rejectsLate}]);\n} catch {\n  await later.catch(() => undefined);\n}\n`,
    // 돌려준 함수(반환값, 반환하는 객체 식의 속성 값)는 내보내기처럼 받은 쪽이 부른다.
    `export function start() {\n  const later = awaitedLater(p);\n  const stop = async () => {\n    await later;\n  };\n  return { stop };\n}\n`,
    // 돌려주는 객체 식의 속성 값은 돌려준 것이다(받은 쪽이 기다린다).
    `export async function open() {\n  const later = awaitedLater(p);\n  await use(1);\n  return { later };\n}\n`,
    `export async function open() {\n  const later = awaitedLater(p);\n  await use(1);\n  return { ...child, closed: later };\n}\n`,
    `const later = awaitedLater(p);\nconst wait = async () => {\n  await later;\n};\nif (Math.random() > 0.5) await wait();\nelse await wait();\n`,
    `const later = awaitedLater(p);\nawait expect(later).resolves.toBe(1);\n`,
    `const later = awaitedLater(p);\nawait later.finally(() => undefined);\n`,
    // try 블록 안의 기다림은 분기가 아니다.
    `const later = awaitedLater(p);\nif (Math.random() > 0.5) await later;\nelse await Promise.all([later]);\n`,
    `const later = awaitedLater(p);\nif (Math.random() > 0.5) use(1);\nawait later;\n`,
    `const later = awaitedLater(p);\ntry {\n  await later;\n} finally {\n  use(1);\n}\n`,
    `const later = awaitedLater(p);\nswitch (Math.floor(Math.random() * 3)) {\n  case 0:\n  case 1:\n    await later;\n    break;\n  default:\n    await later;\n}\n`,
    `const later = awaitedLater(p);\nif (Math.random() > 0.5) {\n  if (Math.random() > 0.5) await later;\n  else await later;\n} else await later;\n`,
    `export function mark(awaitedLater, value) {\n  awaitedLater(value);\n}\n`,
  ];
  for (const code of allowed)
    for (const place of testPlaces)
      assert.deepEqual(
        await lint(laterImport + laterHead + code, place, laterRules),
        [],
        `${place}: ${code}`
      );
  for (const code of [
    `const awaitedLater = (x) => x;\nconst p = Promise.resolve(1);\nawaitedLater(p);\n`,
    `import { awaitedLater } from "./elsewhere.mjs";\nconst p = Promise.resolve(1);\nawaitedLater(p);\n`,
  ])
    for (const place of testPlaces)
      assert.deepEqual(
        await lint(code, place, laterRules),
        [],
        `${place}: ${code}`
      );
});

test("a marked promise counts as awaited in the first argument array of a repository helper declared to take Promises, and only there", async () => {
  const place = "apps/server/test/main.test.ts";
  const rules = [...laterRules, ...markRules];
  const head = `${laterImport}import { combinedFailure } from "@babojubot/contracts";\nimport { allOwned } from "./support.ts";\ndeclare function work(): Promise<void>;\nconst later = awaitedLater(work());\nconst other = awaitedLater(work());\nawait work();\n`;
  assert.deepEqual(
    await idsOf(`${head}await allOwned([later, other]);\n`, place, rules),
    []
  );
  for (const code of [
    // 첫 매개변수가 Promise의 배열이 아닌 도움
    `throw combinedFailure([later, other], "both");\n`,
    // 둘째 인자로 넣은 배열
    `await allOwned([], [later, other]);\n`,
    // 결과를 기다리지 않은 호출
    `allOwned([later, other]).then(() => undefined, () => undefined);\n`,
  ])
    assert.deepEqual(
      await idsOf(head + code, place, rules),
      [
        diagnostic("tests/no-unawaited-later", "notAwaited"),
        diagnostic("tests/no-unawaited-later", "notAwaited"),
      ],
      code
    );
});

// 함수 안의 기다림은 그 함수의 결과가 거절되는 것이라, 부르는 자리에서 그 결과를 받는 모양(expect(…).rejects·.catch·then의
// 거절 처리기·allSettled·try/catch)까지 본다. 각 줄은 [직접 쓴 모양, 함수로 뽑은 모양들…, 기대한 메시지 종류 또는 null(통과)]이다.
test("a deadline wait gets the same verdict written directly or moved into a local function", async () => {
  const race = `Promise.race([later, ${rejectsLate}])`;
  const pairs = [
    [
      `const later = awaitedLater(p);\nawait expect(${race}).rejects.toThrow("late");\n`,
      `const later = awaitedLater(p);\nasync function wait() {\n  await ${race};\n}\nawait expect(wait()).rejects.toThrow("late");\n`,
      `const later = awaitedLater(p);\nconst wait = () => ${race};\nawait expect(wait()).rejects.toThrow("late");\n`,
      `const later = awaitedLater(p);\nasync function inner() {\n  await ${race};\n}\nasync function outer() {\n  return await inner();\n}\nawait expect(outer()).rejects.toThrow("late");\n`,
      `const later = awaitedLater(p);\nawait expect(\n  (async () => {\n    await ${race};\n  })()\n).rejects.toThrow("late");\n`,
      "notAwaited",
    ],
    [
      `const later = awaitedLater(p);\nawait ${race}.catch(() => undefined);\n`,
      `const later = awaitedLater(p);\nconst wait = async () => {\n  await ${race};\n};\nawait wait().catch(() => undefined);\n`,
      `const later = awaitedLater(p);\nawait p\n  .then(async () => {\n    await ${race};\n  })\n  .catch(() => undefined);\n`,
      "notAwaited",
    ],
    [
      `const later = awaitedLater(p);\nawait ${race}.then(use, () => undefined);\n`,
      `const later = awaitedLater(p);\nconst wait = async () => {\n  await ${race};\n};\nawait wait().then(use, () => undefined);\n`,
      "notAwaited",
    ],
    [
      `const later = awaitedLater(p);\nawait Promise.allSettled([${race}]);\n`,
      `const later = awaitedLater(p);\nconst wait = async () => {\n  await ${race};\n};\nawait Promise.allSettled([wait()]);\n`,
      "notAwaited",
    ],
    [
      `import { within } from "./support.ts";\nconst later = awaitedLater(p);\nawait expect(within(later, 1000)).rejects.toThrow();\n`,
      `import { within } from "./support.ts";\nconst later = awaitedLater(p);\nconst wait = () => within(later, 1000);\nawait expect(wait()).rejects.toThrow();\n`,
      "notAwaited",
    ],
    [
      `const later = awaitedLater(p);\ntry {\n  await ${race};\n} catch {\n  use(1);\n}\n`,
      `const later = awaitedLater(p);\nconst wait = async () => {\n  await ${race};\n};\ntry {\n  await wait();\n} catch {\n  use(1);\n}\n`,
      "awaitedInBranch",
    ],
    // 결과의 거절이 전파되는 자리면 직접 쓴 것처럼 통과한다.
    [
      `const later = awaitedLater(p);\nawait ${race};\n`,
      `const later = awaitedLater(p);\nasync function wait() {\n  await ${race};\n}\nawait wait();\n`,
      `const later = awaitedLater(p);\nasync function inner() {\n  await ${race};\n}\nasync function outer() {\n  return await inner();\n}\nawait outer();\n`,
      `const later = awaitedLater(p);\nawait (async () => {\n  await ${race};\n})();\n`,
      `const later = awaitedLater(p);\nawait p.then(async () => {\n  await ${race};\n});\n`,
      null,
    ],
    [
      `const later = awaitedLater(p);\nawait expect(${race}).resolves.toBe(1);\n`,
      `const later = awaitedLater(p);\nconst wait = () => ${race};\nawait expect(wait()).resolves.toBe(1);\n`,
      null,
    ],
    [
      `const later = awaitedLater(p);\ntry {\n  await ${race};\n} catch {\n  await later.catch(() => undefined);\n}\n`,
      `const later = awaitedLater(p);\nconst wait = async () => {\n  await ${race};\n};\ntry {\n  await wait();\n} catch {\n  await later.catch(() => undefined);\n}\n`,
      null,
    ],
  ];
  for (const pair of pairs) {
    const kind = /** @type {string | null} */ pair.at(-1);
    for (const code of /** @type {string[]} */ pair.slice(0, -1))
      for (const place of testPlaces)
        if (kind === null)
          assert.deepEqual(
            await idsOf(laterImport + laterHead + code, place, laterRules),
            [],
            `${place}: ${code}`
          );
        else
          await reportedAs(
            laterImport + laterHead + code,
            place,
            laterRules,
            [diagnostic("tests/no-unawaited-later", kind)],
            `${place}: ${code}`
          );
  }
});

/** 모듈 const 하나(`declaration`)를 대역이 await 뒤에 읽는(`use`) 파일. */
const constRead = (declaration: string, use: string) =>
  `import { vi } from "vitest";\n${declaration}\nvi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal<typeof import("node:fs/promises")>();\n  return {\n    ...real,\n    readFile: async (file: string) => {\n      const text = await real.readFile(file, "utf8");\n      return ${use};\n    },\n  };\n});\n`;
/** 타입 정보가 붙는 자리(디스크에 있는 TypeScript 시험 코드 파일을 빌린다)와 붙지 않는 자리(없는 파일). */
const typedConstPlaces = [
  "apps/web/e2e/support/organization.ts",
  "packages/db/src/client.test.ts",
];
const untypedConstPlace = "apps/server/test/lint-sample.test.ts";

test("a module const whose type cannot change is not state the tests swap", async () => {
  const unchangeable: Record<string, [declaration: string, use: string]> = {
    "a string a call made": [
      `const label = String(process.pid);`,
      `text + label`,
    ],
    "an as-const object with a readonly array": [
      `const settings = { name: "a", list: ["b"] } as const;`,
      `settings.list.includes(text) ? settings.name : text`,
    ],
    "a function": [
      `const pick = (value: string) => value.trim();`,
      `pick(text)`,
    ],
    "a symbol": [
      `const marker: unique symbol = Symbol("m");`,
      `marker.description ?? text`,
    ],
  };
  for (const [shape, [declaration, use]] of Object.entries(unchangeable))
    for (const place of typedConstPlaces)
      assert.deepEqual(
        await lint(constRead(declaration, use), place, hoistedRules),
        [],
        `${place}: ${shape}`
      );
});

test("a module const whose type can change, or whose type is unknown, is state the tests swap", async () => {
  const changeable: Record<string, [declaration: string, use: string]> = {
    "a mutable object": [
      `const settings = { name: "a" };`,
      `settings.name + text`,
    ],
    "a map": [
      `const cache = new Map<string, string>();`,
      `cache.get(text) ?? text`,
    ],
    "an any value": [
      `const loose: any = JSON.parse("{}");`,
      `String(loose.name ?? text)`,
    ],
  };
  for (const [shape, [declaration, use]] of Object.entries(changeable))
    for (const place of typedConstPlaces)
      await reportedAs(
        constRead(declaration, use),
        place,
        hoistedRules,
        times(1, diagnostic("tests/hoisted-state-at-call", "late")),
        `${place}: ${shape}`
      );
  // 타입 정보가 없으면 바뀔 수 없음을 증명할 수 없어 칸이다.
  const withoutTypes: Record<string, [declaration: string, use: string]> = {
    "an as-const object": [
      `const settings = { name: "a" } as const;`,
      `settings.name + text`,
    ],
    "a string a call made": [
      `const label = String(process.pid);`,
      `text + label`,
    ],
  };
  for (const [shape, [declaration, use]] of Object.entries(withoutTypes))
    await reportedAs(
      constRead(declaration, use),
      untypedConstPlace,
      hoistedRules,
      times(1, diagnostic("tests/hoisted-state-at-call", "late")),
      `${untypedConstPlace}: ${shape}`
    );
});

test("state is judged the same whether it is declared with let, kept in a hoisted callback or reached through an exported helper", async () => {
  const head = `import { vi } from "vitest";\n`;
  const double = (body: string) =>
    `vi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal<typeof import("node:fs/promises")>();\n${body}\n});\n`;
  const lateRead = (use: string, before = "") =>
    double(
      `${before}  return {\n    ...real,\n    readFile: async (file: string) => {\n      const text = await real.readFile(file, "utf8");\n      return ${use};\n    },\n  };`
    );
  const reported = {
    "an exported helper a double calls after its await": `${head}const state = { x: "a" };\nexport function current() {\n  return state.x;\n}\n${lateRead("current() + text")}`,
    "a property written onto a function const": `${head}const pick = (value: string) => value;\npick.mode = "a";\n${lateRead("pick.mode + text")}`,
    "a global regular expression": `${head}const pattern = /x/g;\n${lateRead("String(pattern.test(text))")}`,
    "a let whose value a call made": `${head}const makeFaults = () => ({ x: "a" });\nlet faults = makeFaults();\nexport function reset() {\n  faults = makeFaults();\n}\n${lateRead("caught.x + text", "  const caught = faults;\n")}`,
    "an object behind a wide type": `${head}const settings: object = { name: "a" };\n${lateRead("String(settings) + text")}`,
    "a function exported by name": `${head}const state = { x: "a" };\nfunction make(real: { readFile: (file: string) => Promise<string> }) {\n  return {\n    readFile: async (file: string) => {\n      const text = await real.readFile(file);\n      return state.x + text;\n    },\n  };\n}\nexport { make };\n`,
    "a hoisted local a call made": `${head}const kept = vi.hoisted(() => {\n  const seen = new Array<string>().concat([]);\n  return { record: (file: string) => void seen.push(file) };\n});\n${double(`  return { ...real, readFile: async (file: string) => {\n    const { record } = kept;\n    record(file);\n    return real.readFile(file, "utf8");\n  } };`)}`,
  };
  for (const [shape, code] of Object.entries(reported))
    for (const place of typedConstPlaces)
      await reportedAs(
        code,
        place,
        hoistedRules,
        times(1, diagnostic("tests/hoisted-state-at-call", "late")),
        `${place}: ${shape}`
      );
});

test("an exported double the factory hands over and a let alias behind an assertion or a default are judged like the plain shapes", async () => {
  const exportedDouble = `${hoistedHead}export async function open(file) {\n  await work();\n  state.seen.push(file);\n}\nvi.mock("node:fs/promises", async (importOriginal) => ({ ...(await importOriginal()), open }));\n`;
  for (const place of testPlaces)
    await reportedAs(
      exportedDouble,
      place,
      hoistedRules,
      times(1, diagnostic("tests/hoisted-state-at-call", "late")),
      `${place}: an exported double the factory hands over`
    );
  const letAlias = (capture: string) =>
    `import { vi } from "vitest";\nlet race: { afterRename?: () => Promise<void> } | undefined;\nexport function setRace(next: typeof race) {\n  race = next;\n}\nvi.mock("node:fs/promises", async (importOriginal) => {\n  const real = await importOriginal<typeof import("node:fs/promises")>();\n  return {\n    ...real,\n    rename: async (from: string, to: string) => {\n      const current = ${capture};\n      await real.rename(from, to);\n      await current?.afterRename?.();\n    },\n  };\n});\n`;
  for (const capture of ["race as typeof race", "race ?? undefined", "race!"])
    for (const place of typedConstPlaces)
      await reportedAs(
        letAlias(capture),
        place,
        hoistedRules,
        times(1, diagnostic("tests/hoisted-state-at-call", "late")),
        `${place}: a let alias through ${capture}`
      );
});

test("an array is proven readonly only by the default library's ReadonlyArray, not by a declaration that shares its name", async () => {
  // 저장소가 같은 이름으로 선언하거나 넓힌 ReadonlyArray는 바꿀 수 있는 멤버를 가질 수 있어 증명이 아니다(이름으로 구조를 판정하지 않음).
  const augmented = `declare global {\n  interface ReadonlyArray<T> {\n    push(...items: T[]): number;\n  }\n}\nconst list: readonly string[] = ["a"];`;
  for (const place of typedConstPlaces) {
    await reportedAs(
      constRead(augmented, `list.join(",") + text`),
      place,
      hoistedRules,
      times(1, diagnostic("tests/hoisted-state-at-call", "late")),
      `${place}: a ReadonlyArray widened by the repository`
    );
    assert.deepEqual(
      await lint(
        constRead(
          `const list: readonly string[] = ["a"];`,
          `list.join(",") + text`
        ),
        place,
        hoistedRules
      ),
      [],
      `${place}: the default library's ReadonlyArray`
    );
  }
});
