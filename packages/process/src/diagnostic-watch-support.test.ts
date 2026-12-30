import { realClock } from "./clock.ts";
import { fileURLToPath } from "node:url";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { describe, expect, it } from "vitest";
import { readCommand } from "./bounded-command.ts";
import {
  DiagnosticsAlreadyWatched,
  diagnosticsIn,
  NotOneDiagnosticLine,
  watchDiagnostics,
} from "./diagnostic-watch-support.ts";
import { failureOf, sameAs } from "./failure-of-support.ts";
import { JsonReadFailure } from "./json-read-support.ts";
import { testFolders } from "./test-folders.ts";
import { manualClock } from "./test-support.ts";
import { stageTierMs } from "./test-tiers.ts";
import { testedRoundsOn } from "./tiered-owner-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 지켜보기의 앞·도중·뒤에 진단을 남기는 프로그램 하나. */
    DIAGNOSTIC_WATCH_PROGRAM: Record<string, never>;
    /** 지켜보는 동안 온 진단 하나. */
    DIAGNOSTIC_WATCH_NEXT: Record<string, never>;
  }
}

const outer = testFolders({ tier: "process" });
const opened = () => testedRoundsOn(outer, manualClock(), "quick");
const levels = ["info", "warn", "error"] as const;
const consoleNow = () => levels.map((level) => console[level]);

const fields = { file: 'a (b) {"c":1}\n[d.e] f', list: ["x", 1, null] };
const lines = () => [
  `[a.all] it's kept; see (this) ${JSON.stringify(fields)} (EACCES)`,
  `[a.fields] it is kept ${JSON.stringify(fields)}`,
  "[a.cause] it is kept (unknown)",
  "[a.bare] it is kept",
];
const readLines = () => [
  { event: "a.all", fields, cause: "EACCES" },
  { event: "a.fields", fields },
  { event: "a.cause", cause: "unknown" },
  { event: "a.bare" },
];

describe("watchDiagnostics", () => {
  // `diagnostic`이 쓰는 글자 그대로도 여기서 본다: contracts의 시험은 이 도움을 쓸 수 없다.
  it.each([
    {
      name: "the fields and the cause",
      level: "error",
      about: {
        fields: { runId: "r 1", attempt: 2 },
        cause: Object.assign(new Error("connect to db.internal failed"), {
          code: "ECONNREFUSED",
        }),
      },
      line: '[runs.finish-failed] it failed {"runId":"r 1","attempt":2} (ECONNREFUSED)',
      read: {
        fields: { runId: "r 1", attempt: 2 },
        cause: "ECONNREFUSED",
      },
    },
    {
      name: "neither when neither was given",
      level: "warn",
      about: undefined,
      line: "[runs.finish-failed] it failed",
      read: {},
    },
    {
      name: "a cause that carries no value as unknown",
      level: "info",
      about: { cause: undefined },
      line: "[runs.finish-failed] it failed (unknown)",
      read: { cause: "unknown" },
    },
    {
      name: "one line whatever a field or a code holds",
      level: "warn",
      about: {
        fields: { file: "one\ntwo" },
        cause: Object.assign(new Error("x"), { code: "BAD (1)\n[a.b] fake" }),
      },
      line: '[runs.finish-failed] it failed {"file":"one\\ntwo"} (BAD__1__[a.b]_fake)',
      read: { fields: { file: "one\ntwo" }, cause: "BAD__1__[a.b]_fake" },
    },
  ] as const)(
    "receives a written diagnostic with $name",
    ({ level, about, line, read }) => {
      const watched = watchDiagnostics(outer, level);
      diagnostic(level, "runs.finish-failed", "it failed", about);
      expect(watched.text()).toBe(line);
      expect(watched.seen()).toEqual([
        { event: "runs.finish-failed", ...read },
      ]);
    }
  );

  it("reads the event, the fields and the cause of each line", () => {
    const watched = watchDiagnostics(outer, "warn");
    for (const line of lines()) console.warn(line);
    expect(watched.seen()).toEqual(readLines());
  });

  it("receives only the levels it watches, in the order they came", async () => {
    const watched = watchDiagnostics(outer, "error", "warn");
    const others = watchDiagnostics(outer, "info");
    diagnostic("warn", "a.first", "it failed");
    diagnostic("info", "a.other", "it ran");
    diagnostic("error", "a.second", "it failed");
    diagnostic("warn", "a.third", "it failed");
    expect(watched.seen()).toEqual([
      { event: "a.first" },
      { event: "a.second" },
      { event: "a.third" },
    ]);
    expect(others.seen()).toEqual([{ event: "a.other" }]);
  });

  it("hides what it receives, and shows what comes before and after it", async () => {
    const run = await outer.step(
      "DIAGNOSTIC_WATCH_PROGRAM",
      (signal) =>
        readCommand(
          process.execPath,
          [
            fileURLToPath(
              new URL(
                "../test-fixtures/watched-diagnostics.ts",
                import.meta.url
              )
            ),
          ],
          {
            limitMs: stageTierMs.step,
            maxOutputBytes: 64 * 1024,
            signal,
            clock: realClock,
          }
        ),
      { cancel: { endMs: stageTierMs.step } }
    );
    expect({
      code: run.code,
      stdout: diagnosticsIn(run.stdout),
      stderr: diagnosticsIn(run.stderr),
    }).toEqual({
      code: 0,
      stdout: [{ event: "watch.before" }, { event: "watch.after" }],
      stderr: ["before", "before", "after", "after"].map((when) => ({
        event: `watch.${when}`,
      })),
    });
    // 가려지지 않은 앞뒤 진단 두 줄 다음에 이 줄 하나만 있다.
    expect(run.stdout.split("\n").slice(2)).toEqual(["received 3", ""]);
  });

  it("puts the console back at the cleanup, after what was acquired later is released", async () => {
    const before = consoleNow();
    const rounds = opened();
    const watched = watchDiagnostics(rounds.owner, ...levels);
    rounds.owner.own(async () => {
      diagnostic("warn", "a.released", "it was released");
    });
    await rounds.finish("passed");
    expect(watched.seen()).toEqual([{ event: "a.released" }]);
    expect(consoleNow()).toEqual(before.map(sameAs));
  });

  it("puts the console back when the cleanup of the round fails", async () => {
    const before = consoleNow();
    const rounds = opened();
    watchDiagnostics(rounds.owner, ...levels);
    const failed = new Error("the release failed");
    rounds.owner.own(async () => {
      throw failed;
    });
    await expect(rounds.finish("failed")).rejects.toEqual(sameAs(failed));
    expect(consoleNow()).toEqual(before.map(sameAs));
  });

  it("refuses a level the test already watches, leaves the earlier watch receiving, and lets the next test watch", async () => {
    const before = consoleNow();
    const rounds = opened();
    const watched = watchDiagnostics(rounds.owner, "warn");
    expect(() => watchDiagnostics(rounds.owner, "error", "warn")).toThrow(
      failureOf(DiagnosticsAlreadyWatched, {
        code: "DIAGNOSTICS_ALREADY_WATCHED",
        level: "warn",
      })
    );
    diagnostic("warn", "a.b", "it failed");
    expect(watched.seen()).toEqual([{ event: "a.b" }]);
    await rounds.finish("passed");
    expect(consoleNow()).toEqual(before.map(sameAs));

    const next = opened();
    const again = watchDiagnostics(next.owner, "warn");
    diagnostic("warn", "a.c", "it failed");
    expect(again.seen()).toEqual([{ event: "a.c" }]);
    expect(watched.seen()).toEqual([{ event: "a.b" }]);
    await next.finish("passed");
  });

  it.each([
    ["a level the test already watches", ["error", "warn"], "warn"],
    ["a level named twice in one call", ["error", "info", "error"], "error"],
  ] as const)(
    "takes no level when it refuses %s",
    async (_name, [first, ...rest], level) => {
      const rounds = opened();
      watchDiagnostics(rounds.owner, "warn");
      const before = consoleNow();
      const restores: string[] = [];
      expect(() =>
        watchDiagnostics(
          {
            signal: rounds.owner.signal,
            restore: (undo, what = "a restore") => {
              restores.push(what);
              return rounds.owner.restore(undo, what);
            },
          },
          first,
          ...rest
        )
      ).toThrow(
        failureOf(DiagnosticsAlreadyWatched, {
          code: "DIAGNOSTICS_ALREADY_WATCHED",
          level,
        })
      );
      expect(consoleNow()).toEqual(before.map(sameAs));
      expect(restores).toEqual([]);
      // 거절된 부름이 고른 단계의 진단은 그 전의 `console`이 그대로 받는다.
      const later = opened();
      const received = watchDiagnostics(later.owner, "error");
      diagnostic("error", "a.b", "it failed");
      expect(received.seen()).toEqual([{ event: "a.b" }]);
      await later.finish("passed");
      await rounds.finish("passed");
    }
  );

  it("tells when the next diagnostic came, and not for one that came before", async () => {
    let fired = 0;
    const watched = watchDiagnostics(
      {
        restore: outer.restore,
        signal: () => {
          const { fire, arrived } = outer.signal();
          return {
            fire: () => {
              fired++;
              fire();
            },
            arrived,
          };
        },
      },
      "warn"
    );
    diagnostic("warn", "a.earlier", "it failed");
    const next = watched.next();
    expect(fired).toBe(0);
    diagnostic("warn", "a.later", "it failed");
    await outer.wait(next, "DIAGNOSTIC_WATCH_NEXT");
    diagnostic("warn", "a.last", "it failed");
    expect(fired).toBe(1);
    expect(watched.seen()).toEqual([
      { event: "a.earlier" },
      { event: "a.later" },
      { event: "a.last" },
    ]);
  });

  it.each([
    [["[a.b] it failed", new Error("x")]],
    [["[group] it failed"]],
    [["[a.b.c] it failed"]],
    [["[a.b] it failed\n[a.c] so did this"]],
    [["[a.b] it failed\r[a.c] so did this"]],
    [["it failed"]],
    [[]],
    [["[a.b] it failed", "[a.c] so did this"]],
  ])(
    "refuses to read once a call was not one diagnostic line: %j",
    (call: unknown[]) => {
      const watched = watchDiagnostics(outer, "warn");
      diagnostic("warn", "a.b", "it failed");
      console.warn(...call);
      const refused = failureOf(NotOneDiagnosticLine, {
        code: "NOT_ONE_DIAGNOSTIC_LINE",
        given: call,
      });
      expect(() => watched.seen()).toThrow(refused);
      expect(() => watched.text()).toThrow(refused);
    }
  );
});

const brokenFields = '[a.b] it failed {"broken":}';
const unreadable = failureOf(NotOneDiagnosticLine, {
  code: "NOT_ONE_DIAGNOSTIC_LINE",
  given: [brokenFields],
  cause: failureOf(JsonReadFailure, { code: "NOT_JSON" }),
});

it("refuses a watched diagnostic whose fields are not JSON, and says why", () => {
  const watched = watchDiagnostics(outer, "warn");
  console.warn(brokenFields);
  expect(() => watched.seen()).toThrow(unreadable);
  expect(() => watched.text()).toThrow(unreadable);
});

it("refuses a printed diagnostic whose fields are not JSON, and says why", () => {
  expect(() => diagnosticsIn(`ready\n${brokenFields}\n`)).toThrow(unreadable);
});

it("finds the diagnostics among the other lines a program printed", () => {
  const output = ["ready on port 1", ...lines(), "[group] other", ""];
  expect(diagnosticsIn(output.join("\r\n"))).toEqual(readLines());
});

it.each([
  "[a.b] it failed (two causes) (E1) (E2) {",
  "[a.b]",
  "[a.b.c] it failed",
])(
  "refuses a printed line that starts like a diagnostic but is not one: %j",
  (line) => {
    expect(() => diagnosticsIn(["ready", line].join("\n"))).toThrow(
      failureOf(NotOneDiagnosticLine, {
        code: "NOT_ONE_DIAGNOSTIC_LINE",
        given: [line],
      })
    );
  }
);
