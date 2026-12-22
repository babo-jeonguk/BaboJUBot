import { expect, it, vi } from "vitest";
import {
  TestResourceFailure,
  TestResourceMisuse,
  failureOf,
  sameAs,
  testFolders,
} from "@babojubot/process/testing";
import {
  ProviderOwnershipFailure,
  owningLaunchTree,
  providerOwnership,
  type CallLimits,
} from "./test-folders.ts";
import type {
  RunResult,
  RuntimeAdapter,
  SteerOutcome,
} from "@babojubot/contracts";
import { TreeStopFailure, reportAfter, treeStopMs } from "@babojubot/process";
import { fakeDeclarations } from "../testing.ts";
import { request } from "./test-support.ts";
import { publishCallPlans } from "./call-plans.ts";
import {
  callUsers,
  recordProcessUsers,
  trackProbeUsers,
} from "./users-ended.ts";
import { awaitedLater, neverAborted } from "@babojubot/process/test-cleanup";
import { sharedRelayHub } from "./shared-relay-hub-support.ts";
import {
  StageTimeout,
  entryState,
  manualClock,
  nestedReserveMs,
  stageTierMs,
  stagesOf,
  testedRoundsOn,
} from "@babojubot/process/test-support";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 폴더가 만들어지기까지. */
    TEST_FOLDERS_FOLDER: Record<string, never>;
    /** 맡긴 실행 시도가 끝나기를 기다리는 단계. */
    TEST_FOLDERS_HELD: Record<string, never>;
    /** 맡긴 제공자 호출의 거절을 받기까지. */
    TEST_FOLDERS_CALL: Record<string, never>;
    /** 시험 대상 정리가 단계의 상한을 걸기까지. */
    TEST_FOLDERS_SCHEDULED: Record<string, never>;
    /** 시험 대상 정리의 놓기가 시작되기까지. */
    TEST_FOLDERS_RELEASE: Record<string, never>;
    /** 시험 대상 회차에서 실제 시험 폴더가 만들어지기까지. */
    TEST_FOLDERS_FOLDER_READY: Record<string, never>;
    /** 맡긴 제공자 호출의 거절을 받는 바깥 단계. */
    TEST_FOLDERS_CALL_REFUSED: Record<string, never>;
    /** 시험 호출의 중계를 닫기까지. */
    TEST_FOLDERS_RELAY_CLOSE: Record<string, never>;
  }
}

// 폴더·프로그램 정리 자체의 시험은 @babojubot/process의 test-folders.test.ts에 있고, 여기는 프로바이더 연결 맡기기만 본다.
const outer = testFolders({ tier: "quick" });
const relayHub = sharedRelayHub(outer);
/**
 * 가짜 실행은 멈춤 신호를 받으면 곧 끝나고, 그 밖의 가짜 호출·실행 시도·끼워 넣기는 바로 끝난다.
 * 단계·호출의 선언 상한은 그 단계 티어 하나다.
 */
const callLimits = {
  execute: stageTierMs.step,
  checkReadiness: stageTierMs.step,
  steer: stageTierMs.step,
} satisfies CallLimits;
const cancelledResult: RunResult = {
  stopReason: "cancelled",
  error: null,
  summary: null,
  usage: null,
  nextSession: null,
};

function heldProvider(
  order: string[],
  root: string,
  { stuck = false }: { stuck?: boolean } = {}
) {
  const end = (): RunResult => {
    order.push(
      entryState(root) === "present" ? "run ended with folder" : "folder gone"
    );
    return cancelledResult;
  };
  // 시험이 풀기 전에 실패해도 이 파일 소유자의 정리가 첫 동기 단계에서 gate를 연다.
  const gate = outer.gate();
  const execute: RuntimeAdapter["execute"] = (_request, { signal }) =>
    stuck
      ? gate.wait(neverAborted).then(end)
      : new Promise<RunResult>((resolve) => {
          signal.addEventListener("abort", () => resolve(end()), {
            once: true,
          });
        });
  return {
    adapter: { ...fakeDeclarations(), execute } satisfies RuntimeAdapter,
    letGo: () => gate.open(),
  };
}

function leaveHeldRun(held: { run?: Promise<RunResult> }, root: string) {
  outer.own(async (deadline) => {
    if (held.run) await deadline.within(held.run, "TEST_FOLDERS_HELD");
  }, "the held provider run");
  outer.adopt(root);
}

const runOptions = () => ({
  signal: new AbortController().signal,
  emit: async () => {},
});

it("stops a provider run a failed test left in progress and removes the folder only after the run ends", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "quick");
  const owned = providerOwnership(rounds.owner);
  const root = await outer.wait(
    outer.observe(
      rounds.owner.within(
        rounds.owner.make("test-folders-"),
        "TEST_FOLDERS_FOLDER"
      ),
      "the test folder being made"
    ),
    "TEST_FOLDERS_FOLDER_READY"
  );
  const order: string[] = [];
  const provider = owned.ownProvider(heldProvider(order, root), callLimits);
  const run = awaitedLater(provider.adapter.execute(request(), runOptions()));
  expect(await rounds.settle()).toEqual([]);
  expect(order).toEqual(["run ended with folder"]);
  expect(entryState(root)).toBe("absent");
  expect(await run).toEqual(cancelledResult);
});

it("keeps the folder and fails by name when a provider run does not end after the stop", async () => {
  const clock = manualClock();
  const rounds = testedRoundsOn(outer, clock, "quick");
  const owned = providerOwnership(rounds.owner);
  const root = await outer.wait(
    outer.observe(
      rounds.owner.within(
        rounds.owner.make("test-folders-"),
        "TEST_FOLDERS_FOLDER"
      ),
      "the test folder being made"
    ),
    "TEST_FOLDERS_FOLDER_READY"
  );
  const held: { run?: Promise<RunResult> } = {};
  const order: string[] = [];
  const made = heldProvider(order, root, { stuck: true });
  leaveHeldRun(held, root);
  const provider = owned.ownProvider(made, callLimits);
  const run = awaitedLater(
    (held.run = provider.adapter.execute(request(), runOptions()))
  );
  const settling = awaitedLater(rounds.settle());
  await outer.step("TEST_FOLDERS_SCHEDULED", () =>
    clock.whenOnlyScheduled(stageTierMs.step)
  );
  clock.advance(stageTierMs.step);
  const failures = await settling;
  expect(failures).toEqual([
    failureOf(TestResourceFailure, {
      detail: {
        code: "END_UNCONFIRMED",
        what: "provider run",
        after: "cancel",
      },
      cause: failureOf(StageTimeout, {
        budget: "stage",
        stage: "ACQUISITION_END",
        subject: {},
        ms: stageTierMs.step,
      }),
    }),
  ]);
  const failure = failures[0];
  if (
    !(failure instanceof TestResourceFailure) ||
    !(failure.cause instanceof StageTimeout)
  )
    throw new Error("expected a wrapped stage timeout");
  expect(stagesOf(failure.cause)).toEqual({
    waiting: [],
    inProgress: [{ kind: "acquisition", stage: undefined, cancelled: true }],
  });
  expect(entryState(root)).toBe("present");
  made.letGo();
  expect(await run).toEqual(cancelledResult);
  expect(order).toEqual(["run ended with folder"]);
});

// 정리가 돌아오기만 기다리며 거절을 버리면 그 실패가 어디에도 남지 않는다.
it("reports a provider call's rejection the test did not receive", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "quick");
  const owned = providerOwnership(rounds.owner);
  const refused = new Error("the provider call failed");
  const call = awaitedLater(
    owned.ownCall(
      new AbortController().signal,
      () => Promise.reject(refused),
      stageTierMs.step
    )
  );
  expect(await rounds.settle()).toEqual([
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "provider run" },
      cause: sameAs(refused),
    }),
  ]); // 정리가 알린 뒤에 기다린 거절은 받은 것으로 치지 않는다(이미 알렸다).
  await expect(call).rejects.toBe(refused);
});

it("does not report a provider call's rejection the test received", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "quick");
  const owned = providerOwnership(rounds.owner);
  const refused = new Error("the provider call failed");
  const call = owned.ownCall(
    new AbortController().signal,
    () => Promise.reject(refused),
    stageTierMs.step
  );
  expect(
    await outer.wait(
      outer.observe(
        rounds.owner.rejection(call, "TEST_FOLDERS_CALL"),
        "the provider call's rejection"
      ),
      "TEST_FOLDERS_CALL_REFUSED"
    )
  ).toBe(refused);
  expect(await rounds.settle()).toEqual([]);
});

// 닫힌 소유자가 호출을 시작하면 그 호출이 추적 밖에 남는다.
it("does not start a provider call once its cleanup has begun", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "quick");
  const owned = providerOwnership(rounds.owner);
  const execute = vi.fn<RuntimeAdapter["execute"]>();
  const provider = owned.ownProvider(
    { adapter: { ...fakeDeclarations(), execute } satisfies RuntimeAdapter },
    callLimits
  );
  const cleaning = rounds.settle();
  expect(() => provider.adapter.execute(request(), runOptions())).toThrow(
    failureOf(TestResourceFailure, { code: "CLOSED" })
  );
  expect(execute).not.toHaveBeenCalled();
  expect(await cleaning).toEqual([]);
});

it("owns the runs of providers made by a factory passed around as a value", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "quick");
  const owned = providerOwnership(rounds.owner);
  const root = await outer.wait(
    outer.observe(
      rounds.owner.within(
        rounds.owner.make("test-folders-"),
        "TEST_FOLDERS_FOLDER"
      ),
      "the test folder being made"
    ),
    "TEST_FOLDERS_FOLDER_READY"
  );
  const order: string[] = [];
  const table = [
    { create: owned.owning(() => heldProvider(order, root), callLimits) },
  ];
  const runs = awaitedLater(
    Promise.all(
      table.map(({ create }) =>
        create().adapter.execute(request(), runOptions())
      )
    )
  );
  expect(await rounds.settle()).toEqual([]);
  expect(order).toEqual(["run ended with folder"]);
  expect(entryState(root)).toBe("absent");
  for (const result of await runs) expect(result).toEqual(cancelledResult);
});

it("owns a provider once even when it is handed to cleanup twice", async () => {
  const clock = manualClock();
  const rounds = testedRoundsOn(outer, clock, "quick");
  const owned = providerOwnership(rounds.owner);
  const root = await outer.wait(
    outer.observe(
      rounds.owner.within(
        rounds.owner.make("test-folders-"),
        "TEST_FOLDERS_FOLDER"
      ),
      "the test folder being made"
    ),
    "TEST_FOLDERS_FOLDER_READY"
  );
  const held: { run?: Promise<RunResult> } = {};
  const made = heldProvider([], root, { stuck: true });
  leaveHeldRun(held, root);
  const create = owned.owning(() => made, callLimits);
  const provider = owned.ownProvider(create(), callLimits);
  const run = awaitedLater(
    (held.run = provider.adapter.execute(request(), runOptions()))
  );
  const settling = awaitedLater(rounds.settle());
  await outer.step("TEST_FOLDERS_SCHEDULED", () =>
    clock.whenOnlyScheduled(stageTierMs.step)
  );
  clock.advance(stageTierMs.step);
  const failures = await settling;
  expect(failures).toEqual([
    failureOf(TestResourceFailure, {
      detail: {
        code: "END_UNCONFIRMED",
        what: "provider run",
        after: "cancel",
      },
      cause: failureOf(StageTimeout, {
        budget: "stage",
        stage: "ACQUISITION_END",
        subject: {},
        ms: stageTierMs.step,
      }),
    }),
  ]);
  made.letGo();
  expect(await run).toEqual(cancelledResult);
});

// 상한이 없으면 정리가 소유자 기본값으로 조용히 줄어든 시한을 쓰게 되므로 맡기지 않고 던진다.
/** 계획을 내는 가짜 연결: 호출마다 쓰는 쪽 하나를 달고 닫은 뒤, 시험이 정한 때 끝난다. */
function plannedProvider(followUp: "none" | "possible") {
  const users = outer.gate();
  const whole = outer.gate();
  let runs = 0;
  const execute: RuntimeAdapter["execute"] = async (_request, control) => {
    runs++;
    const recorded = callUsers(control);
    recorded.add(users.wait(neverAborted));
    recorded.close();
    await whole.wait(neverAborted);
    return cancelledResult;
  };
  const adapter = { ...fakeDeclarations(), execute } satisfies RuntimeAdapter;
  publishCallPlans(adapter, (input) => ({
    followUp,
    run: (control) => execute(input, control),
  }));
  return { provider: { adapter }, users, whole, runs: () => runs };
}

const plannedLimits = {
  ...callLimits,
  execute: 200_000,
  executeUsers: 79_000,
} satisfies CallLimits;

it("registers a call its product planned with one attempt in stages, so the releases start once the call's users ended", async () => {
  const clock = manualClock();
  const rounds = testedRoundsOn(outer, clock, "process");
  const owned = providerOwnership(rounds.owner);
  const order: string[] = [];
  const released = outer.signal();
  rounds.owner.acquire(
    () => "listener",
    async () => {
      order.push("listener released");
      released.fire();
    },
    "a listener"
  );
  const made = plannedProvider("none");
  const provider = owned.ownProvider(made.provider, plannedLimits);
  const run = awaitedLater(provider.adapter.execute(request(), runOptions()));
  const settling = awaitedLater(rounds.settle());
  await outer.step("TEST_FOLDERS_SCHEDULED", () =>
    clock.whenScheduled(plannedLimits.executeUsers)
  );
  expect(order).toEqual([]);
  made.users.open();
  await outer.wait(released.arrived, "TEST_FOLDERS_RELEASE");
  made.whole.open();
  expect(await settling).toEqual([]);
  expect(await run).toEqual(cancelledResult);
});

it("refuses before it starts a call that may open a second attempt when two attempts do not fit the cleanup", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "process");
  const owned = providerOwnership(rounds.owner);
  const made = plannedProvider("possible");
  const provider = owned.ownProvider(made.provider, {
    ...plannedLimits,
    execute: 160_000,
  });
  expect(() => provider.adapter.execute(request(), runOptions())).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CLEANUP_OVER_LIMIT",
        what: "provider run",
        wMs: 2 * 160_000 + nestedReserveMs,
        chain: [
          { what: "provider run", term: "end confirmation", ms: 320_000 },
          {
            what: "the owner around this round",
            term: "outer cleanup",
            ms: nestedReserveMs,
          },
        ],
      },
    })
  );
  expect(made.runs()).toBe(0);
  made.whole.open();
  expect(await rounds.settle()).toEqual([]);
});

it("refuses to own a provider whose steer has no end limit", () => {
  const owned = providerOwnership(outer);
  const { adapter } = heldProvider([], "unused");
  const steering: RuntimeAdapter = {
    ...adapter,
    steer: async () => "accepted",
  };
  expect(() =>
    owned.ownProvider(
      { adapter: steering },
      { execute: stageTierMs.step, checkReadiness: stageTierMs.step }
    )
  ).toThrow(
    failureOf(ProviderOwnershipFailure, {
      detail: { code: "NO_CALL_LIMIT", call: "steer" },
    })
  );
});

// 끼워 넣기는 멈춤 신호를 받지 않아 정리가 연결의 끼워 넣기 상한 안에서 그 끝을 확인한다.
it("keeps the folder and fails by name when a provider steer does not end", async () => {
  const clock = manualClock();
  const rounds = testedRoundsOn(outer, clock, "quick");
  const owned = providerOwnership(rounds.owner);
  const root = await outer.wait(
    outer.observe(
      rounds.owner.within(
        rounds.owner.make("test-folders-"),
        "TEST_FOLDERS_FOLDER"
      ),
      "the test folder being made"
    ),
    "TEST_FOLDERS_FOLDER_READY"
  );
  const { adapter } = heldProvider([], root);
  // 붙잡은 끼워 넣기는 이 파일 소유자의 gate를 기다린다: 시험이 끝나면 그 정리가 열고 남긴 폴더를 지운다.
  const gate = outer.gate();
  const steering: RuntimeAdapter = {
    ...adapter,
    steer: () => gate.wait(neverAborted).then((): SteerOutcome => "accepted"),
  };
  outer.adopt(root);
  const { steer } = owned.ownProvider(
    { adapter: steering },
    callLimits
  ).adapter;
  if (steer === undefined) throw new Error("the owned adapter lost its steer");
  const steered = awaitedLater(
    steer({
      runId: "run",
      messageId: "message",
      conversationId: "conversation",
      body: "steer",
    })
  );
  const settling = awaitedLater(rounds.settle());
  await outer.step("TEST_FOLDERS_SCHEDULED", () =>
    clock.whenOnlyScheduled(stageTierMs.step)
  );
  clock.advance(stageTierMs.step);
  const failures = await settling;
  expect(failures).toEqual([
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "ACQUISITION_END",
      subject: {},
      ms: stageTierMs.step,
    }),
  ]);
  const failure = failures[0];
  if (!(failure instanceof StageTimeout))
    throw new Error("expected a stage timeout");
  expect(stagesOf(failure)).toEqual({
    waiting: [],
    inProgress: [{ kind: "acquisition", stage: undefined, cancelled: false }],
  });
  expect(entryState(root)).toBe("present");
  gate.open();
  await expect(steered).resolves.toBe("accepted");
});

// 실행 시도의 끝(`done`)은 그 프로그램이 끝났다는 증거가 아니다: 제품은 트리의 끝을 확인하지 못해도 `broken: true`로 끝낸다.
it.each([
  { broken: false, cleanup: "removes", left: false },
  { broken: true, cleanup: "keeps", left: true },
])(
  "ends a run attempt it owns and $cleanup the folder when the attempt reports broken: $broken",
  async ({ broken, left }) => {
    const rounds = testedRoundsOn(outer, manualClock(), "quick");
    const owned = providerOwnership(rounds.owner);
    const root = await outer.wait(
      outer.observe(
        rounds.owner.within(
          rounds.owner.make("test-folders-"),
          "TEST_FOLDERS_FOLDER"
        ),
        "the test folder being made"
      ),
      "TEST_FOLDERS_FOLDER_READY"
    );
    outer.adopt(root);
    const ended: string[] = [];
    owned.ownRun(
      () => ({
        end: () => ended.push("end"),
        done: Promise.resolve({ broken }),
      }),
      stageTierMs.step
    );
    const failures = await rounds.settle();
    if (broken)
      expect(failures).toEqual([
        failureOf(ProviderOwnershipFailure, {
          detail: { code: "RUN_BROKEN" },
        }),
      ]);
    else expect(failures).toEqual([]);
    expect(ended).toEqual(["end"]);
    expect(entryState(root)).toBe(left ? "present" : "absent");
  }
);

/** 쓰는 쪽의 끝과 전체의 끝을 시험이 정하는 가짜 실행 시도. */
function stagedRun(broken: boolean, recorded = true) {
  const users = outer.gate();
  const whole = outer.gate();
  const ended: string[] = [];
  const run = {
    end: () => ended.push("end"),
    done: whole.wait(neverAborted).then(() => ({ broken })),
  };
  // 제품의 실행 시도처럼 쓰는 쪽의 끝을 같은 기록에 단다.
  if (recorded)
    recordProcessUsers(
      run,
      undefined,
      Promise.resolve({
        stopped: true,
        outputClosed: true,
        frames: users.wait(neverAborted),
      })
    );
  return { run, users, whole, ended };
}
const stagedRunLimits = { endMs: 200_000, usersMs: 79_000 };

it("registers a run attempt with its users' limit in stages, so the releases start once the run's users ended", async () => {
  const clock = manualClock();
  const rounds = testedRoundsOn(outer, clock, "process");
  const owned = providerOwnership(rounds.owner);
  const order: string[] = [];
  const released = outer.signal();
  rounds.owner.acquire(
    () => "listener",
    async () => {
      order.push("listener released");
      released.fire();
    },
    "a listener"
  );
  const made = stagedRun(false);
  owned.ownRunInStages(() => made.run, stagedRunLimits);
  const settling = awaitedLater(rounds.settle());
  await outer.step("TEST_FOLDERS_SCHEDULED", () =>
    clock.whenScheduled(stagedRunLimits.usersMs)
  );
  expect(made.ended).toEqual(["end"]);
  expect(order).toEqual([]);
  made.users.open();
  await outer.wait(released.arrived, "TEST_FOLDERS_RELEASE");
  made.whole.open();
  expect(await settling).toEqual([]);
});

it("waits for the whole end of a run attempt whose users' end it cannot read, and fails it by name", async () => {
  const clock = manualClock();
  const rounds = testedRoundsOn(outer, clock, "process");
  const owned = providerOwnership(rounds.owner);
  const made = stagedRun(false, false);
  owned.ownRunInStages(() => made.run, stagedRunLimits);
  const settling = awaitedLater(rounds.settle());
  // 쓰는 쪽의 끝을 모르면 정리는 실행 전체의 끝을 그 상한으로 기다린다.
  await outer.step("TEST_FOLDERS_SCHEDULED", () =>
    clock.whenScheduled(stagedRunLimits.endMs)
  );
  expect(made.ended).toEqual(["end"]);
  made.whole.open();
  expect(await settling).toEqual([
    failureOf(TestResourceFailure, {
      detail: { code: "USERS_UNCONFIRMED", what: "run attempt", held: [] },
    }),
  ]);
});

it("fails a run attempt registered in stages by name when it reports broken", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "process");
  const owned = providerOwnership(rounds.owner);
  const made = stagedRun(true);
  owned.ownRunInStages(() => made.run, stagedRunLimits);
  made.users.open();
  made.whole.open();
  // 시험이 받지 않은 등록의 실패로 알린다: 그 원인이 이름 있는 실패다.
  expect(await rounds.settle()).toEqual([
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "run attempt" },
      cause: failureOf(ProviderOwnershipFailure, {
        detail: { code: "RUN_BROKEN" },
      }),
    }),
  ]);
});

/** 제어 객체가 없는 제품 호출(격리 확인 등)처럼, 쓰는 쪽의 끝을 돌려준 Promise에 다는 가짜 호출. 끝은 시험이 정한다. */
function recordedCall(records: boolean) {
  const users = outer.gate();
  const whole = outer.gate();
  const call = () =>
    trackProbeUsers((opened) => {
      if (records) {
        const relay = relayHub.open({
          identity: { organizationId: "organization", agentId: "agent" },
          required: [],
        });
        const closing = outer.step("TEST_FOLDERS_RELAY_CLOSE", () =>
          relay.close()
        );
        opened(
          relay,
          users.wait(neverAborted).then(() => true)
        );
        return closing
          .then(() => whole.wait(neverAborted))
          .then(() => "probed");
      }
      return whole.wait(neverAborted).then(() => "probed");
    });
  return { call, users, whole };
}

/** 맡긴 호출의 쓰는 쪽 끝을 단계로 기다리는 장면. 정리의 놓기는 `ends` 쪽 끝이 와야 시작한다. */
async function callInStages(records: boolean, ends: "users" | "whole") {
  const clock = manualClock();
  const rounds = testedRoundsOn(outer, clock, "process");
  const owned = providerOwnership(rounds.owner);
  const order: string[] = [];
  const released = outer.signal();
  rounds.owner.acquire(
    () => "listener",
    async () => {
      order.push("listener released");
      released.fire();
    },
    "a listener"
  );
  const made = recordedCall(records);
  const called = awaitedLater(
    owned.ownCallInStages(neverAborted, made.call, stagedRunLimits)
  );
  const settling = awaitedLater(rounds.settle());
  await outer.step("TEST_FOLDERS_SCHEDULED", () =>
    clock.whenScheduled(stagedRunLimits.usersMs)
  );
  expect(order).toEqual([]);
  made[ends].open();
  await outer.wait(released.arrived, "TEST_FOLDERS_RELEASE");
  made.users.open();
  made.whole.open();
  expect(await called).toBe("probed");
  expect(await settling).toEqual([]);
}

// Windows는 Docker 격리를 지원하지 않는다(docs/providers.md 격리 실행): 격리 검사와 그 중계는 Linux·macOS에서만 연다.
it.skipIf(process.platform === "win32")(
  "registers a call that returns its users' end in stages, so the releases wait for the users' end",
  () => callInStages(true, "users")
);

it("registers a call that returns no users' end in stages, so the releases wait for the whole end", () =>
  callInStages(false, "whole"));

const treeStopLimitMs = reportAfter(treeStopMs);
const treeStop = { stopMs: treeStopLimitMs, TreeStopFailure };

it("does not launch a tree once its cleanup has begun", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "quick");
  const owned = providerOwnership(rounds.owner);
  const launch = vi.fn(() => ({ stop: async () => {} }));
  const cleaning = rounds.settle();
  expect(() => owned.ownLaunchedTree(launch, treeStop, {})).toThrow(
    failureOf(TestResourceFailure, { code: "CLOSED" })
  );
  expect(launch).not.toHaveBeenCalled();
  expect(await cleaning).toEqual([]);
});

it("does not start a run attempt once its cleanup has begun", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "quick");
  const owned = providerOwnership(rounds.owner);
  const start = vi.fn(() => ({
    end: () => {},
    done: Promise.resolve({ broken: false }),
  }));
  const cleaning = rounds.settle();
  expect(() => owned.ownRun(start, stageTierMs.step)).toThrow(
    failureOf(TestResourceFailure, { code: "CLOSED" })
  );
  expect(start).not.toHaveBeenCalled();
  expect(await cleaning).toEqual([]);
});

// 정리는 끄기의 실패를 오류 `code`로만 판정한다: 장면이 선언한 코드 하나는 받고, 그 밖의 코드는 정리 실패로 폴더를 남긴다.
// 코드 없이 이름만 같은 오류는 그 장면의 답이 아니다.
type TestedStopCode = "TREE_LEFT" | "SUPERVISOR_NOT_ENDED";
const stopFailureFor = (failure: TestedStopCode, by: "code" | "name") => {
  if (by === "name")
    return Object.assign(new Error(`stop failed (${failure})`), {
      name: failure,
    });
  switch (failure) {
    case "TREE_LEFT":
      return new TreeStopFailure("TREE_LEFT", `stop failed (${failure})`, {
        left: "1 (the tree did not end)",
        leftReason: "TREE_NOT_ENDED",
      });
    case "SUPERVISOR_NOT_ENDED":
      return new TreeStopFailure(failure, `stop failed (${failure})`);
  }
};

it.each([
  { failure: undefined, by: "code", expectStop: undefined, kept: false },
  {
    failure: "TREE_LEFT",
    by: "code",
    expectStop: "TREE_LEFT" as const,
    kept: false,
  },
  {
    failure: "SUPERVISOR_NOT_ENDED",
    by: "code",
    expectStop: "TREE_LEFT" as const,
    kept: true,
  },
  { failure: "TREE_LEFT", by: "code", expectStop: undefined, kept: true },
  {
    failure: "TREE_LEFT",
    by: "name",
    expectStop: "TREE_LEFT" as const,
    kept: true,
  },
] as const)(
  "judges a launched tree's real stop that fails with $failure (by $by) when the scene expects $expectStop",
  async ({ failure, by, expectStop, kept }) => {
    const rounds = testedRoundsOn(outer, manualClock(), "quick");
    const owned = providerOwnership(rounds.owner);
    const root = await outer.wait(
      outer.observe(
        rounds.owner.within(
          rounds.owner.make("test-folders-"),
          "TEST_FOLDERS_FOLDER"
        ),
        "the test folder being made"
      ),
      "TEST_FOLDERS_FOLDER_READY"
    );
    outer.adopt(root);
    const stops: string[] = [];
    const stopFailure = failure ? stopFailureFor(failure, by) : undefined;
    const tree = {
      stop: async () => {
        stops.push("real stop");
        if (stopFailure) throw stopFailure;
      },
    };
    // 이 파일에는 경계 대역이 없어 전역 소유자를 두지 않는다. 대역이 부르는 정리를 직접 부른다.
    const launched = owned.ownLaunchedTree(() => tree, treeStop, {
      expectStop,
    });
    expect(launched).toBe(tree);
    const failures = await rounds.settle();
    if (kept) expect(failures).toEqual([sameAs(stopFailure)]);
    else expect(failures).toEqual([]);
    expect(stops).toEqual(["real stop"]);
    expect(entryState(root)).toBe(kept ? "present" : "absent");
  }
);

const boundaryReal = {
  launchTree: () => ({ stop: async (..._received: unknown[]) => {} }),
  treeStopMs,
  reportAfter,
  TreeStopFailure,
};
// 대역과 그 트리 주인은 파일에 하나라(제품이 부르는 모듈 갈음) 설치 전·주인 없음·붙이기·두 번째 붙이기 거절·두 장면의 판정을 한 시험에서 차례로 본다.
it("owns launched trees only through one provider ownership attached to the boundary double, and judges how the product called the failing tree stop", async () => {
  expect(() => providerOwnership(outer).treeScene({}, () => {})).toThrow(
    failureOf(ProviderOwnershipFailure, {
      detail: { code: "TREE_BOUNDARY_MISSING" },
    })
  );
  const boundary = owningLaunchTree(boundaryReal);
  expect(() => boundary.launchTree()).toThrow(
    failureOf(ProviderOwnershipFailure, { detail: { code: "NO_TREE_OWNER" } })
  );
  const rounds = testedRoundsOn(outer, manualClock(), "quick");
  const owned = providerOwnership(rounds.owner);
  expect(() => providerOwnership(rounds.owner)).toThrow(
    failureOf(ProviderOwnershipFailure, {
      detail: { code: "TREE_OWNER_ALREADY_ATTACHED" },
    })
  );
  owned.treeScene({ failProductStop: "without-stopping" }, () => {});
  expect(await rounds.settle()).toEqual([
    failureOf(ProviderOwnershipFailure, {
      detail: { code: "STOP_NOT_CALLED" },
    }),
  ]);
  rounds.open();
  const launched = owned.treeScene(
    { failProductStop: "without-stopping" },
    () => boundary.launchTree()
  );
  await expect(launched.stop("first", "second")).rejects.toEqual(
    failureOf(TreeStopFailure, {
      code: "TREE_LEFT",
      left: "1 (the tree did not end)",
      leftReason: "TREE_NOT_ENDED",
    })
  );
  expect(await rounds.settle()).toEqual([
    failureOf(ProviderOwnershipFailure, {
      detail: { code: "STOP_ARGUMENTS", argumentCounts: [2] },
    }),
  ]);
});
