import assert from "node:assert/strict";
import { test } from "node:test";
import { manualClock } from "@babojubot/process/test-support";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import {
  liveScenes,
  movedToFreshSession,
  onCommandShown,
  parseScenes,
  sameSession,
  sceneRunner,
  usageFacts,
  verdict,
} from "./provider-scenes.mjs";

const all = { steer: true, precompact: true };
const none = { steer: false, precompact: false };

test("runs every scene the connection can do when none is chosen", () => {
  assert.deepEqual(parseScenes([], all), {
    record: false,
    scenes: liveScenes.map((scene) => scene.id),
  });
  assert.deepEqual(parseScenes(["--record"], none), {
    record: true,
    scenes: ["finish", "background", "resume", "cancel", "unusable-session"],
  });
});

test("checks only the arguments before the connection exists", () => {
  assert.deepEqual(parseScenes(["--scenes=steer"], null).scenes, ["steer"]);
  assert.throws(() => parseScenes(["--scenes=finsh"], null), {
    name: "ScenesRefused",
    code: "UNKNOWN_SCENE",
  });
});

test("runs only the chosen scenes", () => {
  assert.deepEqual(parseScenes(["--scenes=resume, cancel"], none).scenes, [
    "resume",
    "cancel",
  ]);
});

// 오타 하나로 아무 장면도 돌지 않고 "모두 성공"을 보거나, 고르려던 장면 대신 모든 장면이 돌아 사용량을 쓰지 않는다.
for (const [name, code, flags, capabilities = all] of [
  ["an unknown scene", "UNKNOWN_SCENE", ["--scenes=finsh"]],
  ["an empty choice", "NO_SCENE_CHOSEN", ["--scenes="]],
  ["a choice of commas only", "NO_SCENE_CHOSEN", ["--scenes=,,"]],
  ["two choices", "SCENES_GIVEN_TWICE", ["--scenes=finish", "--scenes=cancel"]],
  [
    "an unknown argument such as a misspelled choice",
    "UNKNOWN_ARGUMENT",
    ["--scene=finish"],
  ],
  [
    "a scene the connection cannot do",
    "CAPABILITY_MISSING",
    ["--scenes=steer"],
    none,
  ],
]) {
  test(`refuses ${name} before any call`, () => {
    assert.throws(() => parseScenes(flags, capabilities), {
      name: "ScenesRefused",
      code,
    });
  });
}

test("speaks to a run only while its command is shown, and fails the scene otherwise", async () => {
  let spoken = 0;
  const act = async (shown) => {
    spoken++;
    return { ok: true, shown };
  };
  assert.deepEqual(await onCommandShown(0, act), {
    ok: false,
    commandNotShown: true,
  });
  assert.equal(spoken, 0);
  assert.deepEqual(await onCommandShown(2, act), { ok: true, shown: 2 });
});

test("passes only when every chosen scene ran and passed", () => {
  assert.deepEqual(
    verdict(
      [
        { scene: "finish", ok: true },
        { scene: "cancel", ok: true },
      ],
      ["finish", "cancel"]
    ),
    { passed: ["finish", "cancel"], failed: [], missing: [], ok: true }
  );
  /** @type {Array<[string, Array<{ scene: string, ok?: unknown, failed?: string }>, string[]]>} */
  const failing = [
    ["no scene at all", [], []],
    [
      "no result for a chosen scene",
      [{ scene: "finish", ok: true }],
      ["finish", "cancel"],
    ],
    ["a failed scene", [{ scene: "finish", ok: false }], ["finish"]],
    ["a scene that threw", [{ scene: "finish", failed: "boom" }], ["finish"]],
    [
      "a truthy non-boolean result",
      [{ scene: "finish", ok: "yes" }],
      ["finish"],
    ],
  ];
  for (const [name, results, scenes] of failing)
    assert.equal(verdict(results, scenes).ok, false, name);
  assert.deepEqual(
    verdict([{ scene: "finish", ok: true }], ["finish", "cancel"]).missing,
    ["cancel"]
  );
});

test("counts a scene left unrun after a failed scene as not run, not failed", () => {
  assert.deepEqual(
    verdict(
      [
        { scene: "a", ok: true },
        {
          scene: "b",
          failed: "x",
          failures: [{ code: "SCENE_DEADLINE" }],
        },
        {
          scene: "c",
          notRun: true,
          failures: [{ code: "PREVIOUS_SCENE_FAILED", scene: "b" }],
        },
      ],
      ["a", "b", "c"]
    ),
    { passed: ["a"], failed: ["b"], missing: ["c"], ok: false }
  );
});

test("does not start the scenes after a scene that ended at its deadline", async () => {
  const timers = manualClock();
  const runner = sceneRunner({ chosen: ["a", "b"], timers });
  const started = [];
  const first = awaitedLater(
    runner.attempt(
      "a",
      1000,
      (signal) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        })
    )
  );
  await timers.whenScheduled(1000);
  timers.advance(1000);
  await first;
  await runner.attempt("b", 1000, async () => {
    started.push("b");
    return { ok: true };
  });
  assert.deepEqual(started, []);
  assert.equal(runner.results[0].failures[0].code, "SCENE_DEADLINE");
  assert.deepEqual(runner.results[1], {
    scene: "b",
    notRun: true,
    failures: [{ code: "PREVIOUS_SCENE_FAILED", scene: "a" }],
  });
});

test("does not start the scenes after a scene that failed before its deadline", async () => {
  const timers = manualClock();
  const runner = sceneRunner({ chosen: ["a", "b"], timers });
  const started = [];
  await runner.attempt("a", 1000, () =>
    Promise.reject(
      Object.assign(new Error("run detail failed"), {
        code: "RUN_DETAIL_FAILED",
      })
    )
  );
  await runner.attempt("b", 1000, async () => {
    started.push("b");
    return { ok: true };
  });
  assert.deepEqual(started, []);
  assert.equal(runner.results[0].failures[0].code, "RUN_DETAIL_FAILED");
  assert.deepEqual(runner.results[1], {
    scene: "b",
    notRun: true,
    failures: [{ code: "PREVIOUS_SCENE_FAILED", scene: "a" }],
  });
});

test("keeps starting scenes after a scene whose checks failed", async () => {
  const runner = sceneRunner({ chosen: ["a", "b"], timers: manualClock() });
  const started = [];
  await runner.attempt("a", 1000, async () => ({ ok: false }));
  await runner.attempt("b", 1000, async () => {
    started.push("b");
    return { ok: true };
  });
  const skipped = await runner.attempt("z", 1000, async () => {
    started.push("z");
    return { ok: true };
  });
  assert.deepEqual(started, ["b"]);
  assert.equal(skipped, undefined);
  assert.deepEqual(runner.results, [
    { scene: "a", ok: false },
    { scene: "b", ok: true },
  ]);
});

test("counts the session usage scene only when the session left its usage facts", () => {
  const now = Date.parse("2026-11-20T00:01:00Z");
  const row = {
    state: { id: "session-1" },
    maintenance: {
      tokens: 1200,
      ttlMs: 300_000,
      lastRequestAt: "2026-11-20T00:00:00Z",
      tools: ["a"],
    },
  };
  assert.deepEqual(usageFacts(row, now), {
    ok: true,
    noSession: false,
    maintenance: {
      tokens: 1200,
      ttlMs: 300_000,
      lastRequestAgeSeconds: 60,
      tools: 1,
    },
    sessionKeys: ["id"],
  });
  /** @type {Array<[string, unknown]>} */
  const broken = [
    ["no session", undefined],
    ["no usage facts", { ...row, maintenance: null }],
    ["no session id", { ...row, state: {} }],
    [
      "no tokens",
      { ...row, maintenance: { ...row.maintenance, tokens: undefined } },
    ],
    ["zero tokens", { ...row, maintenance: { ...row.maintenance, tokens: 0 } }],
    ["no lifetime", { ...row, maintenance: { ...row.maintenance, ttlMs: 0 } }],
    [
      "an unreadable time",
      { ...row, maintenance: { ...row.maintenance, lastRequestAt: "later" } },
    ],
  ];
  for (const [name, facts] of broken)
    assert.equal(usageFacts(facts, now).ok, false, name);
});

test("needs both session ids before calling a session new or the same", () => {
  assert.equal(
    movedToFreshSession({ previousId: "a", fake: "b", after: "c" }),
    true
  );
  assert.equal(
    movedToFreshSession({ previousId: "a", fake: "b", after: undefined }),
    false
  );
  assert.equal(
    movedToFreshSession({ previousId: "a", fake: "b", after: "b" }),
    false
  );
  assert.equal(
    movedToFreshSession({ previousId: "a", fake: "b", after: "a" }),
    false
  );
  assert.equal(sameSession("a", "a"), true);
  assert.equal(sameSession(undefined, undefined), false);
  assert.equal(sameSession("a", "b"), false);
});
