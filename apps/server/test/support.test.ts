import http from "node:http";
import type net from "node:net";
import path from "node:path";
import type { Event } from "@babojubot/contracts";
import { combinedFailure } from "@babojubot/contracts";
import { acquireTestDatabase } from "@babojubot/db/testing";
import { realClock, TreeStopFailure } from "@babojubot/process";
import { testRunFolder } from "@babojubot/process/run-folder";
import { acquireListener, awaitedLater } from "@babojubot/process/test-cleanup";
import {
  entryState,
  manualClock,
  stageTierMs,
  StageTimeout,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import {
  TestAcquireFailure,
  TestResourceFailure,
  TestResourceMisuse,
  failureOf,
  sameAs,
  testFolders,
} from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import {
  acquireServer,
  acquireTreeCall,
  allOwned,
  cleanupOn,
  confirmPortRefuses,
  drivenWorkspace,
  EventStreamFailure,
  FailedStartEndFailure,
  fakeClock,
  openEventStream,
  outcomeAfterDrain,
  readinessSettled,
  readUntil,
  serveTest,
  serverCalls,
  TreeCallFailure,
  UnreadAnswer,
} from "./support.ts";
import { ServerStartRefused } from "../src/index.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 이 파일의 로컬 Event stream 서버가 구독의 연결을 받기까지. */
    SUPPORT_PEER_CONNECTED: Record<string, never>;
    /** 로컬 Event stream 서버가 구독의 ping 둘을 받기까지. */
    SUPPORT_PEER_PINGED: Record<string, never>;
    /** 구독 위의 기다림이 끝나기까지. */
    SUPPORT_WAIT_ENDED: Record<string, never>;
    /** 로컬 Event stream 서버가 구독의 닫힘을 보기까지. */
    SUPPORT_PEER_CLOSED: Record<string, never>;
    /** 시험 대상 회차의 기다림이 수동 시계에 타이머를 걸기까지. */
    SUPPORT_TIMER_SCHEDULED: Record<string, never>;
    /** 되풀이해 읽은 값이 기다린 상태가 되기까지. */
    SUPPORT_READ_SETTLED: Record<string, never>;
  }
}

// 정리 순서를 보는 시험은 시험 대상 회차(`testedRoundsOn`, `drivenWorkspace`) 하나에 모든 자원을 맡기고 그 끝(`finish`)을 기다린다.
// 파일 소유자(`owner`)는 이 시험의 로컬 서버와, 다른 소유자의 결과를 받은 뒤 넘겨받는 폴더만 맡는다.

const owner = testFolders({ tier: "process" });

function closingChannel(close: () => Promise<void>) {
  const channel = {
    closes: 0,
    name: "closing",
    deliver: () => Promise.resolve(),
    listen: () => {},
    close: () => {
      channel.closes++;
      return close();
    },
  };
  return channel;
}

/** 실패를 값으로 받는다: 끝(`finish`)이 거절한 실패를 본문이 그대로 견준다. */
const settledFailure = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (failure: unknown) => failure
  );

describe("waiting for owned waits together", () => {
  it("answers with every value in the order it was given, whatever order they ended in", async () => {
    const later = Promise.withResolvers<string>();
    const values = allOwned([later.promise, Promise.resolve("first ended")]);
    later.resolve("second ended");
    expect(await values).toEqual(["second ended", "first ended"]);
  });

  it("rejects with a single failure as it is", async () => {
    const only = new Error("the only refusal");
    await expect(
      allOwned([Promise.resolve("ended"), Promise.reject(only)])
    ).rejects.toBe(only);
  });

  it("reports every failure, and only after the waits that still run have ended", async () => {
    const first = new Error("the first refusal");
    const second = new Error("the second refusal");
    const running = Promise.withResolvers<string>();
    fakeClock(owner);
    const together = awaitedLater(
      allOwned([Promise.reject(first), running.promise, Promise.reject(second)])
    );
    // 거절 둘이 다 난 뒤에도(쌓인 일을 모두 돌린 뒤) 아직 도는 기다림이 있으면 답하지 않는다.
    expect(await outcomeAfterDrain(together)).toBe("pending");
    running.resolve("ended");
    const failure = await together.then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toEqual(
      failureOf(AggregateError, { errors: [first, second] })
    );
  });
});

describe("requests to the test server", () => {
  it("fails an answer whose body is not JSON with its status, its text and the reading failure", async () => {
    const server = await acquireListener(
      owner,
      () =>
        http.createServer((_request, response) => {
          response.writeHead(502, { "content-type": "text/plain" });
          response.end("bad gateway");
        }),
      { port: 0, host: "127.0.0.1" },
      "the local server answering text"
    );
    const { port } = server.address() as net.AddressInfo;
    const calls = serverCalls(owner, () => `http://127.0.0.1:${port}`);
    expect(
      await owner.rejection(calls.send("GET", "/"), "SERVER_REQUEST")
    ).toEqual(
      failureOf(UnreadAnswer, {
        detail: { code: "NOT_JSON", status: 502, text: "bad gateway" },
        cause: expect.any(SyntaxError),
      })
    );
  });
});

describe("reading again until a value settles", () => {
  it("answers with the first settled value after reads that were not yet settled", async () => {
    const reads = ["checking", "checking", "blocked"];
    await expect(
      readUntil(
        owner,
        "SUPPORT_READ_SETTLED",
        async () => reads.shift()!,
        (state) => state === "blocked"
      )
    ).resolves.toBe("blocked");
    expect(reads).toEqual([]);
  });

  // 읽기의 실패는 본문이 받을 수 없는 단계의 실패라, 회차의 정리가 그 원인을 받지 않은 실패로 다시 알린다.
  it("ends with the first failed read as its cause, without reading again", async () => {
    const rounds = testedRoundsOn(owner, realClock, "quick");
    const unreadable = new SyntaxError("the first answer was not JSON");
    let reads = 0;
    await expect(
      readUntil(
        rounds.owner,
        "SUPPORT_READ_SETTLED",
        async () => {
          reads++;
          if (reads === 1) throw unreadable;
          return "blocked";
        },
        (state) => state === "blocked"
      )
    ).rejects.toBe(unreadable);
    expect(reads).toBe(1);
    await expect(rounds.finish("failed")).rejects.toEqual(
      failureOf(TestResourceFailure, {
        detail: { code: "UNRECEIVED_FAILURE", what: "SUPPORT_READ_SETTLED" },
        cause: sameAs(unreadable),
      })
    );
  });
});

// 기대한 거절이어도 받은 거절로만 치면 아직 돌 수 있는 트리 밑에서 폴더를 지운다. 트리가 끝난 뒤의 거절(제품의 거부)은 받으면 그대로 끝난 것이다.
describe("a product call that runs a tree", () => {
  const treeWorkspace = (kept = false) =>
    drivenWorkspace(owner, realClock, "quick", "babojubot-tree-call-", {
      kept,
    });

  it("hands the call's value to the test and removes the folder", async () => {
    const { rounds, driven, dataDir } = await treeWorkspace();
    const call = acquireTreeCall(driven, async () => "read", "the read");
    expect(await driven.within(call, "SERVER_TREE_CALL")).toBe("read");
    await rounds.finish("passed");
    expect(entryState(dataDir)).toBe("absent");
  });

  const stopFailure = () =>
    new TreeStopFailure(
      "TREE_END_UNCONFIRMED",
      "the supervisor ended without confirming the tree's end"
    );

  it.each([
    [
      "its cause",
      new Error("the file reader could not be read", { cause: stopFailure() }),
    ],
    [
      "one of the failures it joins",
      combinedFailure(
        [new Error("the read failed"), stopFailure()],
        "the read and its stop failed"
      ),
    ],
  ])(
    "keeps the folder when %s says the tree's end was not confirmed",
    async (_where, unconfirmed) => {
      const { rounds, driven, dataDir } = await treeWorkspace(true);
      const call = acquireTreeCall(
        driven,
        () => Promise.reject(unconfirmed),
        "the read"
      );
      expect(await driven.rejection(call, "SERVER_TREE_CALL")).toBe(
        unconfirmed
      );
      await expect(rounds.finish("passed")).rejects.toEqual(
        failureOf(TreeCallFailure, {
          detail: { code: "TREE_UNCONFIRMED", what: "the read" },
          cause: sameAs(unconfirmed),
        })
      );
      expect(entryState(dataDir)).toBe("present");
    }
  );

  // 동기로 던진 호출도 거절로 받는다: 같은 판정이 원인 사슬을 보고 끝을 확인하지 못한 것을 알린다.
  it("keeps the folder when a call that throws at once says the tree's end was not confirmed", async () => {
    const { rounds, driven, dataDir } = await treeWorkspace(true);
    const unconfirmed = new Error("the file reader could not be read", {
      cause: stopFailure(),
    });
    const call = acquireTreeCall(
      driven,
      () => {
        throw unconfirmed;
      },
      "the read"
    );
    expect(await driven.rejection(call, "SERVER_TREE_CALL")).toBe(unconfirmed);
    await expect(rounds.finish("passed")).rejects.toEqual(
      failureOf(TreeCallFailure, {
        detail: { code: "TREE_UNCONFIRMED", what: "the read" },
        cause: sameAs(unconfirmed),
      })
    );
    expect(entryState(dataDir)).toBe("present");
  });

  it("removes the folder when the failure it took came after the tree ended", async () => {
    const { rounds, driven, dataDir } = await treeWorkspace();
    const refused = new Error("the organization folder is not this one");
    const call = acquireTreeCall(
      driven,
      () => Promise.reject(refused),
      "the read"
    );
    expect(await driven.rejection(call, "SERVER_TREE_CALL")).toBe(refused);
    await rounds.finish("passed");
    expect(entryState(dataDir)).toBe("absent");
  });

  it("reports a failure the test did not take, though the tree ended", async () => {
    const { rounds, driven, dataDir } = await treeWorkspace(true);
    const refused = new Error("the organization folder is not this one");
    const call = acquireTreeCall(
      driven,
      () => Promise.reject(refused),
      "the read"
    );
    await expect(driven.within(call, "SERVER_TREE_CALL")).rejects.toBe(refused);
    await expect(rounds.finish("failed")).rejects.toEqual(
      failureOf(TestResourceFailure, {
        detail: {
          code: "END_UNCONFIRMED",
          what: "the read",
          after: "start",
        },
        cause: failureOf(AggregateError, {
          errors: [
            sameAs(refused),
            failureOf(TestAcquireFailure, {
              detail: { code: "RUN_FAILURE_UNTAKEN", what: "the read" },
            }),
          ],
        }),
      })
    );
    expect(entryState(dataDir)).toBe("present");
  });

  // 상한 안에 끝나지 않는 호출은 정리가 그 상한으로 한 번 기다려 알린다. 끝 확인 단계는 그 결과를 이어받고 다시 기다리지 않는다.
  it("waits once for a call that does not end within its limit, and keeps the folder", async () => {
    const clock = manualClock();
    const { rounds, driven, dataDir } = await drivenWorkspace(
      owner,
      clock,
      "quick",
      "babojubot-tree-call-",
      { kept: true }
    );
    const late = Promise.withResolvers<string>();
    const call = awaitedLater(
      acquireTreeCall(driven, () => late.promise, "the read")
    );
    const cleaned = cleanupOn(owner, rounds, "passed");
    await owner.step("SUPPORT_TIMER_SCHEDULED", () =>
      clock.whenScheduled(stageTierMs.step)
    );
    clock.advance(stageTierMs.step);
    expect(await settledFailure(cleaned())).toEqual(
      failureOf(StageTimeout, {
        budget: "stage",
        stage: "ACQUISITION_END",
        subject: {},
        ms: stageTierMs.step,
        waiting: [],
        inProgress: [
          {
            kind: "acquisition",
            what: "the read",
            stage: undefined,
            capMs: stageTierMs.step,
            elapsedMs: stageTierMs.step,
            cancelled: false,
          },
        ],
      })
    );
    expect(entryState(dataDir)).toBe("present");
    late.resolve("ended after the cleanup");
    expect(await call).toBe("ended after the cleanup");
  });

  it("reports both an untaken failure and the tree's end it did not confirm", async () => {
    const { rounds, driven, dataDir } = await treeWorkspace(true);
    const unconfirmed = new Error("the file reader could not be read", {
      cause: stopFailure(),
    });
    const call = acquireTreeCall(
      driven,
      () => Promise.reject(unconfirmed),
      "the read"
    );
    await expect(driven.within(call, "SERVER_TREE_CALL")).rejects.toBe(
      unconfirmed
    );
    await expect(rounds.finish("failed")).rejects.toEqual(
      failureOf(AggregateError, {
        errors: [
          failureOf(TreeCallFailure, {
            detail: { code: "TREE_UNCONFIRMED", what: "the read" },
            cause: sameAs(unconfirmed),
          }),
          failureOf(TestResourceFailure, {
            detail: {
              code: "END_UNCONFIRMED",
              what: "the read",
              after: "start",
            },
            cause: failureOf(AggregateError, {
              errors: [
                sameAs(unconfirmed),
                failureOf(TestAcquireFailure, {
                  detail: { code: "RUN_FAILURE_UNTAKEN", what: "the read" },
                }),
              ],
            }),
          }),
        ],
      })
    );
    expect(entryState(dataDir)).toBe("present");
  });
});

/** 시험 서버를 맡을 시험 대상 회차: 그 정리를 본문이 `finish`로 기다린다. */
const servedRounds = () => testedRoundsOn(owner, realClock, "process");

/** 시작이 거절될 서버의 DB와 작업 폴더를 얻는다(거절을 받으려면 `serveTest` 대신 서버를 직접 얻는다). */
async function failingStartResources(kept: boolean) {
  const { rounds, driven, dataDir } = await drivenWorkspace(
    owner,
    realClock,
    "process",
    "babojubot-support-",
    { kept }
  );
  const { db } = await acquireTestDatabase(driven);
  return { rounds, driven, dataDir, db };
}

it("serves a test server on a database and a workspace folder of its owner, whose cleanup stops it before removing them", async () => {
  const rounds = servedRounds();
  const served = await serveTest(rounds.owner);
  expect((await served.request("GET", "/api/providers")).status).toBe(200);
  // 시험 서버를 닫는 것은 소유자의 정리다(본문이 닫고 정리가 같은 풀을 다시 닫는 일이 없다).
  // @ts-expect-error the served test server has no close
  expect(served.close).toBeUndefined();
  await rounds.finish("passed");
  // 끝은 서버의 자기 보고가 아니라 들었던 주소의 연결 거부로 본다(정리가 끝난 회차 대신 파일 소유자가 확인 소켓을 맡는다).
  await confirmPortRefuses(owner, served.baseUrl, "the cleaned up server");
  expect(entryState(served.dataDir)).toBe("absent");
  expect(() =>
    acquireServer(rounds.owner, { db: served.db, dataDir: served.dataDir })
  ).toThrow(failureOf(TestResourceFailure, { code: "CLOSED" }));
});

it("stops the server when the test stops it midway, and the cleanup gets the same end", async () => {
  const rounds = servedRounds();
  const channel = closingChannel(() => Promise.resolve());
  const served = await serveTest(rounds.owner, {
    notificationChannels: [channel],
  });
  await served.stopServer();
  await confirmPortRefuses(rounds.owner, served.baseUrl, "the stopped server");
  await served.stopServer();
  await rounds.finish("passed");
  expect(channel.closes).toBe(1);
  expect(entryState(served.dataDir)).toBe("absent");
});

it("takes the start error and keeps the folder when a start that may fail fails before listening", async () => {
  const { rounds, driven, dataDir, db } = await failingStartResources(false);
  // 알림 채널이 하나가 아니면 서버는 아무것도 띄우기 전에 거절한다.
  const starting = acquireServer(
    driven,
    { db, dataDir, notificationChannels: [] },
    { startMayFail: true }
  );
  expect(await driven.rejection(starting, "SERVER_START")).toEqual(
    failureOf(ServerStartRefused, {
      detail: { code: "NOTIFICATION_CHANNEL_COUNT", count: 0 },
    })
  );
  expect(await settledFailure(rounds.finish("passed"))).toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "END_UNCONFIRMED",
        what: "the test server",
        after: "start",
      },
      cause: failureOf(AggregateError, {
        errors: [
          failureOf(ServerStartRefused, {
            detail: { code: "NOTIFICATION_CHANNEL_COUNT", count: 0 },
          }),
          failureOf(FailedStartEndFailure, {
            detail: { code: "NOT_LISTENED", what: "the test server" },
          }),
        ],
      }),
    })
  );
  // 정리의 실패가 일부러 낸 것뿐임을 확인했으니 남은 폴더를 이 파일의 소유자에 맡긴다.
  owner.adopt(dataDir);
  expect(entryState(dataDir)).toBe("present");
});

it("confirms a failed start after listening by its rejection and the refused connection to the address it heard", async () => {
  const { rounds, driven, dataDir, db } = await failingStartResources(false);
  const refusal = new Error("the channel refused to listen");
  const channel = {
    ...closingChannel(() => Promise.resolve()),
    listen: () => {
      throw refusal;
    },
  };
  const starting = acquireServer(
    driven,
    { db, dataDir, notificationChannels: [channel] },
    { startMayFail: true }
  );
  expect(await driven.rejection(starting, "SERVER_START")).toBe(refusal);
  await rounds.finish("passed");
  expect(entryState(dataDir)).toBe("absent");
});

it("keeps the folder and fails the cleanup when a start that was not expected to fail fails", async () => {
  const { rounds, driven, dataDir } = await drivenWorkspace(
    owner,
    realClock,
    "process",
    "babojubot-support-"
  );
  await expect(
    serveTest(driven, { dataDir, notificationChannels: [] })
  ).rejects.toEqual(
    failureOf(ServerStartRefused, {
      detail: { code: "NOTIFICATION_CHANNEL_COUNT", count: 0 },
    })
  );
  expect(await settledFailure(rounds.finish("failed"))).toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "END_UNCONFIRMED",
        what: "the test server",
        after: "start",
      },
      cause: failureOf(AggregateError, {
        errors: [
          failureOf(ServerStartRefused, {
            detail: { code: "NOTIFICATION_CHANNEL_COUNT", count: 0 },
          }),
          failureOf(FailedStartEndFailure, {
            detail: { code: "NOT_EXPECTED", what: "the test server" },
          }),
        ],
      }),
    })
  );
  // 정리의 실패가 일부러 낸 것뿐임을 확인했으니 남은 폴더를 이 파일의 소유자에 맡긴다.
  owner.adopt(dataDir);
  expect(entryState(dataDir)).toBe("present");
});

// 준비 확인은 실제 서버로는 어느 단계에 머무는지 가를 수 없어(요청 단계와 설정 신호 기다림의 상한이 같다) 도움 자체를 시험한다.
// 실제 서버의 준비 확인이 끝나는 길은 `serveTest`를 쓰는 시험마다 지나가고, 정리 뒤 폴더가 지워지는 것은 첫 서버 시험이 본다.
it("fails at the settings signal it waited for when the providers keep checking past its limit", async () => {
  const clock = manualClock();
  const rounds = testedRoundsOn(owner, clock, "process");
  const stopped = Promise.withResolvers<void>();
  const checking = awaitedLater(
    readinessSettled(
      rounds.owner,
      {
        received: async () => ({ events: [], settingsSignals: 0 }),
        settingsChanged: (_seen, signal) =>
          new Promise<void>((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => {
                stopped.resolve();
                reject(signal.reason);
              },
              { once: true }
            );
          }),
      },
      async () => ({
        body: {
          providers: [
            { id: "held", readiness: { checking: true, reason: null } },
            { id: "ready", readiness: { checking: false, reason: null } },
            {
              id: "unchecked",
              readiness: { checking: false, reason: "not_checked" },
            },
            {
              id: "refused",
              readiness: { checking: false, reason: "program_missing" },
            },
          ],
        },
      })
    )
  );
  await owner.step("SUPPORT_TIMER_SCHEDULED", () =>
    clock.whenScheduled(stageTierMs.step)
  );
  clock.advance(stageTierMs.step);
  const timedOut = failureOf(StageTimeout, {
    budget: "stage",
    stage: "SETTINGS_CHANGE",
    subject: {},
    ms: stageTierMs.step,
    // 확인을 마친 연결은 빠지고, 아직 확인 중이거나 확인하지 않은 연결만 그 상태와 함께 남는다.
    waiting: [
      {
        code: "SETTINGS_CHANGE",
        what: "a settings signal while held (checking), unchecked (not_checked) settle",
      },
    ],
    inProgress: [
      {
        kind: "step",
        what: "SERVER_READINESS",
        stage: "SERVER_READINESS",
        capMs: stageTierMs.boot,
        elapsedMs: stageTierMs.step,
        cancelled: false,
      },
    ],
  });
  const caught = await settledFailure(checking);
  expect(caught).toEqual(timedOut);
  // 기다림이 끝나며 설정 신호의 듣기를 뗐다.
  await owner.step("SUPPORT_WAIT_ENDED", () => stopped.promise);
  // 단계의 실패는 본문에 닿아도 정리가 다시 알린다(시험 서버에서는 준비 실패가 곧 시험의 실패다).
  await expect(cleanupOn(owner, rounds, "failed")()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "SERVER_READINESS" },
      cause: sameAs(caught),
    })
  );
});

// 실행 단위 폴더는 끝을 확인하지 않고 통째로 지우므로 실제 서버가 쓸 폴더는 그 아래에 두지 않는다. 거절은 서버를 띄우기 전에 온다.
it("refuses to start a real server on a folder under the test run folder", async () => {
  const dataDir = path.join(testRunFolder(), "babojubot-real-server");
  const rounds = servedRounds();
  await expect(serveTest(rounds.owner, { dataDir })).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "RUN_FOLDER_REAL_USER",
        what: "the test server",
        folder: dataDir,
      },
    })
  );
  await rounds.finish("passed");
  expect(entryState(dataDir)).toBe("absent");
});

// 다른 소유자가 만든 폴더를 여러 서버가 차례로 쓰므로 시험 서버의 소유자는 그 폴더를 지우지 않는다.
it("leaves a data folder it was given to the owner that made it", async () => {
  const dataDir = await owner.within(
    owner.make("babojubot-given-"),
    "SERVER_WORKSPACE"
  );
  const rounds = servedRounds();
  await serveTest(rounds.owner, { dataDir });
  await rounds.finish("passed");
  expect(entryState(dataDir)).toBe("present");
});

// 끄기는 모든 단계를 시도하고 실패를 모아 던지므로 어느 단계가 남았는지는 오류 정체로만 가를 수 있고, 프로세스 안 단계는 바깥에서 볼 길이 없다.
it("keeps the folder and fails the cleanup when the server's stop fails", async () => {
  const refused = new Error("the notification channel did not close");
  const { rounds, driven, dataDir } = await drivenWorkspace(
    owner,
    realClock,
    "process",
    "babojubot-support-"
  );
  const served = await serveTest(driven, {
    dataDir,
    notificationChannels: [closingChannel(() => Promise.reject(refused))],
  });
  await expect(served.stopServer()).rejects.toBe(refused);
  await expect(rounds.finish("passed")).rejects.toBe(refused);
  // 정리의 실패가 일부러 낸 것뿐임을 확인했으니 남은 폴더를 이 파일의 소유자에 맡긴다.
  owner.adopt(dataDir);
  expect(entryState(dataDir)).toBe("present");
});

// 수동 시계 회차의 정리는 그 시계를 돌리지 않으면 스스로 끝나지 않는다. 기다리는 쪽도 수동 시계의 다른 회차로 두어 실제로 그 상한을
// 기다리지 않는다(시험 대상 회차는 다른 시험 대상 회차를 품지 못한다).
it("ends the wait for a manual-clock round's cleanup at its own stage when the cleanup does not end", async () => {
  const outerClock = manualClock();
  const outer = testedRoundsOn(owner, outerClock, "quick");
  const rounds = testedRoundsOn(owner, manualClock(), "quick");
  const held = Promise.withResolvers<void>();
  owner.atClose(() => held.resolve());
  rounds.owner.own(() => held.promise, "a cleanup held by the test");
  const waiting = awaitedLater(cleanupOn(outer.owner, rounds, "passed")());
  await owner.step("SUPPORT_TIMER_SCHEDULED", () =>
    outerClock.whenScheduled(stageTierMs.step)
  );
  outerClock.advance(stageTierMs.step);
  expect(await settledFailure(waiting)).toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "TESTED_ROUND_CLEANUP",
      ms: stageTierMs.step,
      waiting: [
        { code: "TESTED_ROUND_CLEANUP", what: "the tested round's cleanup" },
      ],
    })
  );
  held.resolve();
  await cleanupOn(owner, outer, "passed")();
});

it("hands back a manual-clock round's cleanup failure as it was thrown", async () => {
  const rounds = testedRoundsOn(owner, manualClock(), "quick");
  const refused = new Error("the cleanup failed");
  rounds.owner.own(() => Promise.reject(refused), "a failing cleanup");
  await expect(cleanupOn(owner, rounds, "passed")()).rejects.toBe(refused);
});

describe("an Event stream subscription", () => {
  const event: Event = {
    id: 1,
    organizationId: "00000000-0000-4000-8000-000000000001",
    createdAt: "2026-11-25T00:00:00.000Z",
    type: "organization.paused",
    payload: { by: "owner", from: "researching", cancelledRunIds: [] },
  };

  /**
   * 연결하면 준비·Event·설정 신호를 보내는 로컬 서버(이 파일의 소유자가 얻음)에 `subscriber`가 구독한다. 구독이 준비된 뒤 그 연결의 서버
   * 쪽(`peer`)을 돌려주어 시험이 연결을 깨뜨리게 한다. `autoPong`을 끄면 pong은 시험이 보낸다.
   */
  async function subscribed(
    subscriber: Parameters<typeof readinessSettled>[0] &
      Parameters<typeof acquireListener>[0],
    { autoPong = true }: { autoPong?: boolean } = {}
  ) {
    // 로컬 HTTP 서버 위의 WebSocket 서버. 닫을 때 받은 연결을 끊으므로 WebSocket 연결도 함께 끝난다.
    const server = await acquireListener(
      owner,
      () => http.createServer(),
      { port: 0, host: "127.0.0.1" },
      "the local Event stream server"
    );
    const sockets = new WebSocketServer({ server, autoPong });
    sockets.once("connection", (socket) => {
      socket.send(JSON.stringify({ type: "ready" }));
      socket.send(JSON.stringify({ type: "event", event }));
      socket.send(JSON.stringify({ type: "settings_changed" }));
    });
    const connected = owner.observe(sockets, "connection");
    const { port } = server.address() as net.AddressInfo;
    // 구독자가 수동 시계의 회차여도 실제 연결의 준비는 실제 시계의 이 파일 소유자가 기다린다.
    const subscription = await owner.wait(
      owner.observe(
        openEventStream(subscriber, `ws://127.0.0.1:${port}`),
        "the subscription's ready frame"
      ),
      "SUPPORT_WAIT_ENDED"
    );
    const [peer] = (await owner.wait(connected, "SUPPORT_PEER_CONNECTED")) as [
      WebSocket,
    ];
    return { subscription, peer };
  }

  /** 기다림의 끝(실패는 그 값)을 소유자가 관찰한다. 만든 자리에서 바로 관찰해 그 사이의 거절을 놓치지 않는다. */
  const endOf = (waiting: Promise<unknown>) =>
    owner.observe(
      settledFailure(waiting).then(
        (failure) => failure ?? "ended without a failure"
      ),
      "the wait's end"
    );
  /** 기다림의 값을 이 파일 소유자의 관찰로 받는다. */
  const valueOf = <T>(waiting: Promise<T>) =>
    owner.wait(
      owner.observe(waiting, "the wait's value"),
      "SUPPORT_WAIT_ENDED"
    );
  /** 기다림이 끝난 값(실패는 그 값)을 소유자의 관찰로 받는다. */
  const ended = (waiting: Promise<unknown>) =>
    owner.wait(endOf(waiting), "SUPPORT_WAIT_ENDED");

  it("hands out every frame the server sent before it was asked", async () => {
    const { subscription } = await subscribed(owner);
    expect(await subscription.received()).toEqual({
      events: [event],
      settingsSignals: 1,
    });
  });

  // 겹친 확인이 앞 확인의 pong에 끝나면, 그 pong과 제 pong 사이에 온 Event를 보지 못한 채 없는 것으로 넘어간다.
  it("ends each check only on the pong of its own ping", async () => {
    const { subscription, peer } = await subscribed(owner, {
      autoPong: false,
    });
    const pings: Buffer[] = [];
    const pinged = owner.signal();
    peer.on("ping", (data: Buffer) => {
      if (pings.push(data) === 2) pinged.fire();
    });
    const first = owner.observe(subscription.received(), "the first check");
    const second = owner.observe(subscription.received(), "the second check");
    await owner.wait(pinged.arrived, "SUPPORT_PEER_PINGED");
    peer.pong(pings[0]);
    expect(await owner.wait(first, "SUPPORT_WAIT_ENDED")).toEqual({
      events: [event],
      settingsSignals: 1,
    });
    const later: Event = { ...event, id: 2 };
    peer.send(JSON.stringify({ type: "event", event: later }));
    peer.pong(pings[1]);
    expect(await owner.wait(second, "SUPPORT_WAIT_ENDED")).toEqual({
      events: [event, later],
      settingsSignals: 1,
    });
  });

  // 읽지 못한 frame은 순서 표시(pong)보다 먼저 오고, 끊긴 연결에는 pong이 오지 않는다.
  it.each([
    {
      breaking: "an unreadable frame",
      breakOn: (peer: WebSocket) => peer.send("not json"),
      failure: failureOf(SyntaxError),
    },
    {
      breaking: "the server cutting the connection",
      breakOn: (peer: WebSocket) => peer.terminate(),
      failure: failureOf(EventStreamFailure, {
        detail: { code: "CLOSED_BY_PEER", closeCode: 1006, reason: "" },
      }),
    },
  ])(
    "fails with $breaking after the first frames instead of handing them out",
    async ({ breakOn, failure }) => {
      const { subscription, peer } = await subscribed(owner);
      breakOn(peer);
      expect(await ended(subscription.received())).toEqual(failure);
    }
  );

  // 시험이 닫은 연결 위의 기다림이 제 상한까지 남았다가 늦게 거절하면 그 기다림을 감싼 쪽에서 늦은 실패가 된다.
  // 닫힘은 걸린 기다림과 그 뒤의 기다림을 곧바로 끝낸다.
  it("ends the waits on it as soon as the test ends it through its owner, and refuses new ones", async () => {
    const { subscription } = await subscribed(owner);
    // @ts-expect-error -- 구독은 닫기(`close`)를 드러내지 않는다.
    expect(subscription.close).toBeUndefined();
    // @ts-expect-error -- 소유자의 놓기가 쓰는 끊기(`destroy`)도 형이 감춘다(실행 값에는 있다).
    void subscription.destroy;
    const waiting = endOf(subscription.settingsChanged(1));
    await owner.end(subscription);
    const closed = failureOf(EventStreamFailure, {
      detail: { code: "CLOSED_BY_TEST" },
    });
    expect(await owner.wait(waiting, "SUPPORT_WAIT_ENDED")).toEqual(closed);
    expect(await ended(subscription.received())).toEqual(closed);
  });

  // 기한이 던진 그 실패로 끝나므로 기한이 다시 알리지 않는다.
  it("ends a wait with the reason of the signal that stopped it", async () => {
    const { subscription } = await subscribed(owner);
    const stopped = new AbortController();
    const waiting = endOf(subscription.settingsChanged(1, stopped.signal));
    const reason = new Error("the deadline passed");
    stopped.abort(reason);
    expect(await owner.wait(waiting, "SUPPORT_WAIT_ENDED")).toBe(reason);
  });

  // 상한으로 끝난 `next()`가 다음 Event 듣기를 남기면 그 뒤에 온 Event를 끝난 기다림이 가져가 다음 `next()`가 받지 못한다.
  // 받은 것(`received`)의 순서 표시로 Event가 이 연결에 온 것을 확인한 뒤 묻는다.
  it("leaves an Event that came after a timed-out wait to the next wait", async () => {
    const clock = manualClock();
    const rounds = testedRoundsOn(owner, clock, "quick");
    const { subscription, peer } = await subscribed(rounds.owner);
    // 시간을 돌리는 것은 둘째 `next()` 하나다. 실제 연결의 다른 기다림은 실제 시계의 이 파일 소유자가 기다린다.
    expect(await valueOf(subscription.next())).toEqual(event);
    const waiting = awaitedLater(subscription.next());
    await owner.step("SUPPORT_TIMER_SCHEDULED", () =>
      clock.whenScheduled(stageTierMs.step)
    );
    clock.advance(stageTierMs.step);
    expect(await settledFailure(waiting)).toEqual(
      failureOf(StageTimeout, {
        budget: "stage",
        stage: "EVENT_STREAM_NEXT",
        subject: {},
        ms: stageTierMs.step,
        waiting: [{ code: "EVENT_STREAM_NEXT", what: "the next Event" }],
        inProgress: [],
      })
    );
    const later: Event = { ...event, id: 2 };
    peer.send(JSON.stringify({ type: "event", event: later }));
    expect(await valueOf(subscription.received())).toEqual({
      events: [event, later],
      settingsSignals: 1,
    });
    expect(await valueOf(subscription.next())).toEqual(later);
    await cleanupOn(owner, rounds, "passed")();
  });

  it("is closed by its owner's cleanup, which confirms the close", async () => {
    const rounds = testedRoundsOn(owner, realClock, "quick");
    const { peer } = await subscribed(rounds.owner);
    const peerClosed = owner.observe(peer, "close");
    await rounds.finish("passed");
    await owner.wait(peerClosed, "SUPPORT_PEER_CLOSED");
  });
});
