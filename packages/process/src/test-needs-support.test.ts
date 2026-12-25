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
import { createServer } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { hasErrorCode } from "@babojubot/contracts";
import { runCommand } from "./bounded-command.ts";
import { failureOf } from "./failure-of-support.ts";
import { OutputLines, lineMatching } from "./ready-line-support.ts";
import { testFolders } from "./test-folders.ts";
import {
  absenceOf,
  missingOn,
  NotATestSystem,
  osBehaviourNames,
  readSkipText,
  skipProblems,
  skipText,
  testSystem,
  testSystems,
  type Need,
  type ReportedSkip,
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
        if (hasErrorCode(...codes)(error))
          return (error as NodeJS.ErrnoException).code!;
        throw error;
      }
    )
  );
/** 프로그램 하나의 끝. 그 프로그램이 없으면 `absent`. */
const ended = (command: string, args: string[]) =>
  owner.step(
    "NEED_BEHAVIOUR",
    (signal) =>
      runCommand(command, args, {
        limitMs: stageTierMs.step,
        maxOutputBytes: 4096,
        signal,
      }).catch((error: unknown) => {
        if (hasErrorCode("ENOENT")(error)) return "absent" as const;
        throw error;
      }),
    { cancel: { endMs: stageTierMs.step } }
  );
const node = (script: string) => ended(process.execPath, ["-e", script]);

/** 동작마다 실제로 해 본 결과. OS의 이름은 보지 않는다. */
const performed = {
  "file-path-socket": async () => {
    const file = path.join(await folder(), "s");
    const server = createServer();
    return owner.step("NEED_BEHAVIOUR", async () => {
      const listening = await new Promise<boolean>((resolve, reject) => {
        server.once("error", (error) =>
          hasErrorCode("EACCES")(error) ? resolve(false) : reject(error)
        );
        server.listen(file, () => resolve(true));
      });
      if (!listening) return false;
      const isSocket = (await lstat(file)).isSocket();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
      return isSocket;
    });
  },
  fifo: async () => {
    const file = path.join(await folder(), "fifo");
    await ended("mkfifo", [file]);
    return done(() =>
      lstat(file).then(
        (entry) => entry.isFIFO(),
        (error: unknown) => {
          if (hasErrorCode("ENOENT")(error)) return false;
          throw error;
        }
      )
    );
  },
  procfs: async () => {
    const file = `/proc/${process.pid}/stat`;
    return (await answer(() => readFile(file), "ENOENT")) === "done";
  },
  "signal-handling": async () => {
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
    const [code] = await owner.wait(exit, "NEED_CHILD_EXIT");
    return code === 7;
  },
  "end-by-signal": async () => {
    const end = await node(
      `process.kill(process.pid, "SIGTERM"); setInterval(() => {}, 1000);`
    );
    return end !== "absent" && end.signal === "SIGTERM";
  },
  "process-groups": async () => {
    const child = owner.ownChild(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: true,
        stdio: "ignore",
      })
    );
    const asked = await answer(
      async () => process.kill(-child.pid!, 0),
      "ESRCH"
    );
    return asked === "done";
  },
  "process-listing-commands": async () => {
    const asked = await ended("ps", ["-o", "pid=", "-p", String(process.pid)]);
    const found = await ended("pgrep", ["-f", "."]);
    return (
      asked !== "absent" &&
      asked.stdout.trim() === String(process.pid) &&
      found !== "absent" &&
      found.code === 0
    );
  },
  "posix-open-errors": async () => {
    const root = await folder();
    const [a, b, file] = ["a", "b", "file"].map((name) =>
      path.join(root, name)
    ) as [string, string, string];
    await done(async () => {
      await writeFile(file, "x");
      // 정션은 Windows에서 권한 없이 만든다. 다른 OS는 종류를 보지 않는다.
      await symlink(b, a, "junction");
      await symlink(a, b, "junction");
    });
    const refusals = ["ELOOP", "ENOTDIR", "ENOENT", "UNKNOWN"];
    const [loop, notFolder] = [
      await answer(() => readFile(path.join(a, "x")), ...refusals),
      await answer(() => readFile(path.join(file, "x")), ...refusals),
    ];
    return loop === "ELOOP" && notFolder === "ENOTDIR";
  },
  "replacing-an-open-file": async () => {
    const root = await folder();
    const [place, other] = [path.join(root, "a"), path.join(root, "b")];
    await done(async () => {
      await writeFile(place, "old");
      await writeFile(other, "new");
    });
    const handle = await owner.within(
      owner.acquire(
        () => open(place),
        (opened, deadline) => deadline.within(opened.close(), "NEED_BEHAVIOUR"),
        "the open file"
      ),
      "NEED_BEHAVIOUR"
    );
    const replaced = await answer(
      () => rename(other, place),
      "EPERM",
      "EACCES",
      "EBUSY"
    );
    await owner.end(handle);
    return replaced === "done";
  },
  "no-follow-open": async () => {
    if (constants.O_NOFOLLOW === undefined) return false;
    const root = await folder();
    const link = path.join(root, "link");
    await done(async () => {
      await writeFile(path.join(root, "file"), "x");
      await symlink("file", link);
    });
    const refused = await answer(
      async () =>
        (await open(link, constants.O_RDONLY | constants.O_NOFOLLOW)).close(),
      "ELOOP"
    );
    return refused === "ELOOP";
  },
  "posix-shell": async () => {
    const end = await ended("/bin/sh", ["-c", "exit 7"]);
    return end !== "absent" && end.code === 7;
  },
  "execute-permission": async () => {
    const file = path.join(await folder(), "program");
    await done(() => writeFile(file, "#!/bin/sh\n", { mode: 0o600 }));
    const refused = await answer(
      () =>
        runCommand(file, [], {
          limitMs: stageTierMs.step,
          maxOutputBytes: 4096,
        }),
      "EACCES",
      "ENOENT",
      "UNKNOWN",
      "EFTYPE"
    );
    return refused === "EACCES";
  },
  // Windows의 Node는 번호 0~2를 닫지 않고 닫았다고 답한다(libuv `fs__close`).
  "closing-standard-input": async () => {
    const end = await node(
      `const fs = require("node:fs"); fs.closeSync(0); try { fs.fstatSync(0); console.log("open"); } catch (error) { console.log(error.code); }`
    );
    return end !== "absent" && end.stdout.trim() === "EBADF";
  },
  "quotes-in-file-names": async () => {
    const root = await folder();
    const name = 'a"b\tc\nd';
    const written = await answer(
      () => writeFile(path.join(root, name), "x"),
      "ENOENT",
      "EINVAL"
    );
    if (written !== "done") return false;
    return (await done(() => readdir(root))).includes(name);
  },
} satisfies Record<(typeof osBehaviourNames)[number], () => Promise<boolean>>;

it.each(osBehaviourNames)(
  "this system has %s exactly when the table says so",
  async (name) => {
    expect(await performed[name]()).toBe(!missingOn(name, testSystem()));
  }
);

describe("judging a reported skip", () => {
  const record = (need: string, system: string, detail?: string) => ({
    need,
    system,
    ...(detail === undefined ? {} : { detail }),
  });
  const skipped = (record?: unknown, cases?: unknown): ReportedSkip => ({
    skipped: true,
    record,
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
  const absent = absenceOf("fifo", "windows")!;
  expect(readSkipText(skipText(absent))).toEqual(absent);
  for (const text of ["not on Windows", "", true, undefined])
    expect(readSkipText(text)).toBeUndefined();
});

it("does not run on a system no table names", () => {
  expect(() => testSystem("aix")).toThrow(
    failureOf(NotATestSystem, { platform: "aix" })
  );
});
