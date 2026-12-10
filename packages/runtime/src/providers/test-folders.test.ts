import { existsSync } from "node:fs";
import { expect, it, vi } from "vitest";
import {
  TestResourceFailure,
  failureOf,
  drivenTestFolders,
  testFolders,
} from "@babojubot/process/testing";
import { providerOwnership, type CallLimits } from "./test-folders.ts";
import type {
  RunResult,
  RuntimeAdapter,
  SteerOutcome,
} from "@babojubot/contracts";
import { fakeDeclarations } from "../testing.ts";
import { request, waitMs } from "./test-support.ts";
import {
  awaitedLater,
  folderMakeMs,
  neverAborted,
} from "@babojubot/process/test-cleanup";

// 정리는 폴더를 쓰던 것이 모두 끝난 뒤에 폴더를 지운다. 정리를 시험이 직접 부르는 소유자(`drivenTestFolders`)에 프로바이더 입구를 붙인다.
// 폴더·프로그램 정리 자체의 시험은 @babojubot/process의 test-folders.test.ts에 있고, 여기는 프로바이더 연결 맡기기만 본다.
function folders(options?: { stopTimeoutMs?: number }) {
  const owner = drivenTestFolders(options);
  return { ...owner, ...providerOwnership(owner) };
}
/**
 * 시험이 만든 가짜 일의 끝 상한. 가짜 실행은 멈춤 신호를 받고 곧(20 ms 뒤) 끝나고, 가짜 호출·실행 시도·끼워 넣기는 바로 끝난다. 제품 상한이 없는
 * 일이라 시험의 보고하는 기다림 하나(`waitMs`)를 준다.
 */
const fakeCallLimits = {
  execute: waitMs,
  checkReadiness: waitMs,
  steer: waitMs,
} satisfies CallLimits;
/** 멈춤 신호를 받아도 끝나지 않는 가짜 실행(`stuck`)의 끝 상한. 정리가 그 시한에 걸려 실패하는 것을 짧게 본다(결과는 길이와 무관하다). */
const stuckEndMs = 50;
const stuckCallLimits = {
  execute: stuckEndMs,
  checkReadiness: stuckEndMs,
  steer: stuckEndMs,
} satisfies CallLimits;
/** 시험하는 소유자가 일부러 남긴 폴더와 붙잡은 실행을 맡는 이 파일의 소유자. 시험마다 그 끝에 정리한다. */
const leftovers = testFolders();

/**
 * 멈춤 신호를 받아야 끝나는 실행 시도. `stuck`이면 신호를 받아도 끝나지 않고, 시험이 `letGo`로 풀어야 끝난다.
 * 끝날 때 그 폴더가 아직 있었는지 `order`에 남긴다.
 */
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
  // 붙잡은 실행은 이 파일 소유자의 gate를 기다린다: 시험이 풀기 전에 실패해도 그 정리의 첫 동기 단계가 연다. 멈춤 신호는 받지 않는다.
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

/**
 * 시험이 붙잡은 실행과 그 실행이 남긴 폴더를 이 파일의 소유자에 맡긴다. 시험이 풀기 전에 실패해도 정리의 첫 단계가 실행의 gate를 열고
 * (`heldProvider`), 그 실행이 돌아온 것을 소유자가 준 기한 안에서 확인한 뒤에만 폴더를 지운다. 돌아오지 않으면 폴더를 남기고 실패한다.
 */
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
  // 시험이 실행을 시작한 뒤 결과를 기다리기 전에 단언·시한으로 실패했다.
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
  // 남긴 폴더 안에서 실행이 늦게 끝난다.
  made.letGo();
  await expect(run).resolves.toMatchObject({ stopReason: "cancelled" });
  expect(order).toEqual(["run ended with folder"]);
});

// 제품 호출은 그 일 자체를 소유자가 얻는다: 시험이 받지 않은 거절(결과를 기다리기 전에 시험이 실패한 길 등)은 정리가 원인과 함께
// 알린다. 정리가 돌아오기만 기다리며 거절을 버리면 그 실패가 어디에도 남지 않았다.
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
  // 정리는 그 호출의 실패를 원인으로 품은 획득 실패로 알린다.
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

// 소유자는 제품 호출을 등록한 뒤에 시작한다. 정리가 시작돼 닫힌 소유자는 호출을 시작하지 않고 던진다(시작된 호출이 추적 밖에 남지 않는다).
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
  // 시험 표(describe.each·it.each)나 연결 설정에 담아 넘긴 factory도 만든 연결의 실행을 정리에 맡긴다.
  const table = [
    { create: test.owning(() => heldProvider(order, root), fakeCallLimits) },
  ];
  const runs = table.map(({ create }) =>
    create().adapter.execute(request(), runOptions())
  );
  // 실행이 끝나기 전에 시험이 다른 단언(poll)에서 실패했다.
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
  // owning으로 묶은 factory가 만든 연결을 다시 ownProvider로 감싸도 실행은 정리에 한 번만 맡겨진다.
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

// 연결에 있는 호출은 맡길 때 끝 상한이 있어야 한다. 없으면 정리가 소유자 기본값으로 조용히 줄어든 시한을 쓰게 되므로 맡기지 않고 던진다.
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
    "the provider has steer but no end limit was given for it (CallLimits.steer)"
  );
});

// 끼워 넣기는 멈춤 신호를 받지 않는다. 정리는 그 끝을 연결의 끼워 넣기 상한 안에서 확인하고, 끝나지 않으면 폴더를 남기고 그 이름으로 실패한다.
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

// 실행 시도의 끝(`done`)은 그 프로그램이 끝났다는 증거가 아니다. 제품은 트리의 끝을 확인하지 못해도 `broken: true`로 끝낸다.
// 그런 실행 시도를 맡은 정리는 실패를 드러내고 폴더를 남긴다. 끝난 실행 시도(`broken: false`)를 맡은 정리는 폴더를 지운다.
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
      await expect(cleaned).rejects.toThrow(
        "run attempt ended without confirming that its programs and their cleanup ended (broken)"
      );
    else await cleaned;
    expect(ended).toEqual(["end"]);
    expect(existsSync(root)).toBe(left);
  }
);

// 실행 시도와 트리도 등록한 뒤에 띄운다. 닫힌 소유자는 띄우지 않고 던진다.
it("does not launch a tree once its cleanup has begun", async () => {
  const test = folders();
  const launch = vi.fn(() => ({ stop: async () => {} }));
  const cleaning = test.cleanup();
  expect(() => test.ownLaunchedTree(launch, {})).toThrow(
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

// 공용 실행 경계 대역이 띄운 트리는 띄운 직후 그 실제 끄기가 폴더 정리에 맡겨진다. 정리는 끄기의 결과를 오류 코드로 판정한다:
// 성공은 통과, 장면이 선언한 코드 하나는 받고, 그 밖의 코드(실행기의 끝을 확인하지 못함 등)는 정리 실패로 폴더를 남긴다. 판정은
// 오류의 `code`만 본다: 코드 없이 이름만 같은 오류(`failureCode`는 코드가 없으면 이름을 돌려준다)는 그 장면의 답이 아니다(#297 리뷰 권고).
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
    const tree = {
      stop: async () => {
        stops.push("real stop");
        if (failure)
          throw Object.assign(
            new Error(`stop failed (${failure})`),
            by === "code" ? { code: failure } : { name: failure }
          );
      },
    };
    // 이 파일에는 경계 대역이 없어 전역 소유자를 두지 않는다. 대역이 부르는 정리를 직접 부른다.
    const launched = test.ownLaunchedTree(() => tree, { expectStop });
    expect(launched).toBe(tree);
    const cleaned = test.cleanup();
    if (kept) await expect(cleaned).rejects.toThrow(`stop failed (${failure})`);
    else await cleaned;
    expect(stops).toEqual(["real stop"]);
    expect(existsSync(root)).toBe(kept);
  }
);
