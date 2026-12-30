import { present } from "@babojubot/contracts/testing";
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { combinedParts } from "@babojubot/contracts";
import { expect, test, assert } from "vitest";
import { readCommand } from "./bounded-command.ts";
import { realClock } from "./clock.ts";
import { failureOf } from "./failure-of-support.ts";
import {
  FakeProgramBroken,
  fakePrograms,
  shellLauncher,
} from "./fake-program-support.ts";
import { testFolders } from "./test-folders.ts";
import { lineMatching, OutputLines, stageTierMs } from "./test-support.ts";
import { needs } from "./vitest-needs-support.ts";
import { testedRoundsOn } from "./tiered-owner-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 가짜 프로그램을 적을 폴더가 만들어지기까지. */
    FAKE_PROGRAM_FOLDER: Record<string, never>;
    /** 띄운 가짜 프로그램이 끝나고 출력이 닫히기까지. */
    FAKE_PROGRAM_END: Record<string, never>;
    /** 가짜 프로그램이 신호를 받을 준비를 알리기까지. */
    FAKE_PROGRAM_READY: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

const fakeEnd = JSON.stringify(
  new URL("../test-fixtures/fake-end.ts", import.meta.url).href
);

type Launched = {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** 닫지 않은 출력으로 받은 글 전체. */
  stdout: string;
  stderr: string;
  failures: unknown[];
};

/** 소스 하나를 가짜 프로그램으로 띄워 끝까지 본 뒤 그 회차를 닫는다. `signal`이면 준비 줄 뒤에 그 신호를 보낸다. */
async function launched(
  source: string,
  {
    signal,
    stdout = "pipe",
  }: { signal?: NodeJS.Signals; stdout?: "pipe" | "closed" } = {}
): Promise<Launched> {
  const folder = await owner.within(
    owner.make("babojubot-fake-program-"),
    "FAKE_PROGRAM_FOLDER"
  );
  const file = path.join(folder, "fake.mjs");
  writeFileSync(file, source);
  const rounds = testedRoundsOn(owner, realClock, "process");
  const [command, ...args] = fakePrograms(rounds.owner)(file);
  const child = owner.ownChild(() =>
    spawn(command, [...args, "given"], { stdio: ["ignore", "pipe", "pipe"] })
  );
  const closed = owner.observe(child, "close");
  const received = { stdout: "", stderr: "" };
  for (const output of ["stdout", "stderr"] as const)
    child[output]
      .setEncoding("utf8")
      .on("data", (text: string) => (received[output] += text));
  if (stdout === "closed") child.stdout.destroy();
  if (signal !== undefined) {
    const ready = owner.observe(new OutputLines(child), "line", {
      until: lineMatching("ready"),
    });
    await owner.wait(ready, "FAKE_PROGRAM_READY");
    child.kill(signal);
  }
  await owner.wait(closed, "FAKE_PROGRAM_END");
  const failures = await rounds.settle();
  return {
    code: child.exitCode,
    signal: child.signalCode,
    ...received,
    failures: failures.flatMap(combinedParts),
  };
}

const broken = (code: number, origin?: string) =>
  failureOf(FakeProgramBroken, {
    code: "FAKE_PROGRAM_BROKEN",
    detail: {
      code: "FAKE_PROGRAM_BROKEN",
      program: "fake.mjs",
      args: ["given"],
      exitCode: code,
      ...(origin === undefined ? {} : { origin }),
    },
  });

const breakages: Record<
  string,
  { source: string; code: number; origin?: string; cause?: object }
> = {
  "throws while it loads": {
    source: `throw Object.assign(new RangeError("x"), { code: "E_X" });`,
    code: 1,
    origin: "unhandledRejection",
    cause: { name: "RangeError", message: "x", code: "E_X" },
  },
  "throws a value that is not an error": {
    source: `throw "just text";`,
    code: 1,
    origin: "unhandledRejection",
    cause: { name: "Error", message: "just text" },
  },
  "cannot be parsed": {
    source: `const = 1`,
    code: 1,
    origin: "unhandledRejection",
    cause: { name: "SyntaxError" },
  },
  "imports a missing module": {
    source: `import "./missing.mjs";`,
    code: 1,
    origin: "unhandledRejection",
    cause: { code: "ERR_MODULE_NOT_FOUND" },
  },
  "leaves a rejection unhandled": {
    source: `Promise.reject(new TypeError("r"));`,
    code: 1,
    origin: "unhandledRejection",
    cause: { name: "TypeError", message: "r" },
  },
  "throws an error that has a cause": {
    source: `throw new TypeError("outer", { cause: Object.assign(new Error("inner"), { code: "E_INNER" }) });`,
    code: 1,
    origin: "unhandledRejection",
    cause: { message: "outer", cause: { message: "inner", code: "E_INNER" } },
  },
  "can no longer act": {
    source: `import { FakeFault } from ${fakeEnd};\nthrow new FakeFault({ code: "TOOL_REFUSED", status: 403 });`,
    code: 1,
    origin: "unhandledRejection",
    cause: {
      name: "FakeFault",
      code: "TOOL_REFUSED",
      detail: { code: "TOOL_REFUSED", status: 403 },
    },
  },
  "throws an error whose detail cannot be written": {
    source: `const error = new TypeError("d");\nerror.detail = { error };\nthrow error;`,
    code: 1,
    origin: "unhandledRejection",
    cause: { name: "TypeError", message: "d" },
  },
  "throws an error that is its own cause": {
    source: `const error = new TypeError("loop");\nerror.cause = error;\nthrow error;`,
    code: 1,
    origin: "unhandledRejection",
    cause: { name: "TypeError", message: "loop", cause: { name: "Error" } },
  },
  "can no longer act, for a cause that cannot be described": {
    source: `import { FakeFault } from ${fakeEnd};\nthrow new FakeFault({ code: "STATE_UNREADABLE", entry: "e" }, { cause: Object.create(null) });`,
    code: 1,
    origin: "unhandledRejection",
    cause: {
      name: "FakeFault",
      code: "STATE_UNREADABLE",
      detail: { code: "STATE_UNREADABLE", entry: "e" },
      cause: { name: "Error" },
    },
  },
  "throws a value that has no text": {
    source: `throw Object.create(null);`,
    code: 1,
    origin: "unhandledRejection",
    cause: { name: "Error" },
  },
  "never finishes a top-level await": {
    source: `await new Promise(() => {});`,
    code: 13,
  },
  "ends with a code it did not act": {
    source: `process.exit(3);`,
    code: 3,
  },
  "breaks through its own entry": {
    source: `import { breakFake } from ${fakeEnd};\nsetInterval(() => {}, 1000);\nbreakFake(new TypeError("b"));`,
    code: 1,
    origin: "breakFake",
    cause: { name: "TypeError", message: "b" },
  },
  "breaks and then ends with 0": {
    source: `import { breakFake } from ${fakeEnd};\nbreakFake(new TypeError("b"));\nprocess.exit(0);`,
    code: 0,
    origin: "breakFake",
    cause: { name: "TypeError", message: "b" },
  },
  "breaks and then throws": {
    source: `import { breakFake } from ${fakeEnd};\nbreakFake(new TypeError("first"));\nthrow new TypeError("second");`,
    code: 1,
    origin: "breakFake",
    cause: { name: "TypeError", message: "first" },
  },
  "throws after it began an acted end": {
    source: `import { endActed } from ${fakeEnd};\nvoid endActed(0);\nthrow new TypeError("late");`,
    code: 1,
    origin: "unhandledRejection",
    cause: { name: "TypeError", message: "late" },
  },
};

for (const [shape, { source, code, origin, cause }] of Object.entries(
  breakages
))
  test(`a fake program that ${shape} fails the test that launched it`, async () => {
    const end = await launched(source);
    expect(end.code).toBe(code);
    expect(end.failures).toEqual([broken(code, origin)]);
    const [failure] = end.failures;
    assert(failure instanceof FakeProgramBroken);
    if (cause === undefined) expect(failure.cause).toBeUndefined();
    else expect(failure.cause).toMatchObject(cause);
  });

// 던지기와 연기한 끝 가운데 무엇이 먼저 오는지는 정해져 있지 않다.
test("a fake program that breaks and then acts its end fails the test that launched it", async () => {
  for (const code of [0, 4]) {
    const end = await launched(
      `import { breakFake, endActed } from ${fakeEnd};\nbreakFake(new TypeError("b"));\nawait endActed(${code});`
    );
    expect([1, code]).toContain(end.code);
    expect(end.failures).toEqual([broken(end.code ?? -1, "breakFake")]);
  }
});

test("a fake program whose output could not be delivered did not act its end", async () => {
  const end = await launched(
    `import { endActed } from ${fakeEnd};\nprocess.stdout.write("x".repeat(1 << 20));\nawait endActed(4);`,
    { stdout: "closed" }
  );
  expect(end.failures).toEqual([broken(4)]);
});

test("a fake program that printed nothing acted its end even when nobody listens", async () => {
  const end = await launched(
    `import { endActed } from ${fakeEnd};\nawait endActed(4);`,
    { stdout: "closed" }
  );
  expect(end).toEqual({
    code: 4,
    signal: null,
    stdout: "",
    stderr: "",
    failures: [],
  });
});

test("a fake program that ends with 0 passes without an acted end", async () => {
  for (const source of [`process.exit(0);`, ``])
    expect(await launched(source)).toEqual({
      code: 0,
      signal: null,
      stdout: "",
      stderr: "",
      failures: [],
    });
});

test("a fake program that acts its end passes with all of its output", async () => {
  // 파이프 버퍼(64 KiB)보다 커서, 다 내보내기 전에 끝나면 뒤가 잘린다.
  const long = (name: string) =>
    Array.from({ length: 50_000 }, (_, line) => `${name} ${line}\n`).join("");
  for (const code of [0, 70])
    expect(
      await launched(
        `import { endActed } from ${fakeEnd};
const long = ${String(long)};
process.stdout.write(long("out"));
process.stderr.write(long("err"));
await endActed(${code});`
      )
    ).toEqual({
      code,
      signal: null,
      stdout: long("out"),
      stderr: long("err"),
      failures: [],
    });
});

// Windows에서 신호로 끄기는 강제 종료라 처리기가 불리지 않는다.
test("a fake program that a signal ended did not break", async () => {
  const waiting = `setInterval(() => {}, 1000);\nconsole.log("ready");`;
  for (const signal of ["SIGTERM", "SIGKILL"] as const)
    expect(await launched(waiting, { signal })).toMatchObject({ failures: [] });
});

test(
  "a fake program that throws in its signal handler broke",
  needs("signal-handling"),
  async () => {
    const end = await launched(
      `process.on("SIGTERM", () => { throw new Error("late"); });\nsetInterval(() => {}, 1000);\nconsole.log("ready");`,
      { signal: "SIGTERM" }
    );
    expect(end.failures).toEqual([broken(1, "uncaughtException")]);
  }
);

test("a fake program launched by another fake is watched as well", async () => {
  const end = await launched(
    `import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const file = fileURLToPath(new URL("inner.mjs", import.meta.url));
writeFileSync(file, "throw new Error('inner')");
spawnSync(process.execPath, [...process.execArgv, file], { timeout: 60_000, killSignal: "SIGKILL" });`
  );
  expect(end.code).toBe(0);
  expect(end.failures).toEqual([
    failureOf(FakeProgramBroken, {
      detail: {
        code: "FAKE_PROGRAM_BROKEN",
        program: "inner.mjs",
        args: [],
        exitCode: 1,
        origin: "unhandledRejection",
      },
    }),
  ]);
});

test("fake programs that record into a shared folder fail only their own test", async () => {
  const shared = await owner.within(
    owner.make("babojubot-fake-records-"),
    "FAKE_PROGRAM_FOLDER"
  );
  const file = path.join(shared, "fake.mjs");
  writeFileSync(file, "process.exit(Number(process.argv[2]))");
  const rounds = testedRoundsOn(owner, realClock, "process");
  const fake = fakePrograms(rounds.owner, () => shared);
  const failures: unknown[][] = [];
  for (const code of [3, 0]) {
    if (code === 0) rounds.open();
    const [command, ...args] = fake(file);
    const child = owner.ownChild(() =>
      spawn(command, [...args, String(code)], { stdio: "ignore" })
    );
    await owner.wait(owner.observe(child, "close"), "FAKE_PROGRAM_END");
    failures.push((await rounds.settle()).flatMap(combinedParts));
  }
  expect(failures).toEqual([
    [failureOf(FakeProgramBroken, { code: "FAKE_PROGRAM_BROKEN" })],
    [],
  ]);
});

test(
  "a fake program launched through a shell file keeps every part of its command",
  needs("posix-shell"),
  async () => {
    const root = await owner.within(
      owner.make("babojubot-fake-shell-"),
      "FAKE_PROGRAM_FOLDER"
    );
    const folder = path.join(root, `it's a "$HOME" folder`);
    mkdirSync(folder);
    const file = path.join(folder, "fake.mjs");
    writeFileSync(file, "console.log(JSON.stringify(process.argv.slice(1)));");
    const launcher = path.join(folder, "launcher");
    writeFileSync(
      launcher,
      shellLauncher([process.execPath, file, "", "two  words"]),
      { mode: 0o755 }
    );
    const run = await owner.step(
      "FAKE_PROGRAM_END",
      (signal) =>
        readCommand(launcher, ["given", "it's"], {
          limitMs: stageTierMs.step,
          maxOutputBytes: 64 * 1024,
          signal,
          clock: realClock,
        }),
      { cancel: { endMs: stageTierMs.step } }
    );
    expect(run).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(run.stdout)).toEqual([
      file,
      "",
      "two  words",
      "given",
      "it's",
    ]);
  }
);

test("fake programs of one test share one record folder that its cleanup removes", async () => {
  const rounds = testedRoundsOn(owner, realClock, "process");
  const watched = (command: readonly string[]) => {
    const url = present(command[2], "the module that watches the fake program");
    return new URL(url).searchParams.get("to");
  };
  const fake = fakePrograms(rounds.owner);
  const first = watched(fake("a.mjs"));
  const second = watched(fake("b.mjs"));
  expect(first).toBeTruthy();
  expect(second).toBe(first);
  expect(await rounds.settle()).toEqual([]);
  expect(() => readdirSync(first ?? "")).toThrow(
    expect.objectContaining({ code: "ENOENT" })
  );
});
