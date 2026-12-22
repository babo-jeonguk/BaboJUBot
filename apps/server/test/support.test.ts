import { DeadlineFailure, entryState } from "@babojubot/process/test-support";
import fsp from "node:fs/promises";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  Event,
  NotificationChannel,
  ProviderConnection,
} from "@babojubot/contracts";
import { testRunFolder } from "@babojubot/process/run-folder";
import { acquireListener, awaitedLater } from "@babojubot/process/test-cleanup";
import {
  TestAcquireFailure,
  TestResourceFailure,
  TestResourceMisuse,
  failureOf,
  drivenTestFolders,
  sameAs,
  testFolders,
} from "@babojubot/process/testing";
import { combinedFailure } from "@babojubot/contracts";
import { TimeoutFailure, TreeStopFailure } from "@babojubot/process";
import { createFakeProviders } from "@babojubot/runtime";
import { describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import {
  acquireServer,
  acquireTreeCall,
  allOwned,
  drivenWorkspace,
  confirmPortRefuses,
  EventStreamFailure,
  eventuallyMs,
  FailedStartEndFailure,
  openEventStream,
  pinnedReadMs,
  serveTest,
  serveTestMs,
  servedReleaseMs,
  serverStopMs,
  TreeCallFailure,
  workspaceFolderMs,
  within,
} from "./support.ts";
import { ServerStartRefused } from "../src/index.ts";

// 정리 순서를 보는 시험은 정리를 직접 부르는 소유자(`drivenTestFolders`) 하나에 모든 자원을 맡긴다.
// 파일 소유자(`owner`)는 이 시험의 로컬 서버와, 다른 소유자의 결과를 받은 뒤 넘겨받는 폴더만 맡는다.

const owner = testFolders();

/** 시험 서버를 띄우고 그 정리를 본문에서 기다리는 시험의 러너 시한(보고 없이 끊는 시한). */
const servedTestMs = serveTestMs + servedReleaseMs;
/** 실패할 수 있는 시작(`startMayFail`)의 시험 서버로 같은 일을 하는 시험의 러너 시한: 그 시작은 끄기 몫(`serverStopMs`)을 더 기다린다. */
const failingServedTestMs = servedTestMs + serverStopMs;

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
  } satisfies NotificationChannel & { closes: number };
  return channel;
}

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
    let settled = false;
    const together = awaitedLater(
      allOwned([
        Promise.reject(first),
        running.promise,
        Promise.reject(second),
      ]).finally(() => {
        settled = true;
      })
    );
    // 거절 둘이 다 난 뒤에도(다음 차례의 일까지 돈 뒤) 아직 도는 기다림이 있으면 답하지 않는다.
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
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

// 기대한 거절이어도 받은 거절로만 치면 아직 돌 수 있는 트리 밑에서 폴더를 지운다. 트리가 끝난 뒤의 거절(제품의 거부)은 받으면 그대로 끝난 것이다.
describe("a product call that runs a tree", () => {
  // 정리가 그 끝을 확인하는 시한은 본문이 읽기를 기다리는 이름 값(`pinnedReadMs`)이다.
  // 소유자 기본값(10초)이면 본문이 먼저 실패한 길에서 정상 길의 읽기(제품 상한 30초 + 서버 작업 하나)를 끝나지 않았다고 알린다.
  it("takes a wait as long as the named limit it confirms the call's end within", async () => {
    const { driven } = await drivenWorkspace("babojubot-tree-call-");
    const call = acquireTreeCall(
      driven,
      async () => "read",
      "the read",
      pinnedReadMs
    );
    expect(
      await driven.within(call, pinnedReadMs, "the read did not end")
    ).toBe("read");
    await driven.cleanup();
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
      const { driven, dataDir } = await drivenWorkspace(
        "babojubot-tree-call-",
        {
          kept: true,
        }
      );
      const call = acquireTreeCall(
        driven,
        () => Promise.reject(unconfirmed),
        "the read",
        eventuallyMs
      );
      expect(
        await driven.rejection(call, eventuallyMs, "the read did not fail")
      ).toBe(unconfirmed);
      const cleaning = driven.cleanup();
      await expect(cleaning).rejects.toEqual(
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
    const { driven, dataDir } = await drivenWorkspace("babojubot-tree-call-", {
      kept: true,
    });
    const unconfirmed = new Error("the file reader could not be read", {
      cause: stopFailure(),
    });
    const call = acquireTreeCall(
      driven,
      () => {
        throw unconfirmed;
      },
      "the read",
      eventuallyMs
    );
    expect(
      await driven.rejection(call, eventuallyMs, "the read did not fail")
    ).toBe(unconfirmed);
    await expect(driven.cleanup()).rejects.toEqual(
      failureOf(TreeCallFailure, {
        detail: { code: "TREE_UNCONFIRMED", what: "the read" },
        cause: sameAs(unconfirmed),
      })
    );
    expect(entryState(dataDir)).toBe("present");
  });

  it("removes the folder when the failure it took came after the tree ended", async () => {
    const { driven, dataDir } = await drivenWorkspace("babojubot-tree-call-");
    const refused = new Error("the organization folder is not this one");
    const call = acquireTreeCall(
      driven,
      () => Promise.reject(refused),
      "the read",
      eventuallyMs
    );
    expect(
      await driven.rejection(call, eventuallyMs, "the read did not fail")
    ).toBe(refused);
    await driven.cleanup();
    expect(entryState(dataDir)).toBe("absent");
  });

  it("reports a failure the test did not take, though the tree ended", async () => {
    const { driven, dataDir } = await drivenWorkspace("babojubot-tree-call-", {
      kept: true,
    });
    const refused = new Error("the organization folder is not this one");
    const call = acquireTreeCall(
      driven,
      () => Promise.reject(refused),
      "the read",
      eventuallyMs
    );
    await expect(
      driven.within(call, eventuallyMs, "the read did not end")
    ).rejects.toBe(refused);
    const cleaning = driven.cleanup();
    await expect(cleaning).rejects.toEqual(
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

  // 시한 안에 끝나지 않는 호출은 획득 확인이 그 시한(`ms`)으로 한 번 기다려 알린다. 끝 확인 단계는 그 결과를 이어받고 다시 기다리지 않는다.
  it("waits once for a call that does not end within its limit, and keeps the folder", async () => {
    const { driven, dataDir } = await drivenWorkspace("babojubot-tree-call-", {
      kept: true,
    });
    const lateMs = 200;
    const late = Promise.withResolvers<string>();
    const call = awaitedLater(
      acquireTreeCall(driven, () => late.promise, "the read", lateMs)
    );
    await expect(driven.cleanup()).rejects.toEqual(
      failureOf(TestResourceFailure, {
        detail: {
          code: "TIMEOUT",
          stage: "acquisition",
          what: "the read",
          ms: lateMs,
        },
      })
    );
    expect(entryState(dataDir)).toBe("present");
    late.resolve("ended after the cleanup");
    expect(await call).toBe("ended after the cleanup");
  });

  it("reports both an untaken failure and the tree's end it did not confirm", async () => {
    const { driven, dataDir } = await drivenWorkspace("babojubot-tree-call-", {
      kept: true,
    });
    const unconfirmed = new Error("the file reader could not be read", {
      cause: stopFailure(),
    });
    const call = acquireTreeCall(
      driven,
      () => Promise.reject(unconfirmed),
      "the read",
      eventuallyMs
    );
    await expect(
      driven.within(call, eventuallyMs, "the read did not end")
    ).rejects.toBe(unconfirmed);
    await expect(driven.cleanup()).rejects.toEqual(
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

it(
  "serves a test server on a database and a workspace folder of its owner, whose cleanup stops it before removing them",
  async () => {
    const driven = drivenTestFolders({ removeTimeoutMs: workspaceFolderMs });
    const served = await serveTest(driven);
    expect((await served.request("GET", "/api/providers")).status).toBe(200);
    // 시험 서버를 닫는 것은 소유자의 정리다(본문이 닫고 정리가 같은 풀을 다시 닫는 일이 없다).
    // @ts-expect-error the served test server has no close
    expect(served.close).toBeUndefined();
    await driven.cleanup();
    // 끝은 서버의 자기 보고가 아니라 들었던 주소의 연결 거부로 본다(정리가 끝난 소유자 대신 파일 소유자가 확인 소켓을 맡는다).
    await confirmPortRefuses(owner, served.baseUrl, "the cleaned up server");
    expect(entryState(served.dataDir)).toBe("absent");
    expect(() =>
      acquireServer(driven, { db: served.db, dataDir: served.dataDir })
    ).toThrow(failureOf(TestResourceFailure, { code: "CLOSED" }));
  },
  // 본문의 서버 작업 둘(요청 하나와 끝을 보는 `confirmPortRefuses`, 하나마다 `eventuallyMs`)을 더한다.
  servedTestMs + 2 * eventuallyMs
);

it(
  "stops the server when the test stops it midway, and the cleanup gets the same end",
  async () => {
    const driven = drivenTestFolders({ removeTimeoutMs: workspaceFolderMs });
    const channel = closingChannel(() => Promise.resolve());
    const served = await serveTest(driven, {
      notificationChannels: [channel],
    });
    await served.stopServer();
    await confirmPortRefuses(driven, served.baseUrl, "the stopped server");
    await served.stopServer();
    await driven.cleanup();
    expect(channel.closes).toBe(1);
    expect(entryState(served.dataDir)).toBe("absent");
  },
  // 끝을 보는 단계 하나(`confirmPortRefuses`, `eventuallyMs`)를 더한다.
  servedTestMs + eventuallyMs
);

it(
  "rejects with the start error and keeps the folder when a start that may fail fails before listening",
  async () => {
    const { driven, dataDir } = await drivenWorkspace(
      "babojubot-support-kept-"
    );
    // 알림 채널이 하나가 아니면 서버는 아무것도 띄우기 전에 거절한다.
    await expect(
      serveTest(driven, {
        dataDir,
        notificationChannels: [],
        startMayFail: true,
      })
    ).rejects.toEqual(
      failureOf(ServerStartRefused, {
        detail: { code: "NOTIFICATION_CHANNEL_COUNT", count: 0 },
      })
    );
    // 이 파일의 거절 단언: 거절은 오류 인스턴스라(stack·형) 값 전체를 견줄 수 없어 형·code와 담긴 원인만 본다. 원인 목록(`errors`)은 길이까지 견준다.
    const cleaning = driven.cleanup();
    await expect(cleaning).rejects.toEqual(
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
  },
  failingServedTestMs
);

it(
  "confirms a failed start after listening by its rejection and the refused connection to the address it heard",
  async () => {
    const { driven, dataDir } = await drivenWorkspace("babojubot-support-");
    const refusal = new Error("the channel refused to listen");
    const channel = {
      ...closingChannel(() => Promise.resolve()),
      listen: () => {
        throw refusal;
      },
    };
    await expect(
      serveTest(driven, {
        dataDir,
        notificationChannels: [channel],
        startMayFail: true,
      })
    ).rejects.toBe(refusal);
    await driven.cleanup();
    expect(entryState(dataDir)).toBe("absent");
  },
  failingServedTestMs
);

it(
  "keeps the folder and fails the cleanup when a start that was not expected to fail fails",
  async () => {
    const { driven, dataDir } = await drivenWorkspace(
      "babojubot-support-kept-"
    );
    await expect(
      serveTest(driven, { dataDir, notificationChannels: [] })
    ).rejects.toEqual(
      failureOf(ServerStartRefused, {
        detail: { code: "NOTIFICATION_CHANNEL_COUNT", count: 0 },
      })
    );
    const cleaning = driven.cleanup();
    await expect(cleaning).rejects.toEqual(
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
  },
  servedTestMs
);

it(
  "fails naming what it waited for and cleans up when the startup readiness check does not finish within its limit",
  async () => {
    const { driven, dataDir } = await drivenWorkspace("babojubot-support-");
    // 준비 확인을 시험이 붙잡아 끝나지 않게 한다. 그 연결이 끝나지 않은 채로 남아, 준비 확인은 신호 읽기와 목록 묻기를 지나 그 연결의
    // 다음 설정 신호를 기다리는 단계(`SETTINGS_CHANGE`)에 머문다. 상한(`eventuallyMs`)은 그 앞의 두 단계(받은 신호 읽기, 요청 하나)가
    // 정상 길에서 끝나는 시간을 덮는다. 앞의 두 단계는 `serveTest` 안의 Event stream과 요청이라 이 시험이 붙잡을 자리가 없어, 시험하지 않고 code도 주지 않았다.
    const [fake] = createFakeProviders(1);
    const held: ProviderConnection = {
      ...fake!,
      id: "held",
      adapter: {
        ...fake!.adapter,
        checkReadiness: (signal) =>
          new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            })
          ),
      },
    };
    await expect(
      serveTest(driven, {
        dataDir,
        providers: [held],
        readinessSettleMs: eventuallyMs,
      })
    ).rejects.toEqual(
      failureOf(DeadlineFailure, {
        what: "the test server's providers did not finish their startup readiness check",
        ms: eventuallyMs,
        waiting: [{ stage: expect.any(String), code: "SETTINGS_CHANGE" }],
      })
    );
    await driven.cleanup();
    expect(entryState(dataDir)).toBe("absent");
  },
  servedTestMs
);

// 실행 단위 폴더는 끝을 확인하지 않고 통째로 지우므로 실제 서버가 쓸 폴더는 그 아래에 두지 않는다. 거절은 서버를 띄우기 전에 온다.
it(
  "refuses to start a real server on a folder under the test run folder",
  async () => {
    const dataDir = path.join(testRunFolder(), "babojubot-real-server");
    const driven = drivenTestFolders({ removeTimeoutMs: workspaceFolderMs });
    await expect(serveTest(driven, { dataDir })).rejects.toEqual(
      failureOf(TestResourceMisuse, {
        detail: {
          code: "RUN_FOLDER_REAL_USER",
          what: "the test server",
          folder: dataDir,
        },
      })
    );
    await driven.cleanup();
    expect(entryState(dataDir)).toBe("absent");
  },
  servedTestMs
);

// 다른 소유자가 만든 폴더를 여러 서버가 차례로 쓰므로 시험 서버의 소유자는 그 폴더를 지우지 않는다.
// 이 파일의 소유자는 그 정리가 끝을 확인한 뒤에만 폴더를 넘겨받는다(`owner.adopt`). 그 전에 실패하면 실제 서버가 쓴 폴더라 지우지 않고 남긴다.
it(
  "leaves a data folder it was given to the owner that made it",
  async () => {
    const dataDir = await owner.within(
      owner.acquire(
        () => fsp.mkdtemp(path.join(tmpdir(), "babojubot-given-")),
        "ends by itself",
        "the given folder"
      ),
      workspaceFolderMs,
      "the given folder was not made"
    );
    const driven = drivenTestFolders({ removeTimeoutMs: workspaceFolderMs });
    await serveTest(driven, { dataDir });
    await driven.cleanup();
    owner.adopt(dataDir);
    expect(entryState(dataDir)).toBe("present");
  },
  servedTestMs
);

it.each([-1, Number.POSITIVE_INFINITY, Number.NaN])(
  "refuses a held time of %s before acquiring anything",
  async (heldMs) => {
    // 닫힌 소유자는 무엇을 얻든 "already cleaned up"으로 던진다. 그래서 `RangeError`는 시험 DB·작업 폴더·서버 중 어느 것도 얻으려 하기 전에
    // 거절했다는 뜻이다(검사가 얻기 뒤로 가면 소유자의 오류로 바뀐다).
    const driven = drivenTestFolders({ removeTimeoutMs: workspaceFolderMs });
    await driven.cleanup();
    await expect(serveTest(driven, { heldMs })).rejects.toThrow(RangeError);
  },
  servedTestMs
);

// 끄기는 모든 단계를 시도하고 실패를 모아 던지므로 어느 단계가 남았는지는 오류 정체로만 가를 수 있고, 프로세스 안 단계는 바깥에서 볼 길이 없다.
it(
  "keeps the folder and fails the cleanup when the server's stop fails",
  async () => {
    const refused = new Error("the notification channel did not close");
    const { driven, dataDir } = await drivenWorkspace(
      "babojubot-support-kept-"
    );
    const served = await serveTest(driven, {
      dataDir,
      notificationChannels: [closingChannel(() => Promise.reject(refused))],
    });
    await expect(served.stopServer()).rejects.toBe(refused);
    await expect(driven.cleanup()).rejects.toBe(refused);
    // 정리의 실패가 일부러 낸 것뿐임을 확인했으니 남은 폴더를 이 파일의 소유자에 맡긴다.
    owner.adopt(dataDir);
    expect(entryState(dataDir)).toBe("present");
  },
  servedTestMs
);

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
   * 쪽(`peer`)을 돌려주어 시험이 연결을 깨뜨리게 한다.
   */
  async function subscribed(subscriber: Parameters<typeof openEventStream>[0]) {
    // 로컬 HTTP 서버 위의 WebSocket 서버. 닫을 때 받은 연결을 끊으므로 WebSocket 연결도 함께 끝난다.
    const server = await acquireListener(
      owner,
      () => http.createServer(),
      { port: 0, host: "127.0.0.1" },
      "the local Event stream server"
    );
    const peer = awaitedLater(
      new Promise<WebSocket>((resolve) =>
        new WebSocketServer({ server }).once("connection", (socket) => {
          socket.send(JSON.stringify({ type: "ready" }));
          socket.send(JSON.stringify({ type: "event", event }));
          socket.send(JSON.stringify({ type: "settings_changed" }));
          resolve(socket);
        })
      )
    );
    const { port } = server.address() as net.AddressInfo;
    const subscription = await openEventStream(
      subscriber,
      `ws://127.0.0.1:${port}`
    );
    return {
      subscription,
      peer: await within(
        peer,
        eventuallyMs,
        "the local Event stream server did not get the connection"
      ),
    };
  }

  it("hands out every frame the server sent before it was asked", async () => {
    const { subscription } = await subscribed(owner);
    expect(await subscription.received()).toEqual({
      events: [event],
      settingsSignals: 1,
    });
  });

  // 읽지 못한 frame은 순서 표시(pong)보다 먼저 오고, 끊긴 연결에는 pong이 오지 않는다.
  it.each([
    {
      breaking: "an unreadable frame",
      breakOn: (peer: WebSocket) => peer.send("not json"),
      failure: SyntaxError,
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
      await expect(subscription.received()).rejects.toThrow(failure);
    }
  );

  // 시험이 닫은 연결 위의 기다림이 제 상한까지 남았다가 늦게 거절하면, 그 기다림을 기한으로 감싼 쪽(시험 서버의 준비 대기)에서
  // 기한의 늦은 실패가 되어 시험 실행을 깨뜨린다. 닫힘은 걸린 기다림과 그 뒤의 기다림을 곧바로 끝낸다.
  it("ends the waits on it as soon as the test ends it through its owner, and refuses new ones", async () => {
    const { subscription } = await subscribed(owner);
    // @ts-expect-error -- 구독은 닫기(`close`)를 드러내지 않는다.
    expect(subscription.close).toBeUndefined();
    // @ts-expect-error -- 소유자의 놓기가 쓰는 끊기(`destroy`)도 형이 감춘다(실행 값에는 있다).
    void subscription.destroy;
    const waiting = awaitedLater(subscription.settingsChanged(1));
    await owner.end(subscription);
    expect(
      await within(
        waiting.then(
          () => "ended without a failure",
          (error: unknown) => error
        ),
        eventuallyMs,
        "the wait did not end at the close"
      )
    ).toEqual(
      failureOf(EventStreamFailure, { detail: { code: "CLOSED_BY_TEST" } })
    );
    await expect(
      within(
        subscription.received(),
        eventuallyMs,
        "a wait after the close did not end"
      )
    ).rejects.toEqual(
      failureOf(EventStreamFailure, { detail: { code: "CLOSED_BY_TEST" } })
    );
  });

  // 기한이 던진 그 실패로 끝나므로 기한이 다시 알리지 않는다.
  it("ends a wait with the reason of the signal that stopped it", async () => {
    const { subscription } = await subscribed(owner);
    const stopped = new AbortController();
    const waiting = awaitedLater(
      subscription.settingsChanged(1, stopped.signal)
    );
    const reason = new Error("the deadline passed");
    stopped.abort(reason);
    expect(
      await within(
        waiting.then(
          () => "ended without a failure",
          (error: unknown) => error
        ),
        eventuallyMs,
        "the wait did not end at the abort"
      )
    ).toBe(reason);
  });

  // 상한으로 끝난 `next()`가 다음 Event 듣기를 남기면 그 뒤에 온 Event를 끝난 기다림이 가져가 다음 `next()`가 받지 못한다.
  // 받은 것(`received`)의 순서 표시로 Event가 이 연결에 온 것을 확인한 뒤 묻는다. 상한 0의 기다림은 받은 Event가 없으면 곧바로 끝난다.
  it("leaves an Event that came after a timed-out wait to the next wait", async () => {
    const { subscription, peer } = await subscribed(owner);
    expect(await subscription.next()).toEqual(event);
    await expect(subscription.next(0)).rejects.toEqual(
      failureOf(TimeoutFailure, { what: "no Event arrived", ms: 0 })
    );
    const later: Event = { ...event, id: 2 };
    peer.send(JSON.stringify({ type: "event", event: later }));
    expect((await subscription.received()).events).toEqual([event, later]);
    expect(await subscription.next()).toEqual(later);
  });

  it("is closed by its owner's cleanup, which confirms the close", async () => {
    const driven = drivenTestFolders();
    const { peer } = await subscribed(driven);
    const peerClosed = awaitedLater(
      new Promise<void>((resolve) => peer.once("close", () => resolve()))
    );
    await driven.cleanup();
    await within(
      peerClosed,
      eventuallyMs,
      "the local Event stream server did not see the close"
    );
  });
});
