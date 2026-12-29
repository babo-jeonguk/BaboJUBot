import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import ts from "typescript";
import { accessShapes } from "./lint-access-shapes.mjs";
import {
  diagnostic,
  lintIdentifiers,
  ruleLinter,
} from "./lint-rule-testing.mjs";

const repository = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const lint = ruleLinter(repository);
const { idsOf } = lintIdentifiers(lint);

// 스크립트는 타입 정보로 검사하므로(scripts/tsconfig.json에 든 파일만) 있는 파일 자리를 빌린다.
const scriptPlaces = [
  "scripts/provider-live.mjs",
  "scripts/live/chaos-run.mjs",
  ".agents/scripts/run-worker.ts",
  ".agents/skills/reference-first/scripts/mock-llm.ts",
];
const scriptTestPlaces = Object.freeze([
  "scripts/gh-post.test.mjs",
  ".agents/scripts/check-worker-change.test.ts",
]);
const fakePlaces = Object.freeze([
  "packages/runtime/test-fixtures/replay.mjs",
  "packages/process/test-fixtures/lifeline.mjs",
  ".agents/scripts/test-fixtures/run-worker-clock.ts",
  "scripts/fixtures/test-exit-code/broken-setup.mjs",
  "apps/server/test/fixtures/fake-docker.ts",
  "apps/web/e2e/support/misbehaving-server.mjs",
]);

const scriptRules = {
  "@typescript-eslint/no-floating-promises": {
    messageId: "floating",
    reported: `import { readFile } from "node:fs/promises";\nreadFile("x");\n`,
    kept: `import { readFile } from "node:fs/promises";\nawait readFile("x");\n`,
  },
  "@typescript-eslint/no-misused-promises": {
    messageId: "voidReturnArgument",
    reported: `const work = async () => 1;\n[1].forEach(async () => {\n  await work();\n});\n`,
    kept: `const work = async () => 1;\nfor (const _ of [1]) await work();\n`,
  },
  "@typescript-eslint/no-deprecated": {
    messageId: "deprecatedWithReason",
    reported: `import { parse } from "node:url";\nparse("http://x");\n`,
    kept: `new URL("http://x");\n`,
  },
  "product/sync-command-timeout": {
    messageId: "missing",
    reported: `import { execFileSync } from "node:child_process";\nexecFileSync("git", ["status"]);\n`,
    kept: `import { execFileSync } from "node:child_process";\nexecFileSync("git", ["status"], { timeout: 10_000, killSignal: "SIGKILL" });\n`,
  },
  "product/no-ignored-error": {
    messageId: "unnamed",
    reported: `try {\n  JSON.parse("x");\n} catch {\n  console.log("not JSON");\n}\n`,
    kept: `try {\n  JSON.parse("x");\n} catch (error) {\n  if (!(error instanceof SyntaxError)) throw error;\n}\n`,
  },
  "product/no-silent-exit-status": {
    messageId: "folded",
    reported: `export const text = (result) => (result.status === 0 ? result.stdout.trim() : "");\n`,
    kept: `export const text = (result) => {\n  if (result.status !== 0) throw new Error(\`git failed (exit \${result.status}): \${result.stderr}\`);\n  return result.stdout.trim();\n};\n`,
  },
  "product/no-io-in-unreadable": {
    messageId: "io",
    reported: `import { readFileSync } from "node:fs";\nimport { orIfUnreadable } from "@babojubot/contracts";\nexport const read = (file) => orIfUnreadable(() => JSON.parse(readFileSync(file, "utf8")), undefined);\n`,
    kept: `import { readFileSync } from "node:fs";\nimport { orIfUnreadable } from "@babojubot/contracts";\nexport const read = (file) => {\n  const text = readFileSync(file, "utf8");\n  return orIfUnreadable(() => JSON.parse(text), undefined);\n};\n`,
  },
  eqeqeq: {
    messageId: "unexpected",
    reported: `export const same = (a, b) => a == b;\n`,
    kept: `export const same = (a, b) => a === b;\nexport const none = (a) => a == null;\n`,
  },
};

test("development scripts and fake programs get the product rules", async () => {
  for (const place of [...scriptPlaces, ...fakePlaces])
    for (const [rule, { messageId, reported, kept }] of Object.entries(
      scriptRules
    )) {
      assert.deepEqual(
        await idsOf(reported, place, [rule]),
        [diagnostic(rule, messageId)],
        `${place}: ${rule}`
      );
      assert.deepEqual(
        await lint(kept, place, [rule]),
        [],
        `${place}: ${kept}`
      );
    }
  // Promise 규칙과 동기 실행의 상한, 오류를 버리지 않는 규칙은 시험 파일에도 건다.
  const onTests = new Set([
    "@typescript-eslint/no-floating-promises",
    "@typescript-eslint/no-misused-promises",
    "product/sync-command-timeout",
  ]);
  for (const place of scriptTestPlaces)
    for (const [rule, { messageId, reported }] of Object.entries(scriptRules)) {
      const expected =
        rule === "product/no-ignored-error" || onTests.has(rule)
          ? [diagnostic(rule, messageId)]
          : [];
      assert.deepEqual(
        await idsOf(reported, place, [rule]),
        expected,
        `${place}: ${rule}`
      );
    }
});

test("development scripts and their tests may not drop a promise with void", async () => {
  const reported = `import { readFile } from "node:fs/promises";\nvoid readFile("x");\nvoid readFile("x").then((text) => console.log(text));\n`;
  const kept = `import { readFile } from "node:fs/promises";\nreadFile("x").then(\n  (text) => console.log(text),\n  (error) => console.error(error)\n);\n`;
  const rule = ["@typescript-eslint/no-floating-promises"];
  for (const place of [...scriptPlaces, ...scriptTestPlaces, ...fakePlaces]) {
    assert.deepEqual(
      await idsOf(reported, place, rule),
      [diagnostic(rule[0], "floating"), diagnostic(rule[0], "floating")],
      place
    );
    assert.deepEqual(await lint(kept, place, rule), [], place);
  }
});

// yaml은 루트 package.json의 devDependencies에 있고, left-pad는 선언되지 않았다.
test("development scripts and their tests import only declared packages", async () => {
  const reported = `import pad from "left-pad";\nexport const padded = pad("1", 3);\n`;
  const kept = `import { parse } from "yaml";\nexport const read = (text) => parse(text);\n`;
  const rule = ["product/no-undeclared-import"];
  for (const place of [...scriptPlaces, ...scriptTestPlaces]) {
    assert.deepEqual(
      await idsOf(reported, place, rule),
      [diagnostic("product/no-undeclared-import", "undeclared")],
      place
    );
    assert.deepEqual(await lint(kept, place, rule), [], `${place}: ${kept}`);
  }
});

test("development scripts do not drop the error an error listener receives", async () => {
  const reported = `export const watch = (child) => child.stdin.on("error", () => {});\n`;
  const kept = `import { isDisconnect } from "@babojubot/contracts";\nexport const watch = (child, record) =>\n  child.stdin.on("error", (error) => {\n    if (!isDisconnect(error)) record("stdin-error", { code: error.code });\n  });\n`;
  const rule = ["product/no-ignored-error"];
  for (const place of [...scriptPlaces, ...scriptTestPlaces, ...fakePlaces]) {
    assert.deepEqual(
      await idsOf(reported, place, rule),
      [diagnostic("product/no-ignored-error", "unnamed")],
      place
    );
    assert.deepEqual(await lint(kept, place, rule), [], `${place}: ${kept}`);
  }
});

const chainRule = ["product/no-cleanup-chain"];
// 시험 코드는 시험 전용 정리 규칙이 본다.
const chainPlaces = [
  "apps/server/src/app.ts",
  "packages/runtime/src/providers/claude.ts",
  ...scriptPlaces,
  ...fakePlaces,
];
const chainTestPlaces = [
  "packages/db/src/client.test.ts",
  "packages/process/src/test-cleanup.ts",
  ...scriptTestPlaces,
];

const chains = {
  "awaited cleanups in a finally": `export async function run(server, db) {\n  try {\n    await server.listen();\n  } finally {\n    await server.close();\n    await db.close();\n  }\n}\n`,
  "awaited cleanups in a catch": `export async function run(server, db) {\n  try {\n    await server.listen();\n  } catch (error) {\n    await server.close();\n    await db.close();\n    throw error;\n  }\n}\n`,
  "an optional cleanup followed by a folder removal": `import { rm } from "node:fs/promises";\nexport async function run(server, dir) {\n  try {\n    await server?.listen();\n  } finally {\n    await server?.close();\n    await rm(dir, { recursive: true, force: true });\n  }\n}\n`,
  "a cleanup followed by any other wait": `export async function run(service, events) {\n  try {\n    await service.start();\n  } finally {\n    await service.close();\n    await events;\n  }\n}\n`,
  "cleanups awaited in a loop": `export async function run(work, cleanups) {\n  try {\n    await work();\n  } finally {\n    for (const cleanup of cleanups) await cleanup();\n  }\n}\n`,
  "sync cleanups one after another": `import { closeSync, rmSync } from "node:fs";\nexport async function run(fd, dir) {\n  try {\n    await fd.sync();\n  } finally {\n    closeSync(fd);\n    rmSync(dir, { recursive: true, force: true });\n  }\n}\n`,
  "a sync cleanup before an awaited one": `import { rmSync } from "node:fs";\nexport async function run(server, dir) {\n  try {\n    await server.listen();\n  } catch (error) {\n    rmSync(dir, { recursive: true, force: true });\n    await server.close();\n    throw error;\n  }\n}\n`,
  "an awaited cleanup before a sync one": `import { rmSync } from "node:fs";\nexport async function run(server, dir) {\n  try {\n    await server.listen();\n  } finally {\n    await server.close();\n    rmSync(dir, { recursive: true, force: true });\n  }\n}\n`,
  "process.kill in a loop": `export async function run(work, pids) {\n  try {\n    await work();\n  } finally {\n    for (const pid of pids) process.kill(pid, "SIGKILL");\n  }\n}\n`,
};
const caughtChains = {
  "two cleanups in one try": `export async function run(server, db, report) {\n  try {\n    await server.listen();\n  } finally {\n    try {\n      await server.close();\n      await db.close();\n    } catch (error) {\n      report(error);\n    }\n  }\n}\n`,
  "two sync cleanups in one try": `import { closeSync, rmSync } from "node:fs";\nexport async function run(fd, dir, report) {\n  try {\n    await fd.sync();\n  } finally {\n    try {\n      closeSync(fd);\n      rmSync(dir, { force: true });\n    } catch (error) {\n      report(error);\n    }\n  }\n}\n`,
};
const keptChains = [
  `export async function run(server, db, report) {\n  try {\n    await server.listen();\n  } finally {\n    await server.close().catch(report);\n    await db.close().catch(report);\n  }\n}\n`,
  `export async function run(server, db, failures) {\n  try {\n    await server.listen();\n  } finally {\n    try {\n      await server.close();\n    } catch (error) {\n      failures.push(error);\n    }\n    try {\n      await db.close();\n    } catch (error) {\n      failures.push(error);\n    }\n  }\n}\n`,
  `export async function run(server) {\n  try {\n    await server.listen();\n  } finally {\n    await server.close();\n  }\n}\n`,
  // 정리를 모두 해 보고 실패를 함께 던진다.
  `import { attemptAll } from "@babojubot/contracts";\nexport async function run(work, removeAttemptFolder, a, b) {\n  try {\n    await work();\n  } finally {\n    await attemptAll([() => removeAttemptFolder(a), () => removeAttemptFolder(b)], "the attempt folders were not removed");\n  }\n}\n`,
  // 프로그램을 끈 뒤 그 폴더를 지운다(앞 단계가 끝나야 안전한 단계). 폴더 지우기는 출처(공용 removeFolder)로 알아본다.
  `import { removeFolder } from "@babojubot/process/remove-folder";\nexport async function run(child, dir, killProgram) {\n  try {\n    await child.done;\n  } finally {\n    await killProgram(child);\n    await removeFolder(dir);\n  }\n}\n`,
  `export async function run(a, b) {\n  try {\n    await a.listen();\n  } finally {\n    if (a.open) await a.close();\n    else await b.close();\n  }\n}\n`,
  `export async function run(service, closeServiceThenDrainEvents) {\n  try {\n    await service.start();\n  } finally {\n    await closeServiceThenDrainEvents();\n  }\n}\n`,
  `import { closeSync } from "node:fs";\nexport async function run(fd) {\n  try {\n    await fd.sync();\n  } finally {\n    closeSync(fd);\n  }\n}\n`,
  `import { closeSync, rmSync } from "node:fs";\nexport async function run(fd, dir, report) {\n  try {\n    await fd.sync();\n  } finally {\n    try {\n      closeSync(fd);\n    } catch (error) {\n      report(error);\n    }\n    rmSync(dir, { force: true });\n  }\n}\n`,
  `import { closeSync, rmSync } from "node:fs";\nexport async function run(fd, dir, continueAfterFailure, report) {\n  try {\n    await fd.sync();\n  } finally {\n    continueAfterFailure(() => closeSync(fd), report);\n    rmSync(dir, { force: true });\n  }\n}\n`,
];

/** @type {[Record<string, string>, string][]} */
const chainReports = [
  [chains, "skipped"],
  [caughtChains, "caught"],
];

test("cleanup chains in finally and catch blocks are reported in product code and scripts", async () => {
  for (const place of chainPlaces) {
    for (const [shapes, messageId] of chainReports)
      for (const [shape, code] of Object.entries(shapes))
        assert.deepEqual(
          await idsOf(code, place, chainRule),
          [diagnostic("product/no-cleanup-chain", messageId)],
          `${place}: ${shape}`
        );
    for (const code of keptChains)
      assert.deepEqual(
        await lint(code, place, chainRule),
        [],
        `${place}: ${code}`
      );
  }
  for (const place of chainTestPlaces)
    for (const code of Object.values(chains))
      assert.deepEqual(
        await lint(code, place, chainRule),
        [],
        `${place}: ${code}`
      );
});

// 한계: 실패 경로가 아닌 곳에서 앞 정리의 실패가 뒤 정리를 건너뛰는 것은 리뷰가 본다.
test("the cleanup chain rule does not see cleanups in a row outside a finally or catch", async () => {
  for (const place of chainPlaces)
    assert.deepEqual(
      await lint(
        `export async function shutdown(server, db) {\n  await server.close();\n  await db.close();\n}\n`,
        place,
        chainRule
      ),
      [],
      place
    );
});

const launchRule = ["product/no-direct-launch"];
const directLaunches = {
  "spawn imported by name": `import { spawn } from "node:child_process";\nspawn("x", []);\n`,
  "execFile renamed": `import { execFile as run } from "child_process";\nrun("x", [], () => {});\n`,
  "fork imported by name": `import { fork } from "node:child_process";\nfork("x.js");\n`,
  "exec imported by name": `import { exec } from "node:child_process";\nexec("x", () => {});\n`,
  "spawn from a namespace": `import * as cp from "node:child_process";\ncp.spawn("x", []);\n`,
  "execFile from the default import": `import cp from "node:child_process";\ncp.execFile("x", [], () => {});\n`,
  "a computed name on the module": `import * as cp from "node:child_process";\nconst name = "spawn";\ncp[name]("x", []);\n`,
  "cross-spawn called": `import spawn from "cross-spawn";\nspawn("x", []);\n`,
  "cross-spawn spawn": `import crossSpawn from "cross-spawn";\ncrossSpawn.spawn("x", []);\n`,
  "spawn re-exported": `export { spawn } from "node:child_process";\n`,
  "child_process re-exported whole": `export * from "node:child_process";\n`,
  "child_process imported at run time": `const cp = await import("node:child_process");\nvoid cp;\n`,
  "child_process from require": `import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nrequire("child_process");\n`,
  "child_process from a renamed createRequire": `import { createRequire as make } from "node:module";\nconst load = make(import.meta.url);\nconst { spawn } = load("node:child_process");\nspawn("x", []);\n`,
  "child_process from getBuiltinModule": `process.getBuiltinModule("node:child_process");\n`,
  "an alias of the module object": `import * as cp from "node:child_process";\nconst tools = cp;\ntools.spawn("x", []);\n`,
  "an alias of the cross-spawn function": `import crossSpawn from "cross-spawn";\nconst run = crossSpawn;\nrun("x", []);\n`,
};
const direct = diagnostic("product/no-direct-launch", "direct");
const loaded = diagnostic("product/no-direct-launch", "loaded");
const directLaunchReports = {
  "spawn imported by name": [direct],
  "execFile renamed": [direct],
  "fork imported by name": [direct],
  "exec imported by name": [direct],
  "spawn from a namespace": [direct],
  "execFile from the default import": [direct],
  "a computed name on the module": [direct],
  "cross-spawn called": [direct],
  "cross-spawn spawn": [direct],
  "spawn re-exported": [direct],
  "child_process re-exported whole": [direct],
  "child_process imported at run time": [loaded],
  "child_process from require": [loaded],
  "child_process from a renamed createRequire": [loaded],
  "child_process from getBuiltinModule": [loaded],
  "an alias of the module object": [direct],
  "an alias of the cross-spawn function": [direct],
};
const keptLaunches = [
  `import { execFileSync, spawnSync } from "node:child_process";\nexecFileSync("x", [], { timeout: 1000, killSignal: "SIGKILL" });\nspawnSync("x", [], { timeout: 1000, killSignal: "SIGKILL" });\n`,
  `import crossSpawn from "cross-spawn";\ncrossSpawn.sync("x", [], { timeout: 1000, killSignal: "SIGKILL" });\n`,
  `import type { ChildProcess } from "node:child_process";\nexport type Child = ChildProcess;\n`,
  `import { launchTree } from "@babojubot/process";\nconst tree = launchTree({ command: ["x"], args: [], cwd: ".", env: {}, stdio: "pipe" });\nawait tree.stop();\n`,
  `import * as cp from "node:child_process";\nvoid cp;\nexport function run(cp) {\n  cp.spawn("x", []);\n}\n`,
];
const launchPlaces = [
  "apps/server/src/app.ts",
  "packages/db/src/client.ts",
  "packages/runtime/src/providers/claude.ts",
  "packages/process/src/lease.ts",
  ...scriptPlaces,
];

test("long-running children are launched only through the shared launch", async () => {
  for (const place of launchPlaces) {
    for (const [shape, code] of Object.entries(directLaunches)) {
      if (place.endsWith(".mjs") && shape.includes("type")) continue;
      assert.deepEqual(
        await idsOf(code, place, launchRule),
        directLaunchReports[shape],
        `${place}: ${shape}`
      );
    }
    for (const code of keptLaunches) {
      if (place.endsWith(".mjs") && code.includes("import type")) continue;
      assert.deepEqual(
        await lint(code, place, launchRule),
        [],
        `${place}: ${code}`
      );
    }
  }
  for (const place of [
    "packages/process/src/supervised.ts",
    "packages/process/src/bounded-command.ts",
    "packages/runtime/src/providers/container.ts",
    ...chainTestPlaces,
    ...fakePlaces,
  ])
    for (const code of Object.values(directLaunches).filter(
      (each) => !each.includes("getBuiltinModule")
    ))
      assert.deepEqual(
        await lint(code, place, launchRule),
        [],
        `${place}: ${code}`
      );
});

const handPollRule = ["product/no-hand-poll"];
const handPolls = {
  "a renamed timer awaited in a while loop": `import { setTimeout as delay } from "node:timers/promises";\nwhile (!ready()) await delay(50);\n`,
  "a named timer awaited in a plain for loop": `import { setTimeout } from "node:timers/promises";\nfor (;;) {\n  if (done()) break;\n  await setTimeout(250);\n}\n`,
  "a namespaced timer awaited in a do-while loop": `import * as timers from "node:timers/promises";\ndo {\n  await timers.setTimeout(10);\n} while (!done());\n`,
  "a hand-written promise awaited in a while loop": `while (!done()) await new Promise((resolve) => setTimeout(resolve, 100));\n`,
  "a hand-written promise resolved from a timer callback": `while (!done()) await new Promise((r) => setTimeout(() => r(), 100));\n`,
  "a same-file arrow helper awaited in a while loop": `const sleep = (ms) => new Promise((r) => setTimeout(r, ms));\nwhile (!done()) await sleep(100);\n`,
  "a same-file function declaration helper awaited in a for loop": `function pause(ms) {\n  return new Promise((r) => setTimeout(r, ms));\n}\nfor (let i = 0; i < 5; i++) await pause(100);\n`,
  "scheduler.wait awaited in a while loop": `import { scheduler } from "node:timers/promises";\nwhile (!done()) await scheduler.wait(100);\n`,
  "a rejecting timer promise in Promise.race": `await Promise.race([work(), new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 100))]);\n`,
  "a rejecting timer promise with a kept timer in Promise.race": `let timer;\nawait Promise.race([\n  work(),\n  new Promise((_, reject) => {\n    timer = setTimeout(() => reject(new Error("late")), 100);\n  }),\n]);\nclearTimeout(timer);\n`,
  "a named rejecting timer promise in Promise.race": `const late = new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 100));\nawait Promise.race([work(), late]);\n`,
  "a timer that rejects directly in Promise.race": `await Promise.race([work(), new Promise((_, reject) => setTimeout(reject, 100, new Error("late")))]);\n`,
  "a timers/promises sleep chained to a throw in Promise.race": `import { setTimeout as delay } from "node:timers/promises";\nawait Promise.race([work(), delay(100).then(() => {\n  throw new Error("late");\n})]);\n`,
  "a rejecting timer promise in Promise.any": `await Promise.any([work(), new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 100))]);\n`,
  "a Date.now deadline in a while condition": `const deadline = Date.now() + 1000;\nwhile (Date.now() < deadline) {\n  if (await ready()) break;\n}\n`,
  "a performance.now deadline in a for condition": `const end = performance.now() + 1000;\nfor (; performance.now() < end; ) await next();\n`,
  "a Date.now deadline in a do-while condition": `const deadline = Date.now() + 1000;\ndo {\n  await next();\n} while (Date.now() < deadline);\n`,
  "a Date.now deadline checked in a loop body that throws": `const deadline = Date.now() + 1000;\nfor (;;) {\n  if (await ready()) return;\n  if (Date.now() > deadline) throw new Error("late");\n  await pause();\n}\n`,
  "a performance.now deadline checked in a loop body that breaks": `const end = performance.now() + 1000;\nwhile (!done()) {\n  if (performance.now() >= end) {\n    stop();\n    break;\n  }\n  await next();\n}\n`,
  "a Date.now deadline checked in a loop body that returns": `async function wait(deadline) {\n  do {\n    if (Date.now() > deadline) return false;\n  } while (!(await ready()));\n  return true;\n}\n`,
  "a Date.now deadline whose else branch throws in a loop body": `for (;;) {\n  if (Date.now() < deadline) await next();\n  else throw new Error("late");\n}\n`,
  "a performance.now deadline whose else block breaks in a loop body": `while (!done()) {\n  if (performance.now() < end) {\n    await next();\n  } else {\n    break;\n  }\n}\n`,
  "a Date.now read into a const just before a check that throws in a loop body": `for (;;) {\n  const now = Date.now();\n  if (now > deadline) throw new Error("late");\n  await pause();\n}\n`,
  "a Date.now const read once before a loop and compared in it": `const started = Date.now();\nfor (;;) {\n  const item = next();\n  if (item.at > started) break;\n}\n`,
  "a Date.now check whose break ends a switch case in a loop body": `while (!done()) {\n  switch (kind()) {\n    case "slow":\n      if (Date.now() > late) break;\n      slow.push(item);\n  }\n  await next();\n}\n`,
  "a Date.now const of the outer function checked in a loop of an inner one": `const started = Date.now();\nasync function wait() {\n  for (;;) {\n    if (started > limit) return;\n    await next();\n  }\n}\n`,
  "a Date.now check whose else branch only records in a loop body": `while (!done()) {\n  if (Date.now() < late) await next();\n  else slow.push(item);\n}\n`,
  "a Date.now read in a loop body": `while (!done()) {\n  stamps.push(Date.now());\n  await next();\n}\n`,
  "a Date.now check in a loop body that only records": `while (!done()) {\n  if (Date.now() > late) slow.push(item);\n  await next();\n}\n`,
  "a Date.now check that exits a callback inside a loop": `while (!done()) {\n  items.forEach((item) => {\n    if (Date.now() > late) return;\n    item();\n  });\n  await next();\n}\n`,
  "a Date.now check that exits outside any loop": `if (Date.now() > deadline) throw new Error("late");\n`,
  "a timer awaited in a for-of loop": `import { setTimeout as delay } from "node:timers/promises";\nfor (const item of items) await delay(10);\n`,
  "a sleep outside any loop": `import { setTimeout as delay } from "node:timers/promises";\nawait delay(10);\n`,
  "a timer awaited by a callback inside a loop": `import { setTimeout as delay } from "node:timers/promises";\nwhile (!done()) {\n  items.forEach(async () => {\n    await delay(1);\n  });\n  await next();\n}\n`,
  "a race with no timer member": `await Promise.race([a(), b()]);\n`,
  "a timer member that resolves in Promise.race": `await Promise.race([work(), new Promise((r) => setTimeout(r, 100))]);\n`,
  "an injected clock awaited in a while loop": `async function poll(timers) {\n  while (!done()) await new Promise((r) => timers.setTimeout(r, 10));\n}\n`,
  "the shared polling helpers used once each": `import { pollFor, boundedBy } from "@babojubot/process/test-cleanup";\nawait pollFor(async () => (done() ? true : undefined), { intervalMs: 10, timers });\nawait boundedBy(async () => 1, { ms: 100, expired: () => new Error("late"), timers });\n`,
};
const handPollReports = {
  "a renamed timer awaited in a while loop": [
    diagnostic("product/no-hand-poll", "loop"),
  ],
  "a named timer awaited in a plain for loop": [
    diagnostic("product/no-hand-poll", "loop"),
  ],
  "a namespaced timer awaited in a do-while loop": [
    diagnostic("product/no-hand-poll", "loop"),
  ],
  "a hand-written promise awaited in a while loop": [
    diagnostic("product/no-hand-poll", "loop"),
  ],
  "a hand-written promise resolved from a timer callback": [
    diagnostic("product/no-hand-poll", "loop"),
  ],
  "a same-file arrow helper awaited in a while loop": [
    diagnostic("product/no-hand-poll", "loop"),
  ],
  "a same-file function declaration helper awaited in a for loop": [
    diagnostic("product/no-hand-poll", "loop"),
  ],
  "scheduler.wait awaited in a while loop": [
    diagnostic("product/no-hand-poll", "loop"),
  ],
  "a rejecting timer promise in Promise.race": [
    diagnostic("product/no-hand-poll", "race"),
  ],
  "a rejecting timer promise with a kept timer in Promise.race": [
    diagnostic("product/no-hand-poll", "race"),
  ],
  "a named rejecting timer promise in Promise.race": [
    diagnostic("product/no-hand-poll", "race"),
  ],
  "a timer that rejects directly in Promise.race": [
    diagnostic("product/no-hand-poll", "race"),
  ],
  "a timers/promises sleep chained to a throw in Promise.race": [
    diagnostic("product/no-hand-poll", "race"),
  ],
  "a rejecting timer promise in Promise.any": [
    diagnostic("product/no-hand-poll", "race"),
  ],
  "a Date.now deadline in a while condition": [
    diagnostic("product/no-hand-poll", "deadline"),
  ],
  "a performance.now deadline in a for condition": [
    diagnostic("product/no-hand-poll", "deadline"),
  ],
  "a Date.now deadline in a do-while condition": [
    diagnostic("product/no-hand-poll", "deadline"),
  ],
  "a Date.now deadline checked in a loop body that throws": [
    diagnostic("product/no-hand-poll", "deadline"),
  ],
  "a performance.now deadline checked in a loop body that breaks": [
    diagnostic("product/no-hand-poll", "deadline"),
  ],
  "a Date.now deadline checked in a loop body that returns": [
    diagnostic("product/no-hand-poll", "deadline"),
  ],
  "a Date.now deadline whose else branch throws in a loop body": [
    diagnostic("product/no-hand-poll", "deadline"),
  ],
  "a performance.now deadline whose else block breaks in a loop body": [
    diagnostic("product/no-hand-poll", "deadline"),
  ],
  "a Date.now read into a const just before a check that throws in a loop body":
    [diagnostic("product/no-hand-poll", "deadline")],
  "a Date.now const read once before a loop and compared in it": [],
  "a Date.now check whose break ends a switch case in a loop body": [],
  "a Date.now const of the outer function checked in a loop of an inner one":
    [],
  "a Date.now check whose else branch only records in a loop body": [],
  "a Date.now read in a loop body": [],
  "a Date.now check in a loop body that only records": [],
  "a Date.now check that exits a callback inside a loop": [],
  "a Date.now check that exits outside any loop": [],
  "a timer awaited in a for-of loop": [],
  "a sleep outside any loop": [],
  "a timer awaited by a callback inside a loop": [],
  "a race with no timer member": [],
  "a timer member that resolves in Promise.race": [],
  "an injected clock awaited in a while loop": [],
  "the shared polling helpers used once each": [],
};

test("hand-written polling loops and timer races are refused in tool scripts", async () => {
  const place = "scripts/provider-live.mjs";
  for (const [shape, code] of Object.entries(handPolls))
    assert.deepEqual(
      await idsOf(code, place, handPollRule),
      handPollReports[shape],
      `${place}: ${shape}`
    );
  for (const other of ["scripts/live/chaos-scenes.mjs", ...fakePlaces])
    assert.deepEqual(
      await idsOf(
        handPolls["a Date.now deadline checked in a loop body that throws"],
        other,
        handPollRule
      ),
      handPollReports["a Date.now deadline checked in a loop body that throws"],
      `${other}: a Date.now deadline checked in a loop body that throws`
    );
});

const numberRule = ["product/no-number-signal"];
const numberSignals = {
  "process.kill with a signal": `export function stop(pid) {\n  process.kill(pid, "SIGTERM");\n}\n`,
  "process.kill without a signal": `export function stop(pid) {\n  process.kill(pid);\n}\n`,
  "process.kill with a computed signal": `export function stop(pid, signal) {\n  process.kill(pid, signal);\n}\n`,
  "process.kill through a computed name": `export function stop(pid) {\n  process["kill"](pid, "SIGKILL");\n}\n`,
  "taskkill by execFileSync": `import { execFileSync } from "node:child_process";\nexecFileSync("taskkill", ["/F", "/PID", "42"], { timeout: 1000, killSignal: "SIGKILL" });\n`,
  "kill by spawnSync": `import { spawnSync } from "node:child_process";\nspawnSync("kill", ["-9", "42"], { timeout: 1000, killSignal: "SIGKILL" });\n`,
  "pkill by runCommand": `import { runCommand } from "@babojubot/process";\nawait runCommand("pkill", ["-f", "x"], { limitMs: 1000 });\n`,
  "pkill by readCommand": `import { readCommand } from "@babojubot/process";\nawait readCommand("pkill", ["-f", "x"], { limitMs: 1000, maxOutputBytes: 10 });\n`,
  "kill in a command line": `import { execSync } from "node:child_process";\nexecSync("kill -9 42", { timeout: 1000, killSignal: "SIGKILL" });\n`,
  "kill through runForAnswer": `import { runForAnswer } from "@babojubot/process";\nawait runForAnswer({ command: ["kill", "-9", "42"], args: [], cwd: ".", env: {}, limitMs: 1000, maxOutputBytes: 10, overflow: "stop" }, () => {});\n`,
  "kill through runTree": `import { runTree } from "@babojubot/process";\nawait runTree({ command: ["kill", "-9", "42"], args: [], cwd: ".", env: {}, limitMs: 1000, maxOutputBytes: 10, overflow: "stop" });\n`,
  "kill through ownedTreeRun": `import { ownedTreeRun } from "@babojubot/process/test-cleanup";\nawait ownedTreeRun(owner, { command: ["kill", "-9", "42"], args: [], cwd: ".", env: {}, limitMs: 1000 }, "a kill");\n`,
  "taskkill through launchTree": `import { launchTree } from "@babojubot/process";\nconst tree = launchTree({ command: ["taskkill", "/F", "/PID", "42"], args: [], cwd: ".", env: {}, stdio: "pipe" });\nawait tree.stop();\n`,
  "kill by an absolute path": `import { execFileSync } from "node:child_process";\nexecFileSync("/bin/kill", ["-9", "42"], { timeout: 1000, killSignal: "SIGKILL" });\n`,
  "taskkill.exe by a Windows path": `import { execFileSync } from "node:child_process";\nexecFileSync("C:\\\\Windows\\\\System32\\\\taskkill.exe", ["/F", "/PID", "42"], { timeout: 1000, killSignal: "SIGKILL" });\n`,
  "an absolute kill in a command line": `import { execSync } from "node:child_process";\nexecSync("/usr/bin/pkill -f x", { timeout: 1000, killSignal: "SIGKILL" });\n`,
  "pkill through a renamed runCommand": `import { runCommand as run } from "@babojubot/process";\nawait run("pkill", ["-f", "x"], { limitMs: 1000 });\n`,
  "process.kill through an alias": `const proc = process;\nexport function stop(pid) {\n  proc.kill(pid, "SIGTERM");\n}\n`,
  "signal 0": `export function alive(pid) {\n  process.kill(pid, 0);\n}\n`,
  "a signal to itself": `process.kill(process.pid, "SIGTERM");\n`,
  "a signal to a group": `export function stop(group) {\n  process.kill(-group, "SIGTERM");\n}\n`,
  "a caught signal": `export function alive(pid) {\n  try {\n    process.kill(pid, 0);\n    return true;\n  } catch {\n    return false;\n  }\n}\n`,
  "process.kill handed over": `export const stopAll = (pids) => pids.map(process.kill);\n`,
  "process.kill bound": `export const stop = process.kill.bind(process);\n`,
  "process.kill under another name": `const end = process.kill;\nexport const stop = (pid) => end(pid);\n`,
  "process.kill through an optional access": `export const stop = (pid) => process?.kill?.(pid);\n`,
  "process.kill through the global object": `export const stop = (pid) => globalThis.process.kill(pid);\n`,
  "kill taken out of process": `const { kill } = process;\nexport const stop = (pid) => kill(pid);\n`,
  "kill assigned out of process": `let end;\n({ kill: end } = process);\nexport const stop = (pid) => end(pid);\n`,
  "kill imported": `import { kill } from "node:process";\nexport const stop = (pid) => kill(pid);\n`,
  "kill imported under another name": `import { kill as end } from "process";\nexport const stop = (pid) => end(pid);\n`,
  "kill passed on": `export { kill } from "node:process";\n`,
  "kill of the default import": `import proc from "node:process";\nexport const stop = (pid) => proc.kill(pid);\n`,
  "kill of the namespace import": `import * as proc from "node:process";\nexport const stop = (pid) => proc.kill(pid);\n`,
  "kill taken from a dynamic import": `const { kill: end } = await import("node:process");\nexport const stop = (pid) => end(pid);\n`,
  "kill later in a command line": `import { execSync } from "node:child_process";\nexecSync("sleep 1; kill -9 42", { timeout: 2000, killSignal: "SIGKILL" });\n`,
  "kill through a shell": `import { runCommand } from "@babojubot/process";\nawait runCommand("/bin/sh", ["-c", "test -d x && kill -9 42"], { limitMs: 1000 });\n`,
  "kill through a shell whose options are written together": `import { runCommand } from "@babojubot/process";\nawait runCommand("bash", ["-lc", "kill -9 42"], { limitMs: 1000 });\n`,
  "a program text that signals": `import { runCommand } from "@babojubot/process";\nawait runCommand(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"], { limitMs: 1000 });\n`,
  "a program text in a constant":
    'import { launchTree } from "@babojubot/process";\nconst name = String(Date.now());\nconst program = `console.log(${name}); process.kill(process.ppid);`;\nconst tree = launchTree({ command: [process.execPath, "-e", program], args: [], cwd: ".", env: {}, stdio: "pipe" });\nawait tree.stop();\n',
  "a program file that signals": `import { writeFile } from "node:fs/promises";\nawait writeFile("fake.mjs", "process.kill(process.pid);");\n`,
  "what a held program does": `export const code = (lifelines) => lifelines.hold("child", "process.kill(process.pid);");\n`,
};
const numberSearches = {
  "pgrep by readCommand": `import { readCommand } from "@babojubot/process";\nawait readCommand("pgrep", ["-f", "x"], { limitMs: 1000, maxOutputBytes: 10 });\n`,
  "tasklist by execFileSync": `import { execFileSync } from "node:child_process";\nexecFileSync("tasklist.exe", [], { timeout: 1000, killSignal: "SIGKILL" });\n`,
  "a ps of every process": `import { runTree } from "@babojubot/process";\nawait runTree({ command: ["/usr/bin/ps", "-A"], args: [], cwd: ".", env: {}, limitMs: 1000, maxOutputBytes: 10, overflow: "stop" });\n`,
  "a ps whose arguments follow the command": `import { runTree } from "@babojubot/process";\nawait runTree({ command: ["ps"], args: ["-eo", "pid,args"], cwd: ".", env: {}, limitMs: 1000, maxOutputBytes: 10, overflow: "stop" });\n`,
  "a ps whose arguments are not shown": `import { readCommand } from "@babojubot/process";\nexport const ask = (args) => readCommand("ps", args, { limitMs: 1000, maxOutputBytes: 10 });\n`,
  "a ps in a command line": `import { execSync } from "node:child_process";\nexecSync("ps aux | grep x", { timeout: 1000, killSignal: "SIGKILL" });\n`,
};
const keptNumberCalls = [
  `export function stop(child) {\n  child.kill("SIGTERM");\n}\n`,
  `export async function stop(tree) {\n  await tree.stop();\n}\n`,
  `import { cleanThroughSupervisor } from "@babojubot/process/recovery";\nawait cleanThroughSupervisor({ lease: "x" });\n`,
  `import { execFileSync } from "node:child_process";\nexecFileSync("ps", ["-o", "lstart=", "-p", "42"], { timeout: 1000, killSignal: "SIGKILL" });\n`,
  `import { runTree } from "@babojubot/process";\nawait runTree({ command: ["ps"], args: ["-o", "lstart=", "-p", "42"], cwd: ".", env: {}, limitMs: 1000, maxOutputBytes: 10, overflow: "stop" });\n`,
  `import { runCommand } from "@babojubot/process";\nawait runCommand("docker", ["ps", "-aq"], { limitMs: 1000 });\n`,
  `import { runCommand } from "@babojubot/process";\nawait runCommand("/bin/sh", ["-c", "echo kill pgrep"], { limitMs: 1000 });\n`,
  // 띄우지 않는 글과 이름이 같은 다른 것.
  `export const title = "process.kill and pgrep are not used";\n`,
  `export function stop(process) {\n  process.kill();\n}\n`,
  `export let end;\nexport function take(process) {\n  ({ kill: end } = process);\n}\n`,
  `export let own;\n({ pid: own } = process);\n`,
  `import { pid } from "node:process";\nexport const own = () => pid;\n`,
  `import { launchTree } from "@babojubot/process";\nconst tree = launchTree({ command: [process.execPath, "-e", "1"], args: [], cwd: ".", env: {}, stdio: "pipe" });\nawait tree.stop();\n`,
  `export function run(spawn) {\n  spawn("kill", ["-9", "42"]);\n}\n`,
];

/**
 * lint의 `launcherKind`는 패키지의 어느 입구에서 가져온 이름이든 실행 입구 후보로 보므로 모든 입구를 본다. 모듈을 불러오지 않는 까닭:
 * 시험 준비 입구(`./launcher-setup`)는 불러오는 순간 vitest 훅을 걸고 `./testing`은 vitest 안에서만 쓰는 도움이라 node:test에서는 불러올 수 없다.
 */
function processPackageFunctions() {
  const packageFolder = path.join(repository, "packages/process");
  const { exports } = JSON.parse(
    readFileSync(path.join(packageFolder, "package.json"), "utf8")
  );
  const entries = Object.entries(exports).map(([entry, file]) => ({
    entry,
    file: path.join(packageFolder, file),
  }));
  const config = ts.getParsedCommandLineOfConfigFile(
    path.join(packageFolder, "tsconfig.json"),
    {},
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} }
  );
  assert.ok(config, "packages/process/tsconfig.json could not be read");
  const program = ts.createProgram(
    entries.map(({ file }) => file),
    config.options
  );
  const checker = program.getTypeChecker();
  /** @type {Map<string, string>} */
  const functions = new Map();
  for (const { entry, file } of entries) {
    const source = program.getSourceFile(file);
    assert.ok(source, `the entry ${entry} (${file}) was not found`);
    const module = checker.getSymbolAtLocation(source);
    for (const symbol of module ? checker.getExportsOfModule(module) : []) {
      const target =
        symbol.flags & ts.SymbolFlags.Alias
          ? checker.getAliasedSymbol(symbol)
          : symbol;
      if (!(target.flags & ts.SymbolFlags.Value)) continue;
      const type = checker.getTypeOfSymbol(target);
      if (
        type.getCallSignatures().length + type.getConstructSignatures().length
      )
        functions.set(symbol.name, entry);
    }
  }
  return functions;
}

test("every function the process package exports is classified as a launcher or not", async () => {
  const { processLaunchers, processNonLaunchers } =
    await import("./eslint-product-rules.mjs");
  const functions = processPackageFunctions();
  assert.ok(
    functions.size > 0,
    "no function exported by @babojubot/process was found; the look itself is broken"
  );
  for (const [name, entry] of functions)
    assert.ok(
      processLaunchers.has(name) || processNonLaunchers.includes(name),
      `${name} is exported by @babojubot/process (${entry}) but not classified for product/no-number-signal`
    );
  for (const name of [...processLaunchers.keys(), ...processNonLaunchers])
    assert.ok(
      functions.has(name),
      `${name} is classified for product/no-number-signal but no entry of @babojubot/process exports it as a function`
    );
  for (const name of processNonLaunchers)
    assert.ok(
      !processLaunchers.has(name),
      `${name} is classified both as a launcher and not`
    );
});

test("signalling a process by its number and searching for one are left to the supervisor", async () => {
  for (const place of [
    "apps/server/src/app.ts",
    "packages/runtime/src/providers/recovery.ts",
    "packages/process/src/lease.ts",
    ...scriptPlaces,
    ...fakePlaces,
    ...chainTestPlaces,
    "apps/web/e2e/support/server-process.ts",
    "packages/process/src/test-cleanup.ts",
  ]) {
    for (const [messageId, shapes] of Object.entries({
      signal: numberSignals,
      search: numberSearches,
    }))
      for (const [shape, code] of Object.entries(shapes))
        assert.deepEqual(
          await idsOf(code, place, numberRule),
          [diagnostic("product/no-number-signal", messageId)],
          `${place}: ${shape}`
        );
    for (const code of keptNumberCalls)
      assert.deepEqual(
        await lint(code, place, numberRule),
        [],
        `${place}: ${code}`
      );
  }
});

const boundedRule = ["product/bounded-command"];
const softCommands = {
  "an async execFile": `import { execFile } from "node:child_process";\nexecFile("ps", [], { timeout: 1000 }, () => {});\n`,
  "an async exec": `import { exec } from "node:child_process";\nexec("ps", () => {});\n`,
  "execFile from a namespace": `import * as cp from "node:child_process";\ncp.execFile("ps", [], () => {});\n`,
  "a spawn with a timeout": `import { spawn } from "node:child_process";\nspawn("csc", [], { stdio: "ignore", timeout: 1000 });\n`,
  "a renamed spawn with a timeout": `import { spawn as run } from "node:child_process";\nrun("csc", [], { timeout: 1000 });\n`,
  "execFile taken from a dynamic import": `const { execFile } = await import("node:child_process");\nexecFile("ps", [], () => {});\n`,
  "spawn taken from getBuiltinModule": `const { spawn } = process.getBuiltinModule("node:child_process");\nspawn("csc", [], { timeout: 1000 });\n`,
  "a const alias of execFile": `import { execFile } from "node:child_process";\nconst run = execFile;\nrun("ps", [], () => {});\n`,
};
const softCommandReports = {
  "an async execFile": "callback",
  "an async exec": "callback",
  "execFile from a namespace": "callback",
  "a spawn with a timeout": "timeout",
  "a renamed spawn with a timeout": "timeout",
  "execFile taken from a dynamic import": "callback",
  "spawn taken from getBuiltinModule": "timeout",
  "a const alias of execFile": "callback",
};
// 막지 않는 모양: timeout 없는 spawn(끝은 boundChild가 맡음), 시한에 강제 종료하는 동기 실행, 짧은 명령 실행 함수.
const boundedCommands = [
  `import { spawn } from "node:child_process";\nimport { boundChild } from "./bounded-command.ts";\nawait boundChild(spawn("csc", [], { stdio: "ignore" }), { limitMs: 1000 });\n`,
  `import { execFileSync } from "node:child_process";\nexecFileSync("ps", [], { timeout: 1000, killSignal: "SIGKILL" });\n`,
  `import { runCommand } from "./bounded-command.ts";\nawait runCommand("ps", [], { limitMs: 1000 });\n`,
  `import { execFile } from "node:child_process";\nvoid execFile;\nexport function run(execFile) {\n  execFile("ps", [], () => {});\n}\n`,
];

const pgCtlRule = ["product/no-pg-ctl-run"];
/** 제품에서 `pg_ctl`이 문구가 아닌 곳에 쓰인 모양. */
const pgCtlRuns = [
  `const { pg_ctl: pgCtl } = await getBinaries();\nawait runCommand(pgCtl, ["stop"], { limitMs: 1 });\n`,
  `const { pg_ctl } = await getBinaries();\nlaunchTree({ command: [pg_ctl], args: [] });\n`,
  `await runCommand((await getBinaries()).pg_ctl, ["status"], { limitMs: 1 });\n`,
  `await runCommand((await getBinaries())["pg_ctl"], ["status"], { limitMs: 1 });\n`,
  `const { pg_ctl: pgCtl } = await getBinaries();\nawait runCommand(\`\${pgCtl}\`, ["stop"], { limitMs: 1 });\n`,
  `await runCommand("pg_ctl", ["stop"], { limitMs: 1 });\n`,
  `await runCommand("/usr/lib/postgresql/bin/pg_ctl", ["stop"], { limitMs: 1 });\n`,
  `await runCommand(\`/usr/lib/postgresql/bin/pg_ctl\`, ["stop"], { limitMs: 1 });\n`,
  `await runCommand((await getBinaries())[\`pg_ctl\`], ["status"], { limitMs: 1 });\n`,
  `await runCommand("C:\\\\pgsql\\\\bin\\\\PG_CTL.EXE", ["stop"], { limitMs: 1 });\n`,
];

test("product code names pg_ctl only in the text it tells the user", async () => {
  for (const code of pgCtlRuns) {
    for (const place of [
      "packages/db/src/embedded.ts",
      "apps/server/src/main.ts",
    ])
      assert.deepEqual(
        await idsOf(code, place, pgCtlRule),
        [diagnostic("product/no-pg-ctl-run", "run")],
        `${place}: ${code}`
      );
    assert.deepEqual(
      await idsOf(code, "packages/db/src/testing.ts", pgCtlRule),
      [],
      code
    );
  }
  assert.deepEqual(
    await idsOf(
      `const { postgres, pg_ctl: pgCtl } = await getBinaries();\nexport const manual = \`Stop it with: "\${pgCtl}" stop\`;\nlaunchTree({ command: [postgres], args: [] });\n`,
      "packages/db/src/embedded.ts",
      pgCtlRule
    ),
    []
  );
});

test("launch owners end short commands at their time limit", async () => {
  for (const place of [
    "packages/process/src/supervised.ts",
    "packages/runtime/src/providers/recovery.ts",
  ]) {
    for (const [shape, code] of Object.entries(softCommands))
      assert.deepEqual(
        await idsOf(code, place, boundedRule),
        [diagnostic("product/bounded-command", softCommandReports[shape])],
        `${place}: ${shape}`
      );
    for (const code of boundedCommands)
      assert.deepEqual(
        await lint(code, place, boundedRule),
        [],
        `${place}: ${code}`
      );
  }
  // 실행 소유 파일 밖은 직접 띄우기 규칙(product/no-direct-launch)이 막는다.
  for (const place of ["apps/server/src/app.ts", ...chainTestPlaces])
    for (const code of Object.values(softCommands))
      assert.deepEqual(
        await lint(code, place, boundedRule),
        [],
        `${place}: ${code}`
      );
});

const scopeRule = ["product/package-import-scope"];

test("other modules reach runtime and the process package only through their listed entry points", async () => {
  const refused = [
    [
      "packages/db/src/client.ts",
      `import { createConnection } from "@babojubot/runtime";\nvoid createConnection;\n`,
      "none",
    ],
    [
      "packages/db/src/client.ts",
      `import { runCommand } from "@babojubot/runtime/bounded-command";\nvoid runCommand;\n`,
      "none",
    ],
    [
      "packages/db/src/client.test.ts",
      `import { removeFolder } from "@babojubot/runtime/remove-folder";\nvoid removeFolder;\n`,
      "none",
    ],
    [
      "packages/db/src/client.ts",
      `import { lifelineHolder } from "@babojubot/process/test-cleanup";\nvoid lifelineHolder;\n`,
      "outside",
    ],
    [
      "packages/db/src/client.ts",
      `import { cleanThroughSupervisor } from "@babojubot/process/recovery";\nvoid cleanThroughSupervisor;\n`,
      "outside",
    ],
    [
      "scripts/provider-live.mjs",
      `import { acquireLifelines } from "@babojubot/runtime/lifelines";\nvoid acquireLifelines;\n`,
      "outside",
    ],
    [
      ".agents/scripts/run-worker.ts",
      `export { removeFolder } from "@babojubot/runtime/remove-folder";\n`,
      "outside",
    ],
    [
      ".agents/scripts/run-worker.ts",
      `import { leaseVariable } from "@babojubot/process/recovery";\nvoid leaseVariable;\n`,
      "outside",
    ],
    [
      "apps/server/src/app.ts",
      `const recovery = await import("@babojubot/process/recovery");\nvoid recovery;\n`,
      "outside",
    ],
    [
      "apps/server/src/dispatcher.ts",
      `import { TreeLaunchRefused } from "@babojubot/runtime/launch";\nvoid TreeLaunchRefused;\n`,
      "outside",
    ],
    [
      "apps/server/src/app.ts",
      `import { testFolders } from "@babojubot/process/testing";\nvoid testFolders;\n`,
      "outside",
    ],
    [
      "apps/server/src/app.ts",
      `import { createTestDatabase } from "@babojubot/db/testing";\nvoid createTestDatabase;\n`,
      "outside",
    ],
    [
      "apps/server/src/app.ts",
      `import { withClient } from "@babojubot/db/admin";\nvoid withClient;\n`,
      "outside",
    ],
    [
      "apps/server/src/app.ts",
      `import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nvoid load("@babojubot/db/admin");\n`,
      "outside",
    ],
    [
      "apps/server/src/app.ts",
      `import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nconst { supervisorBoot } = load("@babojubot/process/recovery");\nvoid supervisorBoot;\n`,
      "outside",
    ],
    [
      "apps/server/src/app.ts",
      `import { createRequire } from "node:module";\nvoid createRequire(import.meta.url).resolve("@babojubot/process/recovery");\n`,
      "outside",
    ],
    [
      "apps/server/src/app.ts",
      `import { createRequire as make } from "node:module";\nconst load = make(import.meta.url);\nconst { supervisorBoot } = load("@babojubot/process/recovery");\nvoid supervisorBoot;\n`,
      "outside",
    ],
    [
      "apps/server/src/app.ts",
      `import * as nodeModule from "node:module";\nvoid nodeModule.createRequire(import.meta.url)("@babojubot/db/admin");\n`,
      "outside",
    ],
    [
      "scripts/live/chaos-run.mjs",
      `void require("@babojubot/runtime/testing");\n`,
      "outside",
    ],
    [
      "packages/runtime/src/providers/process.ts",
      `import { leaseVariable } from "@babojubot/process/recovery";\nvoid leaseVariable;\n`,
      "outside",
    ],
    [
      "packages/process/src/clock.ts",
      `import { supervisorBoot } from "@babojubot/process/recovery";\nvoid supervisorBoot;\n`,
      "outside",
    ],
    [
      "packages/process/src/clock.ts",
      `import { supervisorBoot } from "./recovery.ts";\nvoid supervisorBoot;\n`,
      "outside",
    ],
    [
      "packages/process/src/clock.ts",
      `import { lifelineHolder } from "./test-cleanup";\nvoid lifelineHolder;\n`,
      "outside",
    ],
    [
      "packages/runtime/src/providers/claude.ts",
      `import { fakeDeclarations } from "../testing.ts";\nvoid fakeDeclarations;\n`,
      "outside",
    ],
    [
      "packages/runtime/src/providers/claude.ts",
      `import { fakeDeclarations } from "@babojubot/runtime/testing";\nvoid fakeDeclarations;\n`,
      "outside",
    ],
    [
      "packages/db/src/approvals.ts",
      `import { withClient } from "./admin.ts";\nvoid withClient;\n`,
      "outside",
    ],
    [
      "packages/db/src/approvals.ts",
      `import startTestCluster from "@babojubot/db/test-cluster";\nvoid startTestCluster;\n`,
      "outside",
    ],
    [
      "packages/runtime/src/providers/claude.ts",
      `import { supervisorBoot } from "../../../process/src/recovery.ts";\nvoid supervisorBoot;\n`,
      "outside",
    ],
    [
      "packages/runtime/src/providers/container.test.ts",
      `import { separateCleanup } from "@babojubot/process/separate-cleanup";\nvoid separateCleanup;\n`,
      "outside",
    ],
    [
      "packages/files/src/folder.test.ts",
      `const { separateCleanup } = await import("@babojubot/process/separate-cleanup");\nvoid separateCleanup;\n`,
      "outside",
    ],
    [
      "packages/db/src/client.test.ts",
      `import { separateCleanup } from "@babojubot/process/separate-cleanup";\nvoid separateCleanup;\n`,
      "outside",
    ],
    // 시험이 응답을 읽는 입구는 어느 제품 코드도 가져오지 않는다.
    ...[
      "apps/server/src/app.ts",
      "apps/web/src/api.ts",
      "packages/db/src/approvals.ts",
      "packages/runtime/src/providers/claude.ts",
    ].map((place) => [
      place,
      `import { answered } from "@babojubot/contracts/testing";\nvoid answered;\n`,
      "outside",
    ]),
    [
      "packages/contracts/src/organization.ts",
      `import { answered } from "./testing.ts";\nvoid answered;\n`,
      "outside",
    ],
    // 화면 제품 코드는 DB·runtime·프로세스 바탕의 타입도 가져오지 않는다. 화면 시험은 DB 패키지에서 끝 확인의 입구만 쓴다.
    ...[
      `import type { Database } from "@babojubot/db";\nexport type Shown = Database;\n`,
      `import type { ClusterEnd } from "@babojubot/db/admin";\nexport type Shown = ClusterEnd;\n`,
      `const db = await import("@babojubot/db");\nvoid db;\n`,
      `import type { Clock } from "@babojubot/process";\nexport type Shown = Clock;\n`,
      `import type { AgentRuntime } from "@babojubot/runtime";\nexport type Shown = AgentRuntime;\n`,
    ].map((code) => ["apps/web/src/api.ts", code, "none"]),
    ...[
      "apps/web/e2e/support/server-process.ts",
      "apps/web/e2e/home.spec.ts",
    ].flatMap((place) =>
      ["@babojubot/db", "@babojubot/db/testing"].map((entry) => [
        place,
        `import * as db from "${entry}";\nvoid db;\n`,
        "outside",
      ])
    ),
    // 소유자의 회차를 열고 닫는 것은 러너 어댑터 모듈의 일이다.
    ...[
      "apps/web/e2e/home.spec.ts",
      "apps/server/test/lint-sample.test.ts",
      "packages/db/src/client.test.ts",
      "scripts/lint-sample.test.mjs",
    ].map((place) => [
      place,
      `import { tieredRounds } from "@babojubot/process/test-runner-adapter";\nvoid tieredRounds;\n`,
      "outside",
    ]),
  ];
  for (const [place, code, messageId] of refused)
    assert.deepEqual(
      await idsOf(code, place, scopeRule),
      [diagnostic("product/package-import-scope", messageId)],
      `${place}: ${code}`
    );
  const kept = [
    ...[
      "apps/web/e2e/support/server-process.ts",
      "apps/web/e2e/home.spec.ts",
    ].map((place) => [
      place,
      `import { awaitClusterEnd } from "@babojubot/db/admin";\nimport { openClusterEnd } from "@babojubot/db/cluster-end";\nimport { entryState } from "@babojubot/process/test-support";\nvoid [awaitClusterEnd, openClusterEnd, entryState];\n`,
    ]),
    [
      "packages/db/src/embedded.ts",
      `import { runCommand } from "@babojubot/process";\nvoid runCommand;\n`,
    ],
    [
      "apps/server/src/app.ts",
      `import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nconst { launchTree } = load("@babojubot/process");\nvoid launchTree;\n`,
    ],
    [
      "packages/db/src/client.test.ts",
      `import { removeFolder } from "@babojubot/process/remove-folder";\nimport { lifelineHolder } from "@babojubot/process/test-cleanup";\nimport { testFolders } from "@babojubot/process/testing";\nvoid [removeFolder, lifelineHolder, testFolders];\n`,
    ],
    [
      "scripts/live/chaos-run.mjs",
      `import { sharedVariables } from "@babojubot/runtime";\nimport { launchTree, runCommand } from "@babojubot/process";\nimport { lifelineHolder } from "@babojubot/process/test-cleanup";\nvoid [sharedVariables, launchTree, runCommand, lifelineHolder];\n`,
    ],
    [
      "apps/server/src/app.ts",
      `import { prepareJobObjectLauncher } from "@babojubot/process";\nimport { recoverProviderProcesses } from "@babojubot/runtime";\nvoid [prepareJobObjectLauncher, recoverProviderProcesses];\n`,
    ],
    [
      "packages/runtime/src/providers/attempt-folder.ts",
      `import { removeFolder } from "@babojubot/process/remove-folder";\nvoid removeFolder;\n`,
    ],
    [
      "packages/runtime/src/providers/process-leftovers-support.ts",
      `import { separateCleanup } from "@babojubot/process/separate-cleanup";\nvoid separateCleanup;\n`,
    ],
    [
      "packages/runtime/src/providers/container.test.ts",
      `import { testFolders } from "@babojubot/process/testing";\nimport { ownedTest } from "@babojubot/process/owned-test";\nvoid [testFolders, ownedTest];\n`,
    ],
    [
      "packages/runtime/src/providers/recovery.ts",
      `import { leaseVariable, supervisorBoot } from "@babojubot/process/recovery";\nvoid [leaseVariable, supervisorBoot];\n`,
    ],
    [
      "packages/process/src/index.ts",
      `export { launchTree } from "./launch.ts";\n`,
    ],
    [
      "packages/process/src/clock.ts",
      `import { leaseVariable } from "./lease.ts";\nimport { recordFile } from "./supervised.ts";\nvoid [leaseVariable, recordFile];\n`,
    ],
    [
      "packages/process/src/clock.ts",
      `import { launchTree } from "@babojubot/process";\nimport { removeFolder } from "./remove-folder.ts";\nvoid [launchTree, removeFolder];\n`,
    ],
    [
      "packages/db/src/approvals.ts",
      `import * as db from "./index.ts";\nvoid db;\n`,
    ],
    [
      "packages/runtime/src/providers/recovery.test.ts",
      `import { leaseVariable } from "@babojubot/process/recovery";\nvoid leaseVariable;\n`,
    ],
    [
      "scripts/gh-post.test.mjs",
      `import { acquireLifelines } from "@babojubot/process/lifelines";\nvoid acquireLifelines;\n`,
    ],
  ];
  for (const [place, code] of kept)
    assert.deepEqual(
      await lint(code, place, scopeRule),
      [],
      `${place}: ${code}`
    );
});

const entryRule = ["product/package-entry-only"];

test("other workspace packages are imported only through their exported entries", async () => {
  const refused = [
    [
      "scripts/live/chaos-run.mjs",
      `import { attemptAll } from "../../packages/contracts/src/failure.ts";\nvoid attemptAll;\n`,
      "relative",
    ],
    [
      "scripts/provider-live.mjs",
      `import { startServer } from "../apps/server/src/index.ts";\nvoid startServer;\n`,
      "relative",
    ],
    [
      "scripts/provider-live.mjs",
      `import { createConnection } from "../packages/runtime/src/index.ts";\nvoid createConnection;\n`,
      "relative",
    ],
    [
      "scripts/live/chaos-run.mjs",
      `const { withClient } = await import("../../packages/db/src/client.ts");\nvoid withClient;\n`,
      "relative",
    ],
    [
      ".agents/scripts/run-worker.ts",
      `export { attemptAll } from "../../packages/contracts/src/failure.ts";\n`,
      "relative",
    ],
    [
      "apps/server/src/app.ts",
      `import { openDatabase } from "../../../packages/db/src/client.ts";\nvoid openDatabase;\n`,
      "relative",
    ],
    [
      "packages/runtime/src/providers/process.ts",
      `import { leaseVariable } from "../../../process/src/lease.ts";\nvoid leaseVariable;\n`,
      "relative",
    ],
    [
      "packages/db/src/client.ts",
      `import { runRecord } from "../../runtime/src/providers/recovery.ts";\nvoid runRecord;\n`,
      "relative",
    ],
    [
      "apps/server/test/support.ts",
      `import { createTestDatabase } from "../../../packages/db/src/testing.ts";\nvoid createTestDatabase;\n`,
      "relative",
    ],
    [
      "packages/db/src/client.test.ts",
      `import { planRunStart } from "../../core/src/run.ts";\nvoid planRunStart;\n`,
      "relative",
    ],
    [
      "scripts/provider-live.mjs",
      `import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nload("../packages/db/src/client.ts");\n`,
      "relative",
    ],
    [
      "scripts/provider-live.mjs",
      `import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nvoid load.resolve("@babojubot/db/src/schema.ts");\n`,
      "unexported",
    ],
    [
      "scripts/live/chaos-run.mjs",
      `import { createRequire } from "node:module";\nvoid createRequire(import.meta.url)("../../apps/server/src/index.ts");\n`,
      "relative",
    ],
    [
      "scripts/live/chaos-run.mjs",
      `import nodeModule from "node:module";\nvoid nodeModule.createRequire(import.meta.url).resolve("../../packages/contracts/src/failure.ts");\n`,
      "relative",
    ],
    [
      "scripts/live/chaos-run.mjs",
      `void require("../../packages/db/src/client.ts");\n`,
      "relative",
    ],
    [
      "scripts/live/chaos-run.mjs",
      `void require.resolve("../../packages/db/package.json");\n`,
      "relative",
    ],
    [
      "apps/web/src/api.ts",
      `import { attemptAll } from "@babojubot/contracts/src/failure.ts";\nvoid attemptAll;\n`,
      "unexported",
    ],
    [
      "apps/server/test/support.ts",
      `import { createTestDatabase } from "@babojubot/db/src/testing.ts";\nvoid createTestDatabase;\n`,
      "unexported",
    ],
    [
      "scripts/provider-live.mjs",
      `import { launchTree } from "@babojubot/runtime/launch";\nvoid launchTree;\n`,
      "unexported",
    ],
    [
      "packages/process/src/lease.ts",
      `import { recordFile } from "@babojubot/process/src/supervised.ts";\nvoid recordFile;\n`,
      "unexported",
    ],
  ];
  for (const [place, code, messageId] of refused)
    assert.deepEqual(
      await idsOf(code, place, entryRule),
      [diagnostic("product/package-entry-only", messageId)],
      `${place}: ${code}`
    );
  const kept = [
    [
      "scripts/live/chaos-run.mjs",
      `import { attemptAll } from "@babojubot/contracts";\nimport { removeFolder } from "@babojubot/process/remove-folder";\nvoid [attemptAll, removeFolder];\n`,
    ],
    [
      "apps/server/test/support.ts",
      `import { createTestDatabase } from "@babojubot/db/testing";\nvoid createTestDatabase;\n`,
    ],
    [
      "scripts/live/chaos-run.mjs",
      `import { withClient } from "@babojubot/db/admin";\nvoid withClient;\n`,
    ],
    [
      "scripts/provider-live.mjs",
      `import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nvoid load.resolve("drizzle-orm");\nvoid load("@babojubot/db");\nvoid require("./live/check-server.mjs");\n`,
    ],
    [
      "packages/db/src/client.test.ts",
      `import { openDatabase } from "./client.ts";\nimport { eq } from "drizzle-orm";\nvoid [openDatabase, eq];\n`,
    ],
    [
      "packages/runtime/src/providers/claude.ts",
      `import { createConnection } from "../index.ts";\nvoid createConnection;\n`,
    ],
    [
      "scripts/provider-live.mjs",
      `import { withCheckServer } from "./live/check-server.mjs";\nvoid withCheckServer;\n`,
    ],
  ];
  for (const [place, code] of kept)
    assert.deepEqual(
      await lint(code, place, entryRule),
      [],
      `${place}: ${code}`
    );
});

const failureMessageRule = ["product/failure-message"];

test("a failure's text is taken only through failureMessage", async () => {
  const report = [diagnostic("product/failure-message", "copied")];
  const copies = {
    "in a template": `export const text = (error) =>\n  \`failed: \${error instanceof Error ? error.message : String(error)}\`;\n`,
    "of a member": `export const text = (failure) =>\n  failure.cause instanceof Error ? failure.cause.message : String(failure.cause);\n`,
    "by a string key": `export const text = (error) =>\n  error instanceof Error ? error["message"] : String(error);\n`,
  };
  const places = [
    "apps/web/src/api.ts",
    "packages/process/src/supervisor.ts",
    "packages/runtime/test-fixtures/acp-simulator.ts",
    "packages/runtime/src/providers/process.test.ts",
    "apps/server/test/support.ts",
    "scripts/live/chaos-run.mjs",
    "scripts/ci-job-failures.mjs",
    ".agents/scripts/run-worker.ts",
    "docker/runner/relay.mjs",
  ];
  for (const place of places)
    for (const [shape, code] of Object.entries(copies))
      assert.deepEqual(
        await idsOf(code, place, failureMessageRule),
        report,
        `${place}: ${shape}`
      );
  const globals = {
    Error: (ref) =>
      `export const text = (error) =>\n  error instanceof ${ref} ? error.message : String(error);\n`,
    String: (ref) =>
      `export const text = (error) =>\n  error instanceof Error ? error.message : ${ref}(error);\n`,
  };
  for (const [global, use] of Object.entries(globals))
    for (const { shape, code, same } of accessShapes({
      value: { global, path: [] },
      use,
    }))
      assert.deepEqual(
        await idsOf(code, "scripts/live/chaos-run.mjs", failureMessageRule),
        same ? report : [],
        `${global} ${shape}`
      );
  const kept = {
    "its own text for another value": `export const text = (error) =>\n  error instanceof Error ? error.message : "unknown";\n`,
    "the text of another value": `export const text = (error, value) =>\n  error instanceof Error ? error.message : String(value);\n`,
    "the message of another failure": `export const text = (error) =>\n  error instanceof Error ? error.cause.message : String(error);\n`,
    "another field": `export const text = (error) =>\n  error instanceof Error ? error.name : String(error);\n`,
    "a class of its own": `class Gone extends Error {}\nexport const text = (error) =>\n  error instanceof Gone ? error.message : String(error);\n`,
  };
  for (const [shape, code] of Object.entries(kept))
    assert.deepEqual(
      await idsOf(code, "scripts/live/chaos-run.mjs", failureMessageRule),
      [],
      shape
    );
});

const collectingRule = ["product/no-failure-collecting"];

test("failures are collected only through attemptAll, attemptEach and combinedFailure", async () => {
  const collected = {
    "a loop that pushes caught errors": `export async function run(steps) {\n  const failures = [];\n  for (const step of steps)\n    try {\n      await step();\n    } catch (error) {\n      failures.push(error);\n    }\n  return failures;\n}\n`,
    "a helper that pushes a caught error": `const failures = [];\nexport const attempt = async (step) => {\n  try {\n    await step();\n  } catch (problem) {\n    failures.push(problem);\n  }\n};\n`,
    "a .catch handler that pushes": `const failures = [];\nexport const close = (db) => db.close().catch((closing) => failures.push(closing));\n`,
    "a .then rejection handler that pushes": `const failures = [];\nexport const close = (db) => db.close().then(() => true, (closing) => { failures.push(closing); return false; });\n`,
    "a wrapped error with the cause": `export async function remove(folder, failures) {\n  try {\n    await folder.remove();\n  } catch (error) {\n    failures.push(new Error(\`could not remove \${folder.path}\`, { cause: error }));\n  }\n}\n`,
    "the error inside an object": `export async function run(step, results) {\n  try {\n    await step();\n  } catch (error) {\n    results.push({ step: "x", error });\n  }\n}\n`,
    "the error inside an array": `export async function run(step, results) {\n  try {\n    await step();\n  } catch (error) {\n    results.push(["x", error]);\n  }\n}\n`,
    "the error inside a template": `export async function run(step, lines) {\n  try {\n    await step();\n  } catch (error) {\n    lines.push(\`step failed: \${error}\`);\n  }\n}\n`,
    unshift: `export async function run(step, failures) {\n  try {\n    await step();\n  } catch (error) {\n    failures.unshift(error);\n  }\n}\n`,
    splice: `export async function run(step, failures) {\n  try {\n    await step();\n  } catch (error) {\n    failures.splice(0, 0, error);\n  }\n}\n`,
    "an index assignment": `export async function run(step, failures) {\n  try {\n    await step();\n  } catch (error) {\n    failures[failures.length] = error;\n  }\n}\n`,
    "an alias of the error": `export async function run(step, failures) {\n  try {\n    await step();\n  } catch (error) {\n    const wrapped = new Error("step failed", { cause: error });\n    const again = wrapped;\n    failures.push(again);\n  }\n}\n`,
    "a .catch handler that pushes a wrapped error": `const failures = [];\nexport const close = (db) => db.close().catch((closing) => failures.push(new Error("close", { cause: closing })));\n`,
    "a Map of caught errors": `export function settle(pids, lookups, look) {\n  for (const pid of pids)\n    try {\n      look(pid);\n    } catch (error) {\n      lookups.set(pid, error);\n    }\n}\n`,
    "a Set of caught errors": `export async function run(steps, seen) {\n  for (const step of steps)\n    try {\n      await step();\n    } catch (error) {\n      seen.add(error);\n    }\n}\n`,
    "a named handler passed to .catch": `export async function close(server, db) {\n  const failures = [];\n  const keep = (error) => failures.push(error);\n  await server.close().catch(keep);\n  await db.close().catch(keep);\n  return failures;\n}\n`,
    "a named handler passed as a rejection": `export async function close(db) {\n  const failures = [];\n  function keep(error) {\n    failures.push(new Error("close", { cause: error }));\n  }\n  await db.close().then(undefined, keep);\n  return failures;\n}\n`,
    "a named handler called in catch": `const failures = [];\nconst keep = (problem) => {\n  failures.push(problem);\n};\nexport async function run(step) {\n  try {\n    await step();\n  } catch (error) {\n    keep(error);\n  }\n}\n`,
    "a continueAfterFailure report that pushes": `import { continueAfterFailure } from "@babojubot/contracts";\nexport function stop(pids, kill, failures) {\n  for (const pid of pids)\n    continueAfterFailure(\n      () => kill(pid),\n      (error) => failures.push(error)\n    );\n}\n`,
    "a flag set by a named handler": `export function stop(startup) {\n  let failed = false;\n  const fail = (error) => {\n    failed = true;\n    console.error("shutdown failed", error);\n  };\n  return (async () => {\n    const started = await startup.catch(fail);\n    await started?.server.close().catch(fail);\n    await started?.db.close().catch(fail);\n    return failed;\n  })();\n}\n`,
    "a flag set by inline handlers": `export async function close(server, db, report) {\n  let failed = false;\n  await server.close().catch((error) => {\n    failed = true;\n    report(error);\n  });\n  await db.close().catch((error) => {\n    failed = true;\n    report(error);\n  });\n  return !failed;\n}\n`,
    "a flag set in catch clauses": `export async function finish(relay, tree) {\n  let broken = false;\n  try {\n    await relay.close();\n  } catch (error) {\n    broken = true;\n    console.error(error);\n  }\n  try {\n    await tree.stop();\n  } catch (error) {\n    broken = true;\n    console.error(error);\n  }\n  return broken;\n}\n`,
    "a counter of failures": `import { continueAfterFailure } from "@babojubot/contracts";\nexport async function clean(server, pids, kill) {\n  const cleanup = { problems: 0 };\n  try {\n    await server.dispose();\n  } catch (error) {\n    cleanup.problems++;\n    console.error(error);\n  }\n  for (const pid of pids)\n    continueAfterFailure(\n      () => kill(pid),\n      (error) => {\n        cleanup.problems += 1;\n        console.error(error);\n      }\n    );\n  return cleanup;\n}\n`,
    "an AggregateError built by hand": `export async function open(start, stop) {\n  try {\n    return await start();\n  } catch (error) {\n    await stop().catch((stopping) => {\n      throw new AggregateError([error, stopping], "did not start and stopping failed");\n    });\n    throw error;\n  }\n}\n`,
    "an AggregateError of kept failures": `export async function run(body, cleanUp) {\n  let failure;\n  try {\n    await body();\n  } catch (error) {\n    failure = error;\n  }\n  const problems = await cleanUp();\n  if (problems.length > 0)\n    throw AggregateError(failure ? [failure, ...problems] : problems, "cleanup failed");\n  if (failure) throw failure;\n}\n`,
    "text joined from failures": `export function check(a, b) {\n  let report = "";\n  try {\n    a();\n  } catch (error) {\n    report += \`a: \${error}\`;\n  }\n  try {\n    b();\n  } catch (error) {\n    report += \`b: \${error}\`;\n  }\n  return report;\n}\n`,
  };
  const collectedAs = {
    "a loop that pushes caught errors": "collected",
    "a helper that pushes a caught error": "collected",
    "a .catch handler that pushes": "collected",
    "a .then rejection handler that pushes": "collected",
    "a wrapped error with the cause": "collected",
    "the error inside an object": "collected",
    "the error inside an array": "collected",
    "the error inside a template": "collected",
    unshift: "collected",
    splice: "collected",
    "an index assignment": "collected",
    "an alias of the error": "collected",
    "a .catch handler that pushes a wrapped error": "collected",
    "a Map of caught errors": "collected",
    "a Set of caught errors": "collected",
    "a named handler passed to .catch": "collected",
    "a named handler passed as a rejection": "collected",
    "a named handler called in catch": "collected",
    "a continueAfterFailure report that pushes": "collected",
    "a flag set by a named handler": "flagged",
    "a flag set by inline handlers": "flagged",
    "a flag set in catch clauses": "flagged",
    "a counter of failures": "flagged",
    "an AggregateError built by hand": "combined",
    "an AggregateError of kept failures": "combined",
    "text joined from failures": "flagged",
  };
  const places = [
    "apps/server/src/app.ts",
    "packages/runtime/src/providers/claude.ts",
    "scripts/live/chaos-run.mjs",
    "packages/runtime/test-fixtures/replay.mjs",
    "packages/runtime/src/providers/process.test.ts",
    "apps/server/test/support.ts",
  ];
  for (const place of places)
    for (const [shape, code] of Object.entries(collected))
      assert.deepEqual(
        await idsOf(code, place, collectingRule),
        [diagnostic("product/no-failure-collecting", collectedAs[shape])],
        `${place}: ${shape}`
      );
  const kept = [
    `import { attemptAll, attemptEach, combinedFailure } from "@babojubot/contracts";\nexport async function run(steps, error) {\n  await attemptAll(steps, "x");\n  const failures = await attemptEach(steps);\n  throw combinedFailure([error, ...failures], "y");\n}\n`,
    `export function read(text, seen) {\n  try {\n    return JSON.parse(text);\n  } catch (error) {\n    seen.push(text);\n    throw error;\n  }\n}\n`,
    `export const watch = (hub, events) => hub.subscribe((event) => events.push(event));\n`,
    `import { attemptEach } from "@babojubot/contracts";\nexport const remove = (folder) => attemptEach([async () => {\n  try {\n    await folder.remove();\n  } catch (error) {\n    throw new Error("could not remove", { cause: error });\n  }\n}]);\n`,
    // 결과표는 성공과 실패를 같은 값으로 만들어 한 곳에서 기록한다.
    `export async function scene(body, results) {\n  results.push(await body().then((outcome) => outcome, (error) => ({ failed: error })));\n}\n`,
    `export async function run(step, attempts) {\n  try {\n    await step();\n  } catch (error) {\n    attempts.push("failed");\n    throw error;\n  }\n}\n`,
    // 한 실패의 결과를 값으로 기록한다(한 자리에서 갈래마다 대입).
    `export async function scene(run) {\n  let outcome;\n  let reason;\n  try {\n    outcome = await run();\n  } catch (error) {\n    if (error instanceof RangeError) {\n      outcome = "not_run";\n      reason = error;\n    } else {\n      outcome = "failed";\n      reason = error;\n    }\n  }\n  return { outcome, reason };\n}\n`,
    // 기록하고 다시 던진다. 실패는 이어지지 않으므로 모으지 않는다.
    `export async function open(resume, start) {\n  let sessionError;\n  try {\n    await resume();\n  } catch (error) {\n    if (error instanceof RangeError) sessionError = error;\n    throw error;\n  }\n  try {\n    await start();\n  } catch (error) {\n    if (error instanceof RangeError) sessionError = error;\n    throw error;\n  }\n  return sessionError;\n}\n`,
    // 끝남(성공·실패 모두)을 표시하는 처리기. 실패 자리는 하나다.
    `export function watch(answer) {\n  const seen = { settled: false };\n  const done = (failure) => {\n    seen.settled = true;\n    seen.failure = failure;\n  };\n  answer.then(() => done(), done);\n  return () => seen;\n}\n`,
    `export async function after(effects, report) {\n  const failed = (error) => report("effect failed", error);\n  for (const effect of effects) await effect().catch(failed);\n}\n`,
    `import { attemptEach } from "@babojubot/contracts";\nexport async function close(server, db, report) {\n  const failures = await attemptEach([() => server.close(), () => db.close()]);\n  for (const failure of failures) report(failure);\n  return failures.length === 0;\n}\n`,
  ];
  for (const place of places)
    for (const code of kept)
      assert.deepEqual(
        await lint(code, place, collectingRule),
        [],
        `${place}: ${code}`
      );
  assert.deepEqual(
    await lint(
      Object.values(collected)[0],
      "packages/contracts/src/failure.ts",
      collectingRule
    ),
    []
  );
});

// `kept`면 정식 사례가 통과하는 사례다. 가져오는 자리를 보는 규칙(package-entry-only·package-import-scope·launch-boundary·
// no-undeclared-import)은 값이 아니라 가져오는 경로로 판정해 여기에 넣지 않는다(불러오는 함수의 모양은 scripts/eslint-imports.test.mjs).
const product = "apps/server/src/app.ts";
/**
 * @type {Array<{ value: { module?: string, global?: string, path: string[] },
 *   overrides: Record<string, Array<{ ruleId: string, messageId: string }>> }>}
 */
const spawnLaunchCases = [
  {
    value: { module: "node:child_process", path: ["spawn"] },
    overrides: {
      "require 구조 분해": [diagnostic("product/no-direct-launch", "loaded")],
    },
  },
  {
    value: { module: "cross-spawn", path: ["default"] },
    overrides: {
      "이름공간 속성": [
        diagnostic("product/no-direct-launch", "direct"),
        diagnostic("product/no-direct-launch", "direct"),
      ],
      "모듈 객체 별칭": [
        diagnostic("product/no-direct-launch", "direct"),
        diagnostic("product/no-direct-launch", "direct"),
      ],
      "구조 분해": [
        diagnostic("product/no-direct-launch", "direct"),
        diagnostic("product/no-direct-launch", "direct"),
      ],
      "require 결과": [
        diagnostic("product/no-direct-launch", "loaded"),
        diagnostic("product/no-direct-launch", "direct"),
      ],
    },
  },
];
/**
 * @type {Array<{ rule: string, id: { ruleId: string, messageId: string }, place?: string, kept?: boolean, overrides?:
 *   Record<string, Array<{ ruleId: string, messageId: string }>>, value: { module?: string, global?: string,
 *   path: string[] }, use: (ref: string) => string, head?: string, local?: boolean, localSkipped?: string }>}
 */
const productOriginCases = [
  ...[
    { global: "process", path: ["kill"] },
    { module: "node:process", path: ["kill"] },
  ].map((value) => ({
    rule: "product/no-number-signal",
    id: diagnostic("product/no-number-signal", "signal"),
    place: "packages/db/src/client.test.ts",
    value,
    use: (r) => `try {\n  ${r}(42, "SIGTERM");\n} catch {\n  /* gone */\n}\n`,
  })),
  ...[
    { global: "process", path: ["exit"] },
    { module: "node:process", path: ["exit"] },
    { global: "process", path: ["reallyExit"] },
  ].map((value) => ({
    rule: "product/exit-after-output",
    id: diagnostic("product/exit-after-output", "exit"),
    value,
    use: (r) => `${r}(1);\n`,
  })),
  {
    rule: "product/exit-after-output",
    id: diagnostic("product/exit-after-output", "exit"),
    value: {
      module: "@babojubot/process/after-output",
      path: ["afterOutput"],
    },
    use: (r) => `process.exit(await ${r}(0));\n`,
    kept: true,
  },
  {
    rule: "product/sync-command-timeout",
    id: diagnostic("product/sync-command-timeout", "missing"),
    value: { module: "node:child_process", path: ["execFileSync"] },
    use: (r) => `export const out = () => ${r}("ps", []);\n`,
  },
  {
    rule: "product/no-chained-settled",
    id: diagnostic("product/no-chained-settled", "chained"),
    value: { module: "@babojubot/contracts", path: ["settled"] },
    use: (r) => `export const save = (work, done) => ${r}(work.then(done));\n`,
  },
  {
    rule: "product/no-io-in-unreadable",
    id: diagnostic("product/no-io-in-unreadable", "io"),
    value: { module: "@babojubot/contracts", path: ["orIfUnreadable"] },
    head: `import { readFileSync } from "node:fs";\n`,
    use: (r) =>
      `export const read = (file) => ${r}(() => readFileSync(file, "utf8"), undefined);\n`,
  },
  ...spawnLaunchCases.map(({ value, overrides }) => ({
    rule: "product/no-direct-launch",
    id: diagnostic("product/no-direct-launch", "direct"),
    value,
    overrides,
    use: (r) => `${r}("x", []);\n`,
  })),
  {
    rule: "product/bounded-command",
    id: diagnostic("product/bounded-command", "callback"),
    place: "packages/process/src/supervised.ts",
    value: { module: "node:child_process", path: ["execFile"] },
    use: (r) => `${r}("ps", [], () => {});\n`,
  },
  {
    rule: "product/no-assertion-on-parsed-data",
    id: diagnostic("product/no-assertion-on-parsed-data", "asserted"),
    value: { global: "JSON", path: ["parse"] },
    use: (r) =>
      `type Row = { id: number };\nexport const read = (text: string) => ${r}(text) as Row;\n`,
  },
  {
    rule: "product/no-failure-collecting",
    id: diagnostic("product/no-failure-collecting", "combined"),
    value: { global: "AggregateError", path: [] },
    use: (r) =>
      `export function fail(errors) {\n  throw new ${r}(errors, "failed");\n}\n`,
  },
  {
    rule: "product/no-failure-collecting",
    id: diagnostic("product/no-failure-collecting", "collected"),
    value: { module: "@babojubot/contracts", path: ["continueAfterFailure"] },
    use: (r) =>
      `export function stop(pids, kill, failures) {\n  for (const pid of pids)\n    ${r}(\n      () => kill(pid),\n      (error) => failures.push(error)\n    );\n}\n`,
  },
  {
    rule: "product/no-cleanup-chain",
    id: diagnostic("product/no-cleanup-chain", "skipped"),
    value: { global: "process", path: ["kill"] },
    use: (r) =>
      `export async function run(work, pids) {\n  try {\n    await work();\n  } finally {\n    for (const pid of pids) ${r}(pid, "SIGKILL");\n  }\n}\n`,
  },
  ...[
    { module: "node:fs/promises", path: ["lstat"] },
    { module: "node:fs", path: ["promises", "stat"] },
    { module: "node:fs", path: ["accessSync"] },
  ].map((value) => ({
    rule: "product/no-check-then-reopen",
    id: diagnostic("product/no-check-then-reopen", "reopen"),
    value,
    head: `import { readFileSync as reopen } from "node:fs";\n`,
    use: (r) =>
      `export async function read(file: string) {\n  await ${r}(file);\n  return reopen(file, "utf8");\n}\n`,
  })),
  ...[
    { module: "node:fs/promises", path: ["readFile"] },
    { module: "node:fs", path: ["promises", "open"] },
    { module: "node:fs", path: ["writeFileSync"] },
  ].map((value) => ({
    rule: "product/no-check-then-reopen",
    id: diagnostic("product/no-check-then-reopen", "reopen"),
    value,
    head: `import { lstatSync as look } from "node:fs";\n`,
    use: (r) =>
      `export async function read(file: string) {\n  look(file);\n  return ${r}(file, "utf8");\n}\n`,
  })),
  // 공용 폴더 지우기: 끈 뒤 지우기만 이어지면 통과하고, 첫 정리로 지우면 뒤 정리를 건너뛸 수 있다.
  {
    rule: "product/no-cleanup-chain",
    id: diagnostic("product/no-cleanup-chain", "skipped"),
    value: {
      module: "@babojubot/process/remove-folder",
      path: ["removeFolder"],
    },
    use: (r) =>
      `export async function run(child, dir, killProgram) {\n  try {\n    await child.done;\n  } finally {\n    await killProgram(child);\n    await ${r}(dir);\n  }\n}\n`,
    kept: true,
  },
  {
    rule: "product/no-cleanup-chain",
    id: diagnostic("product/no-cleanup-chain", "skipped"),
    value: {
      module: "@babojubot/process/remove-folder",
      path: ["removeFolder"],
    },
    use: (r) =>
      `export async function run(dir, db) {\n  try {\n    await db.query();\n  } finally {\n    await ${r}(dir);\n    await db.close();\n  }\n}\n`,
    local: false,
    localSkipped:
      "정리 동사 이름(remove…)으로 알아보는 휴리스틱이 같은 이름의 지역 함수도 정리로 본다(출처 판정은 그 위에 덧붙인다).",
  },
];

test("every product rule that judges by origin sees its value through every access shape and passes a same-named local", async () => {
  const wrong = [];
  for (const {
    rule,
    id,
    place = product,
    kept,
    overrides = {},
    ...spec
  } of productOriginCases)
    for (const { shape, code, same } of accessShapes(spec)) {
      const base = kept ? (same ? [] : [id]) : same ? [id] : [];
      const expected = same && overrides[shape] ? overrides[shape] : base;
      const found = await idsOf(code, place, [rule]);
      if (!isDeepStrictEqual(found, expected))
        wrong.push(`${rule} ${shape} (${JSON.stringify(found)}): ${code}`);
    }
  assert.deepEqual(wrong, []);
});

const exitRule = ["product/exit-after-output"];
const exitRefused = [diagnostic("product/exit-after-output", "exit")];
const afterOutputImport = `import { afterOutput } from "@babojubot/process/after-output";\n`;

test("a process ends only by handing process.exit the awaited code of afterOutput", async () => {
  const places = [
    "apps/server/src/main.ts",
    "packages/runtime/src/providers/process.ts",
    "packages/db/src/client.test.ts",
    "packages/runtime/test-fixtures/replay.mjs",
    "scripts/provider-live.mjs",
    ".agents/scripts/run-worker.ts",
    "apps/web/e2e/fixtures.ts",
    "docker/runner/relay.mjs",
    "vitest.config.ts",
  ];
  for (const place of places) {
    for (const code of [
      `process.exit(await afterOutput(0));`,
      `process.exit(await afterOutput(1, "urgent"));`,
      `process.exit(await afterOutput(({ stdout }) => (stdout ? 0 : 4)));`,
      `process.exitCode = await afterOutput(0);`,
    ])
      assert.deepEqual(
        await lint(`${afterOutputImport}${code}\n`, place, exitRule),
        [],
        `${place}: ${code}`
      );
    assert.deepEqual(
      await idsOf("process.exit(1);\n", place, exitRule),
      exitRefused,
      place
    );
  }
  for (const code of [
    `process.exit();`,
    `process.exit(0);`,
    `process.exit(afterOutput(0));`,
    `process.exit((await afterOutput(0)) || 1);`,
    `process.exit(await afterOutput(0), await afterOutput(1));`,
    `const code = await afterOutput(0);\nprocess.exit(code);`,
    `const end = process.exit;\nend(await afterOutput(0));`,
    `const { exit } = process;\nexit(await afterOutput(0));`,
    `process.exit.call(process, await afterOutput(0));`,
    `process.exit.bind(process);`,
    `new Promise(process.exit);`,
    `run({ end: process.exit });`,
    `process.reallyExit(await afterOutput(0));`,
    `import { exit } from "node:process";\nexit(await afterOutput(0));`,
    `export { exit } from "node:process";`,
    `export { reallyExit } from "process";`,
    `let end;\n({ exit: end } = process);\nend(await afterOutput(0));`,
    `let end;\n({ "exit": end = stop } = process);`,
    `const kept = {};\n({ exit: kept.end } = process);`,
    `let end;\n({ process: { exit: end } } = globalThis);`,
    `let end;\n({ reallyExit: end } = process);`,
    `const { process: { exit } } = globalThis;`,
    `export const stop = ({ exit } = process) => exit(1);`,
  ])
    assert.deepEqual(
      await idsOf(
        `${afterOutputImport}${code}\n`,
        "scripts/provider-live.mjs",
        exitRule
      ),
      exitRefused,
      code
    );
});

test("only the helper of the process package counts as afterOutput", async () => {
  const exits = (/** @type {string} */ from) =>
    `import { afterOutput } from "${from}";\nprocess.exit(await afterOutput(0));\n`;
  assert.deepEqual(
    await lint(
      exits("../src/after-output.ts"),
      "packages/process/test-fixtures/fake-end.ts",
      exitRule
    ),
    []
  );
  for (const from of [
    "./after-output.ts",
    "@babojubot/process",
    "after-output",
  ])
    assert.deepEqual(
      await idsOf(exits(from), "scripts/provider-live.mjs", exitRule),
      exitRefused,
      from
    );
  assert.deepEqual(
    await idsOf(
      `const afterOutput = async (code) => code;\nprocess.exit(await afterOutput(0));\n`,
      "scripts/provider-live.mjs",
      exitRule
    ),
    exitRefused
  );
});

const gitRule = ["product/git-through-one-module"];
const gitLaunched = [diagnostic("product/git-through-one-module", "launched")];
const childProcess = `import { execFileSync, execSync, spawn, spawnSync } from "node:child_process";\n`;

test("git is launched only by the module that reads it and the test repository", async () => {
  const code = `${childProcess}execFileSync("git", ["status"]);\n`;
  for (const place of [
    "scripts/provider-live.mjs",
    ".agents/scripts/run-worker.ts",
    "scripts/gh-post.test.mjs",
    ".agents/scripts/worker-permissions.test.ts",
    "packages/process/src/bounded-command.ts",
    "packages/runtime/test-fixtures/replay.mjs",
    "apps/web/e2e/fixtures.ts",
    "docker/runner/relay.mjs",
    "eslint.config.js",
  ])
    assert.deepEqual(await idsOf(code, place, gitRule), gitLaunched, place);
  for (const place of ["scripts/git.ts", "scripts/git-fixture.ts"])
    assert.deepEqual(await lint(code, place, gitRule), [], place);
});

test("a git launch is found by the program that starts, however it is written", async () => {
  const place = "scripts/provider-live.mjs";
  for (const launch of [
    `execFileSync("git", ["ls-files", "-z"]);`,
    `spawnSync("git", process.argv.slice(2));`,
    `export const git = (...args) => execFileSync("git", args);`,
    `use((...args) => spawn("git", args));`,
    `spawn("/usr/bin/git", []);`,
    `spawn("C:\\\\Program Files\\\\Git\\\\cmd\\\\git.exe", []);`,
    `const program = "git";\nspawn(program, []);`,
    "spawn(`git`, []);",
    `spawn("git status", { shell: true });`,
    `execSync("git ls-files");`,
    "execSync(`git ${command} --others`);",
    `execSync("git " + command);`,
    `const line = "git status";\nexecSync(line);`,
    `execSync("cd repo && git status");`,
    `execSync("GIT_DIR=x git status | cat");`,
    `execSync('"git" status');`,
    `spawn("sh", ["-c", "git status"]);`,
    "spawn(`bash`, [`-lc`, `cd ${root}; git status`]);",
  ])
    assert.deepEqual(
      await idsOf(`${childProcess}${launch}\n`, place, gitRule),
      gitLaunched,
      launch
    );
  for (const [entry, launch] of /** @type {[string, string][]} */ ([
    ["", `launchTree({ command: ["git"], args: ["status"] });`],
    ["", `launchTree({ command: ["sh"], args: ["-c", "git status"] });`],
    ["", `runCommand("git", ["status"], {});`],
    [
      "/test-cleanup",
      `ownedTreeRun(owner, { command: ["git", "status"], args: [] }, "x");`,
    ],
  ])) {
    const name = launch.slice(0, launch.indexOf("("));
    const code = `import { ${name} } from "@babojubot/process${entry}";\n${launch}\n`;
    assert.deepEqual(await idsOf(code, place, gitRule), gitLaunched, launch);
  }
  for (const kept of [
    `execFileSync("ls", ["git"]);`,
    `spawn(command, ["git"]);`,
    `execSync("echo git");`,
    `execSync("gitk");`,
    "execSync(`${command} git`);",
    `spawn("sh", ["run.sh", "git status"]);`,
    `const spawnGit = (run) => run("git", []);`,
  ])
    assert.deepEqual(
      await lint(`${childProcess}${kept}\n`, place, gitRule),
      [],
      kept
    );
  for (const { shape, code, same } of accessShapes({
    value: { module: "node:child_process", path: ["execFileSync"] },
    use: (r) => `${r}("git", ["status"]);\n`,
  }))
    assert.deepEqual(
      await idsOf(code, place, gitRule),
      same ? gitLaunched : [],
      shape
    );
});
