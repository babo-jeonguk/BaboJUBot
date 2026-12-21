import { existsSync } from "node:fs";
import { expect, it, vi } from "vitest";
import {
  TestResourceFailure,
  failureOf,
  drivenTestFolders,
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
import { request, waitMs } from "./test-support.ts";
import {
  awaitedLater,
  folderMakeMs,
  neverAborted,
} from "@babojubot/process/test-cleanup";

// 폴더·프로그램 정리 자체의 시험은 @babojubot/process의 test-folders.test.ts에 있고, 여기는 프로바이더 연결 맡기기만 본다.
function folders(options?: { stopTimeoutMs?: number }) {
  const owner = drivenTestFolders(options);
  return { ...owner, ...providerOwnership(owner) };
}
/**
 * 가짜 실행은 멈춤 신호를 받고 20 ms 뒤, 그 밖의 가짜 호출·실행 시도·끼워 넣기는 바로 끝난다.
 * 제품 상한이 없는 일이라 시험의 보고하는 기다림 하나(`waitMs`)를 준다.
 */
const fakeCallLimits = {
  execute: waitMs,
  checkReadiness: waitMs,
  steer: waitMs,
} satisfies CallLimits;
/** 정리가 이 시한에 걸려 실패하는 것을 짧게 본다(결과는 길이와 무관하다). */
const stuckEndMs = 50;
const stuckCallLimits = {
  execute: stuckEndMs,
  checkReadiness: stuckEndMs,
  steer: stuckEndMs,
} satisfies CallLimits;
/** 시험하는 소유자가 일부러 남긴 폴더와 붙잡은 실행을 맡는다. */
const leftovers = testFolders();

function heldProvider(
  order: string[],
  root: string,
  { stuck = false }: { stuck?: boolean } = {}
) {
  const end = (): RunResult => {
    order.push(existsSync(root) ? "run ended with folder" : "folder gone");
    return {
      stopReason: "cancelled",
      error: null,
      summary: null,
      usage: null,
      nextSession: null,
    };
  };
  // 시험이 풀기 전에 실패해도 이 파일 소유자의 정리가 첫 동기 단계에서 gate를 연다.
  const gate = leftovers.gate();
  const execute: RuntimeAdapter["execute"] = (_request, { signal }) =>
    stuck
      ? gate.wait(neverAborted).then(end)
      : new Promise<RunResult>((resolve) => {
          signal.addEventListener("abort", () =>
            setTimeout(() => resolve(end()), 20)
          );
        });
  return {
    adapter: { ...fakeDeclarations(), execute } satisfies RuntimeAdapter,
    letGo: () => gate.open(),
  };
}

function leaveHeldRun(held: { run?: Promise<RunResult> }, root: string) {
  leftovers.own(async (deadline) => {
    if (held.run)
      await deadline.within(held.run, "the held provider run to end");
  }, "the held provider run");
  leftovers.adopt(root);
}

const runOptions = () => ({
  signal: new AbortController().signal,
  emit: async () => {},
});

it("stops a provider run a failed test left in progress and removes the folder only after the run ends", async () => {
  const test = folders();
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const order: string[] = [];
  const provider = test.ownProvider(heldProvider(order, root), fakeCallLimits);
  const run = awaitedLater(provider.adapter.execute(request(), runOptions()));
  await test.cleanup();
  expect(order).toEqual(["run ended with folder"]);
  expect(existsSync(root)).toBe(false);
  await expect(run).resolves.toMatchObject({ stopReason: "cancelled" });
});

it("keeps the folder and fails by name when a provider run does not end after the stop", async () => {
  const test = folders({ stopTimeoutMs: 50 });
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const held: { run?: Promise<RunResult> } = {};
  const order: string[] = [];
  const made = heldProvider(order, root, { stuck: true });
  leaveHeldRun(held, root);
  const provider = test.ownProvider(made, stuckCallLimits);
  const run = awaitedLater(
    (held.run = provider.adapter.execute(request(), runOptions()))
  );
  await expect(test.cleanup()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "TIMEOUT",
        stage: "acquisition",
        what: "provider run",
        ms: stuckEndMs,
      },
    })
  );
  expect(existsSync(root)).toBe(true);
  made.letGo();
  await expect(run).resolves.toMatchObject({ stopReason: "cancelled" });
  expect(order).toEqual(["run ended with folder"]);
});

// 정리가 돌아오기만 기다리며 거절을 버리면 그 실패가 어디에도 남지 않는다.
it("reports a provider call's rejection the test did not receive", async () => {
  const test = folders();
  const refused = new Error("the provider call failed");
  const call = awaitedLater(
    test.ownCall(
      new AbortController().signal,
      () => Promise.reject(refused),
      waitMs
    )
  );
  await expect(test.cleanup()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "provider run" },
      cause: refused,
    })
  ); // 정리가 알린 뒤에 기다린 거절은 받은 것으로 치지 않는다(이미 알렸다).
  await expect(call).rejects.toBe(refused);
});

it("does not report a provider call's rejection the test received", async () => {
  const test = folders();
  const refused = new Error("the provider call failed");
  const call = test.ownCall(
    new AbortController().signal,
    () => Promise.reject(refused),
    waitMs
  );
  expect(
    await test.rejection(call, waitMs, "the provider call was not refused")
  ).toBe(refused);
  await test.cleanup();
});

// 닫힌 소유자가 호출을 시작하면 그 호출이 추적 밖에 남는다.
it("does not start a provider call once its cleanup has begun", async () => {
  const test = folders();
  const execute = vi.fn<RuntimeAdapter["execute"]>();
  const provider = test.ownProvider(
    { adapter: { ...fakeDeclarations(), execute } satisfies RuntimeAdapter },
    fakeCallLimits
  );
  const cleaning = test.cleanup();
  expect(() => provider.adapter.execute(request(), runOptions())).toThrow(
    failureOf(TestResourceFailure, { code: "CLOSED" })
  );
  expect(execute).not.toHaveBeenCalled();
  await cleaning;
});

it("owns the runs of providers made by a factory passed around as a value", async () => {
  const test = folders();
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const order: string[] = [];
  const table = [
    { create: test.owning(() => heldProvider(order, root), fakeCallLimits) },
  ];
  const runs = table.map(({ create }) =>
    create().adapter.execute(request(), runOptions())
  );
  await test.cleanup();
  expect(order).toEqual(["run ended with folder"]);
  expect(existsSync(root)).toBe(false);
  for (const result of await Promise.all(runs))
    expect(result).toMatchObject({ stopReason: "cancelled" });
});

it("owns a provider once even when it is handed to cleanup twice", async () => {
  const test = folders({ stopTimeoutMs: 50 });
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const held: { run?: Promise<RunResult> } = {};
  const made = heldProvider([], root, { stuck: true });
  leaveHeldRun(held, root);
  const create = test.owning(() => made, stuckCallLimits);
  const provider = test.ownProvider(create(), stuckCallLimits);
  const run = awaitedLater(
    (held.run = provider.adapter.execute(request(), runOptions()))
  );
  const failure = await test.cleanup().catch((error: unknown) => error);
  expect(failure).not.toBeInstanceOf(AggregateError);
  expect(failure).toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "TIMEOUT",
        stage: "acquisition",
        what: "provider run",
        ms: stuckEndMs,
      },
    })
  );
  made.letGo();
  await expect(run).resolves.toMatchObject({ stopReason: "cancelled" });
});

// 상한이 없으면 정리가 소유자 기본값으로 조용히 줄어든 시한을 쓰게 되므로 맡기지 않고 던진다.
it("refuses to own a provider whose steer has no end limit", () => {
  const test = folders();
  const { adapter } = heldProvider([], "unused");
  const steering: RuntimeAdapter = {
    ...adapter,
    steer: async () => "accepted",
  };
  expect(() =>
    test.ownProvider(
      { adapter: steering },
      { execute: waitMs, checkReadiness: waitMs }
    )
  ).toThrow(
    failureOf(ProviderOwnershipFailure, {
      detail: { code: "NO_CALL_LIMIT", call: "steer" },
    })
  );
});

// 끼워 넣기는 멈춤 신호를 받지 않아 정리가 연결의 끼워 넣기 상한 안에서 그 끝을 확인한다.
it("keeps the folder and fails by name when a provider steer does not end", async () => {
  const test = folders({ stopTimeoutMs: 50 });
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const { adapter } = heldProvider([], root);
  // 붙잡은 끼워 넣기는 이 파일 소유자의 gate를 기다린다: 시험이 끝나면 그 정리가 열고 남긴 폴더를 지운다.
  const gate = leftovers.gate();
  const steering: RuntimeAdapter = {
    ...adapter,
    steer: () => gate.wait(neverAborted).then((): SteerOutcome => "accepted"),
  };
  leftovers.adopt(root);
  const { steer } = test.ownProvider(
    { adapter: steering },
    stuckCallLimits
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
  await expect(test.cleanup()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "TIMEOUT",
        stage: "acquisition",
        what: "a provider steer",
        ms: stuckEndMs,
      },
    })
  );
  expect(existsSync(root)).toBe(true);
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
    const test = folders();
    const root = await test.within(
      test.make("test-folders-"),
      folderMakeMs,
      "the test folder was not made"
    );
    leftovers.adopt(root);
    const ended: string[] = [];
    test.ownRun(
      () => ({
        end: () => ended.push("end"),
        done: Promise.resolve({ broken }),
      }),
      waitMs
    );
    const cleaned = test.cleanup();
    if (broken)
      await expect(cleaned).rejects.toEqual(
        failureOf(ProviderOwnershipFailure, {
          detail: { code: "RUN_BROKEN" },
        })
      );
    else await cleaned;
    expect(ended).toEqual(["end"]);
    expect(existsSync(root)).toBe(left);
  }
);

const treeStopLimitMs = reportAfter(treeStopMs);
const treeStop = { stopMs: treeStopLimitMs, TreeStopFailure };

it("does not launch a tree once its cleanup has begun", async () => {
  const test = folders();
  const launch = vi.fn(() => ({ stop: async () => {} }));
  const cleaning = test.cleanup();
  expect(() => test.ownLaunchedTree(launch, treeStop, {})).toThrow(
    failureOf(TestResourceFailure, { code: "CLOSED" })
  );
  expect(launch).not.toHaveBeenCalled();
  await cleaning;
});

it("does not start a run attempt once its cleanup has begun", async () => {
  const test = folders();
  const start = vi.fn(() => ({
    end: () => {},
    done: Promise.resolve({ broken: false }),
  }));
  const cleaning = test.cleanup();
  expect(() => test.ownRun(start, waitMs)).toThrow(
    failureOf(TestResourceFailure, { code: "CLOSED" })
  );
  expect(start).not.toHaveBeenCalled();
  await cleaning;
});

// 정리는 끄기의 실패를 오류 `code`로만 판정한다: 장면이 선언한 코드 하나는 받고, 그 밖의 코드는 정리 실패로 폴더를 남긴다.
// 코드 없이 이름만 같은 오류는 그 장면의 답이 아니다(`failureCode`는 코드가 없으면 이름을 돌려준다).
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
    const test = folders();
    const root = await test.within(
      test.make("test-folders-"),
      folderMakeMs,
      "the test folder was not made"
    );
    leftovers.adopt(root);
    const stops: string[] = [];
    const stopFailure = Object.assign(
      new Error(`stop failed (${failure})`),
      by === "code" ? { code: failure } : { name: failure }
    );
    const tree = {
      stop: async () => {
        stops.push("real stop");
        if (failure) throw stopFailure;
      },
    };
    // 이 파일에는 경계 대역이 없어 전역 소유자를 두지 않는다. 대역이 부르는 정리를 직접 부른다.
    const launched = test.ownLaunchedTree(() => tree, treeStop, {
      expectStop,
    });
    expect(launched).toBe(tree);
    const cleaned = test.cleanup();
    if (kept) await expect(cleaned).rejects.toBe(stopFailure);
    else await cleaned;
    expect(stops).toEqual(["real stop"]);
    expect(existsSync(root)).toBe(kept);
  }
);

const boundaryReal = {
  launchTree: () => ({ stop: async (..._received: unknown[]) => {} }),
  treeStopMs,
  reportAfter,
  TreeStopFailure,
};
let boundaryModule: typeof boundaryReal | undefined;
let boundaryProvider: ReturnType<typeof providerOwnership> | undefined;
let boundaryCleanup: (() => Promise<void>) | undefined;
let boundaryReopen: (() => void) | undefined;
const boundaryOwner = testFolders(
  (cleanup: () => Promise<void>) => {
    boundaryCleanup = cleanup;
  },
  {
    reopen: (open) => {
      boundaryReopen = open;
    },
  }
);

function boundaryDouble() {
  if (boundaryModule === undefined)
    throw new Error("the launchTree boundary double was not installed");
  return boundaryModule;
}

function boundaryOwnership() {
  if (boundaryProvider === undefined)
    throw new Error("the boundary owner did not get its provider ownership");
  return boundaryProvider;
}

function cleanupBoundaryOwner() {
  if (boundaryCleanup === undefined)
    throw new Error("the boundary owner did not provide its cleanup");
  return boundaryCleanup();
}

function reopenBoundaryOwner() {
  if (boundaryReopen === undefined)
    throw new Error("the boundary owner did not provide its reopen");
  boundaryReopen();
}

it("refuses to own launched trees when the file has no launchTree boundary double", () => {
  const test = folders();
  expect(() => test.treeScene({}, () => {})).toThrow(
    failureOf(ProviderOwnershipFailure, {
      detail: { code: "TREE_BOUNDARY_MISSING" },
    })
  );
});

it("refuses to launch a tree when no owner is attached to the boundary double", () => {
  boundaryModule = owningLaunchTree(boundaryReal);
  expect(() => boundaryDouble().launchTree()).toThrow(
    failureOf(ProviderOwnershipFailure, { detail: { code: "NO_TREE_OWNER" } })
  );
});

it("refuses to attach a second provider ownership to the boundary double's tree owner", () => {
  boundaryProvider = providerOwnership(boundaryOwner);
  expect(() => providerOwnership(boundaryOwner)).toThrow(
    failureOf(ProviderOwnershipFailure, {
      detail: { code: "TREE_OWNER_ALREADY_ATTACHED" },
    })
  );
});

it("fails the tree scene cleanup when the product never calls the failing tree stop", async () => {
  boundaryOwnership().treeScene(
    { failProductStop: "without-stopping" },
    () => {}
  );
  await expect(cleanupBoundaryOwner()).rejects.toEqual(
    failureOf(ProviderOwnershipFailure, {
      detail: { code: "STOP_NOT_CALLED" },
    })
  );
});

it("fails the tree scene cleanup with the argument counts when the product passes arguments to the failing tree stop", async () => {
  reopenBoundaryOwner();
  const launched = boundaryOwnership().treeScene(
    { failProductStop: "without-stopping" },
    () => boundaryDouble().launchTree()
  );
  await expect(launched.stop("first", "second")).rejects.toEqual(
    failureOf(TreeStopFailure, {
      code: "TREE_LEFT",
      left: "1 (the tree did not end)",
      leftReason: "TREE_NOT_ENDED",
    })
  );
  await expect(cleanupBoundaryOwner()).rejects.toEqual(
    failureOf(ProviderOwnershipFailure, {
      detail: { code: "STOP_ARGUMENTS", argumentCounts: [2] },
    })
  );
});
