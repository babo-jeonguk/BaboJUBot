import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { ownedTest } from "@babojubot/process/owned-test";
import {
  diagnostic,
  times,
  lintIdentifiers,
  ruleLinter,
} from "./lint-rule-testing.mjs";
import {
  productPlaces,
  onDiskPlaces,
  onDiskTypeScript,
  registration,
  fixtureOf,
  sourceOf,
} from "./lint-samples.ts";

const lint = ruleLinter(path.resolve(import.meta.dirname, ".."));
const { idsOf, reportedAs } = lintIdentifiers(lint);

const skippedCleanupRules = ["tests/no-skipped-cleanup"];

test("test code may not register a runner's cleanup hook", async () => {
  const shapes: Record<string, [code: string, places?: readonly string[]]> = {
    "one close in a hook": [`afterEach(() => server.close());\n`],
    "a Vitest hook under another name": [
      `import { afterAll as done } from "vitest";\ndone(clean);\n`,
    ],
    "a hook kept in a constant": [
      `import * as runner from "vitest";\nconst done = runner.afterAll;\ndone(clean);\n`,
    ],
    "a test's own finish hook": [
      `import { onTestFinished } from "vitest";\nonTestFinished(() => server.close());\n`,
    ],
    "a node:test hook under another name": [
      `import { after as atEnd } from "node:test";\natEnd(clean);\n`,
    ],
    "node:test's default export": [
      `import nodeTest from "node:test";\nnodeTest.after(clean);\n`,
    ],
    "a Playwright test a support file re-exports": [
      `import { test } from "./fixture.ts";\ntest.afterAll(clean);\n`,
    ],
    "a test extended in the same file": [
      `import { test as base } from "@playwright/test";\nconst settingsTest = base.extend({});\nsettingsTest.afterEach(clean);\n`,
    ],
    // Vitest는 준비 hook이 돌려준 함수를 정리로 부른다.
    "a cleanup a setup hook returns": [
      `import { beforeEach } from "vitest";\nbeforeEach(() => () => server.close());\n`,
    ],
    "a cleanup an async setup hook returns after its work": [
      `import { beforeAll } from "vitest";\nbeforeAll(async () => {\n  await server.listen();\n  return async () => {\n    await server.close();\n  };\n});\n`,
    ],
    "a cleanup a named setup returns on one path": [
      `import { beforeEach } from "vitest";\nconst arm = () => {\n  if (ready) return undefined;\n  return () => server.close();\n};\nbeforeEach(arm);\n`,
    ],
    "the suite's own close returned before each test": [
      `import { beforeEach } from "vitest";\nimport { runSuiteSetup } from "@babojubot/process/testing";\nbeforeEach(() => runSuiteSetup(async () => {}));\n`,
      onDiskTypeScript,
    ],
    // 등록을 도움 함수에 두어도, 그 함수가 받은 러너 문맥의 형으로 알아본다.
    "the context a node:test body receives": [
      `import { test } from "node:test";\ntest("closes", (t) => {\n  t.after(() => server.close());\n});\n`,
    ],
    "a context taken apart": [
      `import { test } from "node:test";\ntest("closes", ({ after: atEnd }) => {\n  atEnd(() => server.close());\n});\n`,
    ],
    "a helper given the runner's context": [
      `import type { TestContext } from "node:test";\nexport const closing = (t: TestContext) => t.after(clean);\n`,
      onDiskTypeScript,
    ],
    "the finish hook of a Vitest context": [
      `import { it } from "vitest";\nit("closes", ({ onTestFinished }) => {\n  onTestFinished(() => {});\n});\n`,
      ["packages/db/src/client.test.ts"],
    ],
  };
  for (const [shape, [code, places = onDiskPlaces]] of Object.entries(shapes))
    for (const place of places)
      await reportedAs(
        code,
        place,
        skippedCleanupRules,
        [registration],
        `${place}: ${shape}`
      );
});

ownedTest(
  "only the adapter that closes the owner's round registers a cleanup hook",
  "quick",
  async (owner) => {
    // 형 정보는 마지막으로 검사한 글을 그 파일의 내용으로 삼으므로, 다른 시험이 가져오는 이 파일에는 실제 내용을 준다.
    const { file: adapter, code } = await sourceOf(
      owner,
      new URL("../packages/process/src/test-folders.ts", import.meta.url)
    );
    await reportedAs(code, adapter, skippedCleanupRules, []);
    await reportedAs(
      code,
      "packages/db/src/client.test.ts",
      skippedCleanupRules,
      [registration]
    );
  }
);

test("a fixture may not stop at the first failing cleanup", async () => {
  const shapes: Record<string, [string, "skipped" | "caught"]> = {
    "two closes one after another": [
      fixtureOf(`    await server?.close();\n    await model?.close();\n`),
      "skipped",
    ],
    "a list of cleanups in a loop": [
      fixtureOf(
        `    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();\n`
      ),
      "skipped",
    ],
    "Promises that each close a server, in a loop": [
      fixtureOf(
        `    for (const server of servers)\n      await new Promise((resolve, reject) =>\n        server.close((error) => (error ? reject(error) : resolve()))\n      );\n`
      ),
      "skipped",
    ],
    "a folder removal before another removal": [
      fixtureOf(
        `    await removeFolder(root);\n    await Promise.all(attempts.map((dir) => removeFolder(dir)));\n`
      ),
      "skipped",
    ],
    "a close before a later wait": [
      fixtureOf(`    await gate?.close();\n    await settle();\n`),
      "skipped",
    ],
    "two closes in one try": [
      fixtureOf(
        `    try {\n      await server.close();\n      await model.close();\n    } catch (error) {\n      failures.push(error);\n    }\n`
      ),
      "caught",
    ],
    "a try around the whole loop": [
      fixtureOf(
        `    try {\n      for (const server of servers) await server.close();\n    } catch (error) {\n      failures.push(error);\n    }\n`
      ),
      "caught",
    ],
    "a later close nested in the same try": [
      fixtureOf(
        `    try {\n      await server.close();\n      if (model) {\n        await model.close();\n      }\n    } catch (error) {\n      failures.push(error);\n    }\n`
      ),
      "caught",
    ],
    "a fixture given with options": [
      `import { test as base } from "@playwright/test";\nexport const test = base.extend({\n  servers: [\n    async ({ page }, provide) => {\n      await provide(page);\n      await server.close();\n      await model.close();\n    },\n    { auto: true },\n  ],\n});\n`,
      "skipped",
    ],
  };
  for (const [shape, [code, kind]] of Object.entries(shapes))
    for (const place of onDiskPlaces)
      await reportedAs(
        code,
        place,
        skippedCleanupRules,
        [diagnostic("tests/no-skipped-cleanup", kind)],
        `${place}: ${shape}`
      );
});

test("cleanup goes through the owner, and a fixture may try every step or chain the steps that depend on each other", async () => {
  const allowed = [
    `owner.own(() => server.close(), "the server");\n`,
    `import { beforeEach } from "vitest";\nbeforeEach(() => owner.restore(() => double.reset(), "the double reset"));\n`,
    // 파일 전체의 자원: 준비가 돌려준 닫기를 러너가 끝에 부른다.
    `import { beforeAll } from "vitest";\nimport { runSuiteSetup } from "@babojubot/process/testing";\nbeforeAll(() => runSuiteSetup((owner) => share.prepare(owner)));\n`,
    // 함수가 아닌 값을 돌려주는 준비는 정리를 등록하지 않는다.
    `import { beforeEach } from "vitest";\nbeforeEach(() => [1, 2].length);\n`,
    // 이름이 같은 다른 함수는 러너의 등록이 아니다.
    `const after = (run) => run();\nafter(() => server.close());\n`,
    `import { afterAll } from "./schedule.ts";\nafterAll(() => server.close());\n`,
    `const flow = { after: (run) => run() };\nflow.after(() => server.close());\n`,
    fixtureOf(
      `    await attemptAll([() => server.close(), () => model.close()]);\n`
    ),
    // 그 폴더를 쓰는 서버를 끈 뒤에 지운다. 끄기가 실패하면 폴더를 남긴다. 폴더 지우기는 출처(공용 removeFolder)로 알아본다.
    `import { removeFolder } from "@babojubot/process/remove-folder";\n${fixtureOf(`    await server.close();\n    if (root) await removeFolder(root);\n`)}`,
    `import { removeFolder } from "@babojubot/process/remove-folder";\n${fixtureOf(`    try {\n      await server.stop();\n      await removeFolder(root);\n    } catch (error) {\n      failures.push(error);\n    }\n`)}`,
    fixtureOf(
      `    for (const server of servers)\n      try {\n        await server.close();\n      } catch (error) {\n        failures.push(error);\n      }\n    report(failures);\n`
    ),
    // 정리가 아닌 기다림과 정리 하나.
    fixtureOf(
      `    await Promise.all(preparations.splice(0));\n    await server?.close();\n`
    ),
    // 서로 다른 갈래의 정리는 한 번에 하나만 돈다.
    fixtureOf(
      `    if (remote) await remote.close();\n    else await local.close();\n`
    ),
    // return 뒤의 정리는 앞 정리와 이어지지 않는다.
    fixtureOf(
      `    if (shared) {\n      await shared.close();\n      return;\n    }\n    await own.close();\n`
    ),
    // `use` 앞의 정리는 준비의 일부다. 뒤에서는 실패를 모아 차례로 시도한다(apps/web/e2e/support/shared-settings.ts).
    `import { test as base } from "@playwright/test";\nexport const test = base.extend({\n  settings: async ({ page }, use) => {\n    await server.close();\n    await use(page);\n    for (const gate of gates) await attempt(gate.settle);\n    await attempt(() => restore(page));\n  },\n});\n`,
    // Playwright가 아닌 extend의 함수는 fixture가 아니다.
    `const schema = base.extend({\n  parse: async (value, use) => {\n    await use(value);\n    await a.close();\n    await b.close();\n  },\n});\n`,
  ];
  for (const code of allowed)
    for (const place of onDiskPlaces)
      assert.deepEqual(
        await idsOf(code, place, skippedCleanupRules),
        [],
        `${place}: ${code}`
      );
});

const closeErrorRules = ["tests/no-ignored-close-error"];

test("test code may not fulfil a Promise with the error of a Node server's close", async () => {
  const dropped = diagnostic("tests/no-ignored-close-error", "dropped");
  const shapes: Record<
    string,
    [code: string, places?: readonly string[], count?: number]
  > = {
    // 열리지 않았거나 이미 닫힌 서버면 오류 객체로 이행한다.
    "resolve given to close": [
      `import { createServer } from "node:net";\nconst server = createServer();\nawait new Promise((resolve) => server.close(resolve));\n`,
    ],
    "a callback that drops the error": [
      `import http from "node:http";\nconst server = http.createServer();\nawait new Promise((r) => server.close(() => r()));\n`,
    ],
    "a server a function returns": [
      `import http from "node:http";\nasync function occupy() {\n  const server = http.createServer();\n  return { server };\n}\nconst listener = await occupy();\nawait new Promise((resolve) => listener.server.close(resolve));\n`,
    ],
    // net.Server를 이어받는 다른 서버 모듈(tls·http2)도 같은 close 계약이다.
    "a tls server": [
      `import tls from "node:tls";\nconst server = tls.createServer({});\nawait new Promise((resolve) => server.close(resolve));\n`,
    ],
    "a renamed http2 server": [
      `import { createSecureServer as secure } from "node:http2";\nconst server = secure({});\nawait new Promise((resolve) => server.close(resolve));\n`,
    ],
    "a parameter typed as a server": [
      `import net from "node:net";\nexport const closing = (probe: net.Server) =>\n  new Promise<void>((resolve) => probe.close(() => resolve()));\n`,
      onDiskTypeScript,
    ],
    // 만든 곳이 이 파일에 없어도 같은 판정이다: 획득의 놓기가 받은 서버, 도움이 돌려준 서버.
    "a server the owner hands to its release": [
      `import http from "node:http";\nimport { testFolders } from "@babojubot/process/testing";\nconst owner = testFolders({ tier: "quick" });\nowner.acquire(\n  async () => http.createServer(),\n  (created) => new Promise<void>((resolve) => created.close(() => resolve()))\n);\n`,
      ["packages/db/src/client.test.ts"],
    ],
    "servers from typed lists": [
      `import http from "node:http";\nimport type { Server } from "node:net";\nconst servers: http.Server[] = [];\nconst wires: { server: Server }[] = [];\nfor (const wire of wires.splice(0)) await new Promise((resolve) => wire.server.close(resolve));\nvoid servers.map((server) => () => new Promise((resolve) => server.close(resolve)));\n`,
      onDiskTypeScript,
      2,
    ],
  };
  for (const [
    shape,
    [code, places = onDiskPlaces, count = 1],
  ] of Object.entries(shapes))
    for (const place of places)
      await reportedAs(
        code,
        place,
        closeErrorRules,
        times(count, dropped),
        `${place}: ${shape}`
      );
});

test("test code may reject with a close error and leave other close callbacks alone", async () => {
  const allowed = [
    `import http from "node:http";\nconst server = http.createServer();\nawait new Promise((resolve, reject) =>\n  server.close((error) => (error ? reject(error) : resolve()))\n);\n`,
    `import http from "node:http";\nconst server = http.createServer();\nawait new Promise((resolve) =>\n  server.close((error) => {\n    if (error) failures.push(error);\n    resolve();\n  })\n);\n`,
    // Node 서버의 close가 아닌 것: 성공만 알리는 close(dgram 소켓), 이름이 같은 다른 값.
    `import dgram from "node:dgram";\nconst socket = dgram.createSocket("udp4");\nawait new Promise((resolve) => socket.close(resolve));\n`,
    `const watcher = { close: (done) => done() };\nconst tls = { createServer: () => watcher };\nconst server = tls.createServer();\nawait new Promise((resolve) => server.close(resolve));\n`,
  ];
  for (const code of allowed)
    for (const place of onDiskPlaces)
      assert.deepEqual(
        await idsOf(code, place, closeErrorRules),
        [],
        `${place}: ${code}`
      );
});

test("product code may not fulfil a Promise with the error of a Node server's close", async () => {
  const shapes = [
    `import { createServer } from "node:net";\nconst server = createServer();\nawait new Promise((resolve) => server.close(resolve));\n`,
    `import http from "node:http";\nexport const stopping = (server: http.Server) =>\n  new Promise<void>((resolve) => server.close(() => resolve()));\n`,
  ];
  for (const code of shapes)
    for (const place of productPlaces)
      await reportedAs(
        code,
        place,
        closeErrorRules,
        [diagnostic("tests/no-ignored-close-error", "dropped")],
        `${place}: ${code}`
      );
  for (const place of productPlaces)
    assert.deepEqual(
      await idsOf(
        `import http from "node:http";\nexport const stopping = (server: http.Server) =>\n  new Promise<void>((resolve, reject) =>\n    server.close((error) => (error ? reject(error) : resolve()))\n  );\n`,
        place,
        closeErrorRules
      ),
      [],
      place
    );
});

test("scripts and fake programs may chain cleanups and ignore close errors", async () => {
  for (const place of [
    "scripts/lint-sample.mjs",
    "scripts/live/lint-sample.mjs",
    "packages/runtime/test-fixtures/lint-sample.mjs",
  ]) {
    const messages = await lint(
      `import http from "node:http";\nafterEach(async () => {\n  await a.close();\n  await b.close();\n});\nconst server = http.createServer();\nawait new Promise((resolve) => server.close(resolve));\n`,
      place,
      [...skippedCleanupRules, ...closeErrorRules]
    );
    assert.deepEqual(messages, [], place);
  }
});
