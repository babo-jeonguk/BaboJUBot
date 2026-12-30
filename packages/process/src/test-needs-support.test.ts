import { realClock } from "./clock.ts";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import {
  lstat,
  open,
  readdir,
  readFile,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer, type ListenOptions } from "node:net";
import path from "node:path";
import { Duplex } from "node:stream";
import { assert, describe, expect, it } from "vitest";
import { hasErrorCode, orIfMissing, failureCode } from "@babojubot/contracts";
import { readCommand, runCommand } from "./bounded-command.ts";
import { failureOf } from "./failure-of-support.ts";
import { listenAttempt } from "./listen-attempt.ts";
import {
  isEither,
  isMaybe,
  isNumber,
  isObjectOf,
  isOneOf,
  isText,
  readJson,
  type Is,
} from "./json-read-support.ts";
import { OutputLines, lineMatching } from "./ready-line-support.ts";
import { testFolders } from "./test-folders.ts";
import {
  missingOn,
  NotATestSystem,
  osBehaviourNames,
  readSkipText,
  skipProblems,
  skipText,
  SkipRecordInvalid,
  testSystem,
  testSystems,
  type Need,
  type ReportedSkip,
  type SkipRecord,
} from "./test-needs-support.ts";
import { stageTierMs } from "./test-tiers.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 필요조건을 확인할 폴더를 만드는 단계. */
    NEED_FOLDER: Record<string, never>;
    /** 필요조건의 동작 하나를 해 보는 단계. */
    NEED_BEHAVIOUR: Record<string, never>;
    /** 필요조건을 확인할 프로그램이 준비되기까지. */
    NEED_CHILD_READY: Record<string, never>;
    /** 필요조건을 확인할 프로그램이 끝나기까지. */
    NEED_CHILD_EXIT: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

const folder = () => owner.within(owner.make("bj-need-"), "NEED_FOLDER");
const done = <T>(work: () => Promise<T>) => owner.step("NEED_BEHAVIOUR", work);
/** 그 작업이 이 code로 거절되면 그 code, 되면 `done`. 다른 실패는 이 동작이 없다는 답이 아니라 던진다. */
const answer = (work: () => Promise<unknown>, ...codes: string[]) =>
  done(() =>
    work().then(
      () => "done",
      (error: unknown) => {
        if (hasErrorCode(...codes)(error)) return failureCode(error);
        throw error;
      }
    )
  );
/** 프로그램 하나의 끝과 두 출력. 그 프로그램이 없으면 끝은 `no such command`다. */
type Ended = { end: string; stdout: string; stderr: string };
const noCommand = "no such command";
const run = (command: string, args: string[]): Promise<Ended> =>
  owner.step(
    "NEED_BEHAVIOUR",
    (signal) =>
      readCommand(command, args, {
        limitMs: stageTierMs.step,
        maxOutputBytes: 4096,
        signal,
        clock: realClock,
      }).then(
        ({ code, signal: endedBy, stdout, stderr }) => ({
          end: endedBy ?? `exit ${code}`,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
        }),
        (error: unknown) => {
          if (hasErrorCode("ENOENT")(error))
            return { end: noCommand, stdout: "", stderr: "" };
          throw error;
        }
      ),
    { cancel: { endMs: stageTierMs.step } }
  );
/** 오류 출력이 답으로 읽히지 않게 출력마다 이름을 붙인 글. */
const told = ({ end, stdout, stderr }: Ended) =>
  [
    end,
    ...(stdout === "" ? [] : [`stdout: ${stdout}`]),
    ...(stderr === "" ? [] : [`stderr: ${stderr}`]),
  ].join(" | ");
const ended = async (command: string, args: string[]) =>
  told(await run(command, args));
const node = (script: string) => ended(process.execPath, ["-e", script]);

/** 동작 하나를 실제로 해 본 것. OS의 이름은 보지 않는다. */
type Witness = {
  /** 이 동작이 있을 때 보는 것. */
  has: string;
  /** 이 동작이 없는 OS에서 본다고 아는 것. */
  lacks: readonly string[];
  /** `received`는 `seen`으로 줄이기 전에 받은 것이다. 판정이 어긋나면 함께 보인다. */
  seen: () => Promise<string | { seen: string; received?: string }>;
};

/** 있을 때도 없을 때도 보지 않는 것을 봤다. 준비나 관찰이 실패한 것이라 없다는 답으로 읽지 않는다. */
class BehaviourUnclear extends Error {
  override readonly name = "BehaviourUnclear";
  readonly seen: string;
  constructor(seen: string, { has, lacks }: Omit<Witness, "seen">) {
    super(
      `saw ${JSON.stringify(seen)}; with the behaviour it is ${JSON.stringify(has)}, without it ${JSON.stringify(lacks)}`
    );
    this.seen = seen;
  }
}
function present(seen: string, known: Omit<Witness, "seen">): boolean {
  if (seen === known.has) return true;
  if (known.lacks.includes(seen)) return false;
  throw new BehaviourUnclear(seen, known);
}

/** 자기 프로세스의 그룹을 `ps`에 물은 결과. */
type Asked = {
  pid: number;
  error?: string;
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
};
const isAsked: Is<Asked> = isObjectOf({
  pid: isNumber,
  error: isMaybe(isText),
  status: isEither(isNumber, isOneOf(null)),
  signal: isEither(isText, isOneOf(null)),
  stdout: isText,
  stderr: isText,
});
const ownGroup = `
const { error, status, signal, stdout, stderr } = require("node:child_process").spawnSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" });
console.log(JSON.stringify({ pid: process.pid, error: error?.code, status, signal, stdout: stdout ?? "", stderr: stderr ?? "" }));`;
const psRefused = "ps refused the question";
/**
 * Windows에 깐 Git의 `ps`는 `-o`를 몰라 stderr에만 안내를 쓰고 1로 끝난다(Cygwin `winsup/utils/ps.cc`). 그 끝만 모른다는 답이다. 다른 code,
 * 신호, 띄우지 못한 것은 받은 그대로라 어느 답도 아니다.
 */
function groupSeen({ pid, error, status, signal, stdout, stderr }: Asked) {
  if (error === "ENOENT") return { seen: noCommand };
  const received = told({
    end: error ?? signal ?? `exit ${status}`,
    stdout: stdout.trim(),
    stderr: stderr.trim(),
  });
  if (error !== undefined || signal !== null) return { seen: received };
  if (status === 1 && stdout === "") return { seen: psRefused, received };
  if (status !== 0) return { seen: received };
  return {
    seen:
      Number(stdout) === pid ? "leads its own group" : "is in another group",
    received,
  };
}

/** 그 자리에서 듣고 닫는다. 이 OS가 그 code로 거절하면 그 code다. */
async function refusedListening<Code extends string>(
  at: ListenOptions,
  code: Code
) {
  const { refusal: refused } = await owner.within(
    owner.acquire(
      async () => {
        const server = createServer();
        const attempt = listenAttempt(server, () => server.listen(at));
        const refusal = await orIfMissing(
          () => attempt.then(() => undefined),
          hasErrorCode(code),
          code
        );
        return { server, refusal };
      },
      ({ server, refusal }, deadline) =>
        refusal === undefined
          ? deadline.within(
              new Promise<void>((resolve, reject) =>
                server.close((error) => (error ? reject(error) : resolve()))
              ),
              "NEED_BEHAVIOUR"
            )
          : Promise.resolve(),
      "the asked server"
    ),
    "NEED_BEHAVIOUR"
  );
  return refused;
}

/** 넷째 핸들을 읽기 시작했다고 알리고, 표준 입력으로 청을 받으면 그 핸들에 쓰고, 그 핸들로 조각을 받으면 그 쓰기가 나갔는지 알린다. */
const writesWhileReading = `const { Socket } = require("node:net");
const control = new Socket({ fd: 3 });
let written = false;
control.once("data", () => { console.log(written ? "written" : "still writing"); process.exit(0); });
process.stdin.once("data", () => {
  control.write("an answer", () => { written = true; });
  setImmediate(() => console.log("asked"));
});
setImmediate(() => console.log("reading"));`;

const witnesses: Record<(typeof osBehaviourNames)[number], Witness> = {
  "file-path-socket": {
    has: "socket",
    lacks: ["EACCES"],
    seen: async () => {
      const file = path.join(await folder(), "s");
      const refused = await refusedListening({ path: file }, "EACCES");
      if (refused !== undefined) return refused;
      return (await done(() => lstat(file))).isSocket()
        ? "socket"
        : "not a socket";
    },
  },
  "loopback-range": {
    has: "listening",
    lacks: ["EADDRNOTAVAIL"],
    seen: async () =>
      (await refusedListening(
        { port: 0, host: "127.86.42.7" },
        "EADDRNOTAVAIL"
      )) ?? "listening",
  },
  // Windows에 깐 Git의 mkfifo는 성공했다고 답하고 그 도구들만 아는 흉내 파일을 만든다.
  fifo: {
    has: "a FIFO",
    lacks: [noCommand, "made, but not a FIFO"],
    seen: async () => {
      const file = path.join(await folder(), "fifo");
      const made = await ended("mkfifo", [file]);
      if (made !== "exit 0") return made;
      const entry = await done(() =>
        orIfMissing(() => lstat(file), hasErrorCode("ENOENT"), undefined)
      );
      return entry?.isFIFO() ? "a FIFO" : "made, but not a FIFO";
    },
  },
  procfs: {
    has: "done",
    lacks: ["ENOENT"],
    seen: () => answer(() => readFile(`/proc/${process.pid}/stat`), "ENOENT"),
  },
  // Windows에서 신호는 받은 프로그램을 곧바로 끝낸다.
  "signal-handling": {
    has: "exit 7",
    lacks: ["SIGTERM"],
    seen: async () => {
      const child = owner.ownChild(() =>
        spawn(
          process.execPath,
          [
            "-e",
            `process.on("SIGTERM", () => process.exit(7)); console.log("ready"); setInterval(() => {}, 1000);`,
          ],
          { stdio: ["ignore", "pipe", "ignore"] }
        )
      );
      const lines = new OutputLines(child);
      await owner.wait(
        owner.observe(lines, "line", { until: lineMatching("ready") }),
        "NEED_CHILD_READY",
        { unless: owner.observe(lines, "end") }
      );
      const exit = owner.observe(child, "exit");
      child.kill("SIGTERM");
      const [code, signal] = await owner.wait(exit, "NEED_CHILD_EXIT");
      return String(signal ?? `exit ${code}`);
    },
  },
  // 자기 세션으로 띄운 프로그램이 자기 그룹의 대표인가를 그 프로그램이 스스로 읽는다. Windows에 깐 Git의 ps는 이 물음을 모른다.
  "process-groups": {
    has: "leads its own group",
    lacks: [noCommand, psRefused],
    seen: async () => {
      const child = owner.ownChild(() =>
        spawn(process.execPath, ["-e", ownGroup], {
          detached: true,
          stdio: ["ignore", "pipe", "ignore"],
        })
      );
      const lines = new OutputLines(child);
      const [line] = await owner.wait(
        owner.observe(lines, "line", { until: lineMatching(/./) }),
        "NEED_CHILD_READY",
        { unless: owner.observe(lines, "end") }
      );
      return groupSeen(readJson(line, isAsked, "the ready line of the child"));
    },
  },
  "posix-open-errors": {
    has: "ENOTDIR, ELOOP",
    lacks: ["ENOENT"],
    seen: async () => {
      const root = await folder();
      const file = path.join(root, "file");
      const [a, b] = [path.join(root, "a"), path.join(root, "b")];
      await done(() => writeFile(file, "x"));
      const notFolder = await answer(
        () => readFile(path.join(file, "x")),
        "ENOTDIR",
        "ENOENT"
      );
      if (notFolder !== "ENOTDIR") return notFolder;
      await done(async () => {
        await symlink(b, a);
        await symlink(a, b);
      });
      return `ENOTDIR, ${await answer(() => readFile(path.join(a, "x")), "ELOOP")}`;
    },
  },
  "replacing-an-open-file": {
    has: "done",
    lacks: ["EPERM", "EBUSY"],
    seen: async () => {
      const root = await folder();
      const [place, other] = [path.join(root, "a"), path.join(root, "b")];
      await done(async () => {
        await writeFile(place, "old");
        await writeFile(other, "new");
      });
      const handle = await owner.within(
        owner.acquire(
          () => open(place),
          (opened, deadline) =>
            deadline.within(opened.close(), "NEED_BEHAVIOUR"),
          "the open file"
        ),
        "NEED_BEHAVIOUR"
      );
      const replaced = await answer(
        () => rename(other, place),
        "EPERM",
        "EBUSY"
      );
      await owner.end(handle);
      return replaced;
    },
  },
  "no-follow-open": {
    has: "ELOOP",
    lacks: ["no O_NOFOLLOW"],
    seen: async () => {
      if (constants.O_NOFOLLOW === undefined) return "no O_NOFOLLOW";
      const root = await folder();
      const link = path.join(root, "link");
      await done(async () => {
        await writeFile(path.join(root, "file"), "x");
        await symlink("file", link);
      });
      return answer(
        async () =>
          (await open(link, constants.O_RDONLY | constants.O_NOFOLLOW)).close(),
        "ELOOP"
      );
    },
  },
  "posix-shell": {
    has: "exit 7",
    lacks: [noCommand],
    seen: () => ended("/bin/sh", ["-c", "exit 7"]),
  },
  "execute-permission": {
    has: "EACCES",
    lacks: ["ENOENT"],
    seen: async () => {
      const file = path.join(await folder(), "program");
      await done(() => writeFile(file, "#!/bin/sh\n", { mode: 0o600 }));
      return answer(
        () =>
          runCommand(file, [], { limitMs: stageTierMs.step, clock: realClock }),
        "EACCES",
        "ENOENT"
      );
    },
  },
  // Windows의 Node는 번호 0~2를 닫지 않고 닫았다고 답한다(libuv `fs__close`).
  "closing-standard-input": {
    has: "exit 0 | stdout: EBADF",
    lacks: ["exit 0 | stdout: open"],
    seen: () =>
      node(
        `const fs = require("node:fs"); fs.closeSync(0); try { fs.fstatSync(0); console.log("open"); } catch (error) { console.log(error.code); }`
      ),
  },
  // 쓰기가 기다리지 않으면 바로 끝낸 프로그램의 출력은 뒤가 잘리고, 기다리면 모두 온다. Windows의 Node는 이 파이프를 기다리는 쓰기로 둔다.
  "unblocked-pipe-writes": {
    has: "cut",
    lacks: ["whole"],
    seen: async () => {
      const size = 8 << 20;
      const { code, stdout } = await owner.step(
        "NEED_BEHAVIOUR",
        (signal) =>
          readCommand(
            process.execPath,
            [
              "-e",
              `process.stdout.write("x".repeat(${size})); process.exit(0);`,
            ],
            {
              limitMs: stageTierMs.step,
              maxOutputBytes: size + 1,
              signal,
              clock: realClock,
            }
          ),
        { cancel: { endMs: stageTierMs.step } }
      );
      const received = `exit ${code} after ${stdout.length} bytes`;
      if (code !== 0 || stdout.length === 0) return received;
      return { seen: stdout.length < size ? "cut" : "whole", received };
    },
  },
  // Windows의 자식 쪽 통로는 동기 핸들이라 걸린 읽기가 끝나야 쓰기가 나간다. 받은 자리에서 바로 쓰면 다음 읽기가 걸리기 전이라(libuv `uv__process_pipe_read_req`),
  // 읽기가 걸린 뒤 다른 통로로 쓰기를 청한다. 쓰기가 끝났으면 `asked`보다 먼저 안다.
  "writing-while-reading-a-pipe": {
    has: "written",
    lacks: ["still writing"],
    seen: async () => {
      const child = owner.ownChild(() =>
        spawn(process.execPath, ["-e", writesWhileReading], {
          stdio: ["pipe", "pipe", "ignore", "pipe"],
        })
      );
      const { stdin } = child;
      const control = child.stdio[3];
      assert(stdin && control instanceof Duplex);
      control.resume();
      const lines = new OutputLines(child);
      const over = owner.observe(lines, "end");
      const reading = owner.observe(lines, "line", {
        until: lineMatching("reading"),
      });
      const asked = owner.observe(lines, "line", {
        until: lineMatching("asked"),
      });
      const answered = owner.observe(lines, "line", {
        until: lineMatching(/writ/),
      });
      await owner.wait(reading, "NEED_CHILD_READY", { unless: over });
      stdin.write("write now");
      await owner.wait(asked, "NEED_CHILD_READY", { unless: over });
      control.write("go on");
      const [line] = await owner.wait(answered, "NEED_BEHAVIOUR", {
        unless: over,
      });
      return line;
    },
  },
  "quotes-in-file-names": {
    has: "listed",
    lacks: ["ENOENT"],
    seen: async () => {
      const root = await folder();
      const name = 'a"b\tc\nd';
      const written = await answer(
        () => writeFile(path.join(root, name), "x"),
        "ENOENT"
      );
      if (written !== "done") return written;
      const names = await done(() => readdir(root));
      return names.includes(name) ? "listed" : JSON.stringify(names);
    },
  },
};

it.each(osBehaviourNames)(
  "this system has %s exactly when the table says so",
  async (name) => {
    const { seen: look, ...known } = witnesses[name];
    const looked = await look();
    const saw = typeof looked === "string" ? { seen: looked } : looked;
    expect({ ...saw, present: present(saw.seen, known) }).toEqual({
      ...saw,
      present: !missingOn(name, testSystem()),
    });
  }
);

it("does not take a witness that saw something else for a missing behaviour", () => {
  const known = { has: "exit 7", lacks: [noCommand] };
  expect([present("exit 7", known), present(noCommand, known)]).toEqual([
    true,
    false,
  ]);
  for (const seen of ["exit 1 | out of memory", "SIGKILL", ""])
    expect(() => present(seen, known)).toThrow(
      failureOf(BehaviourUnclear, { seen })
    );
});

it("takes only ps's own refusal as not telling the group", () => {
  const known = witnesses["process-groups"];
  const asked = { pid: 7, status: 0, signal: null, stdout: "7", stderr: "" };
  const judged = (seen: Partial<Asked>) =>
    present(groupSeen({ ...asked, ...seen }).seen, known);
  expect(judged({})).toBe(true);
  expect(groupSeen({ ...asked, status: 1, stdout: "", stderr: "why" })).toEqual(
    { seen: psRefused, received: "exit 1 | stderr: why" }
  );
  expect(judged({ status: 1, stdout: "" })).toBe(false);
  for (const broken of [
    { status: 1 },
    { status: 2, stdout: "" },
    { status: 127, stdout: "" },
    { status: null, signal: "SIGKILL" },
    { status: null, error: "EACCES" },
    { stdout: "8" },
  ])
    expect(() => judged(broken), JSON.stringify(broken)).toThrow(
      BehaviourUnclear
    );
});

describe("judging a reported skip", () => {
  const record = (need: string, system: string, detail?: string) => ({
    need,
    system,
    ...(detail === undefined ? {} : { detail }),
  });
  const skipped = (given?: unknown, cases?: unknown): ReportedSkip => ({
    skipped: true,
    record: given,
    cases,
  });
  const codes = (reported: ReportedSkip, on: (typeof testSystems)[number]) =>
    skipProblems(reported, on).map(({ code }) => code);

  it("allows a need only on the systems that lack it, and a probed one wherever it was found missing", () => {
    const allowedOn = (need: Need) =>
      testSystems.filter(
        (system) => codes(skipped(record(need, system)), system).length === 0
      );
    expect({
      behaviour: allowedOn("fifo"),
      linuxOnly: allowedOn("procfs"),
      windowsOnly: allowedOn("windows-job"),
      probed: allowedOn("curl"),
    }).toEqual({
      behaviour: ["windows"],
      linuxOnly: ["macos", "windows"],
      windowsOnly: ["linux", "macos"],
      probed: ["linux", "macos", "windows"],
    });
  });

  it("refuses a record of another system", () => {
    const reported = skipped(record("curl", "windows"));
    expect(skipProblems(reported, "linux")).toEqual([
      { code: "SKIP_NOT_ALLOWED", record: reported.record },
    ]);
  });

  it.each([
    ["an unknown need", record("posix", "linux")],
    ["an inherited name", record("toString", "linux")],
    ["an unknown system", record("curl", "freebsd")],
    ["a detail that is not text", { ...record("curl", "linux"), detail: 1 }],
    ["no object", "curl"],
    ["null", null],
  ])("refuses %s", (_what, broken) => {
    expect(skipProblems(skipped(broken), "linux")).toEqual([
      { code: "SKIP_RECORD_INVALID", record: broken },
    ]);
  });

  it("refuses a record on a test that ran", () => {
    const ran = { skipped: false, record: record("curl", "linux") };
    expect(codes(ran, "linux")).toEqual(["SKIP_RECORD_INVALID"]);
  });

  it("finds each undeclared skip beside a test that passed", () => {
    const tests = [
      { skipped: false, record: undefined },
      ...Array.from({ length: 99 }, () => skipped()),
    ];
    expect(tests.flatMap((test) => codes(test, "linux"))).toEqual(
      Array.from({ length: 99 }, () => "SKIP_UNDECLARED")
    );
  });

  it("takes a case the volume lacks for a declaration, and never an unverified one", () => {
    const missing = { id: "C01", outcome: "n/a", detail: "no links" };
    const unverified = { id: "C02", outcome: "unverified", detail: "sudo" };
    const problem = { code: "CASE_UNVERIFIED", id: "C02", detail: "sudo" };
    const of = (reported: ReportedSkip) => skipProblems(reported, "linux");
    expect(of(skipped(undefined, [missing]))).toEqual([]);
    expect(of(skipped(undefined, [missing, unverified]))).toEqual([problem]);
    expect(of(skipped(undefined, [unverified]))).toEqual([
      { code: "SKIP_UNDECLARED" },
      problem,
    ]);
    expect(
      of({ skipped: false, record: undefined, cases: [unverified] })
    ).toEqual([problem]);
    expect(of(skipped(undefined, [null, "n/a"]))).toEqual([
      { code: "SKIP_UNDECLARED" },
    ]);
  });
});

it("reads back only a record from the text a runner passes on", () => {
  const absent: SkipRecord = { need: "fifo", system: "windows" };
  expect(readSkipText(skipText(absent))).toEqual(absent);
  for (const text of ["not on Windows", "", true, undefined])
    expect(readSkipText(text)).toBeUndefined();
});

it("refuses to write a text that would not read back as a record", () => {
  const unknownNeed: SkipRecord = {
    // @ts-expect-error 표에 없는 필요조건이다.
    need: "no such need",
    system: "windows",
  };
  expect(() => skipText(unknownNeed)).toThrow(
    failureOf(SkipRecordInvalid, { record: unknownNeed })
  );
});

it("does not run on a system no table names", () => {
  expect(() => testSystem("aix")).toThrow(
    failureOf(NotATestSystem, { platform: "aix" })
  );
});
