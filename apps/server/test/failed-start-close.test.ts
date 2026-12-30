import http from "node:http";
import net from "node:net";
import type { NotificationChannel } from "@babojubot/contracts";
import { TestEvidenceFailure } from "@babojubot/contracts/testing";
import { acquireTestDatabase, unusedDatabase } from "@babojubot/db/testing";
import {
  listeningAddress,
  createLateWork,
  realClock,
} from "@babojubot/process";
import { acquireListener } from "@babojubot/process/test-cleanup";
import { entryState, stageTierMs } from "@babojubot/process/test-support";
import {
  failureOf,
  sameAs,
  TestResourceFailure,
  testFolders,
} from "@babojubot/process/testing";
import { createFakeProvider, type DockerEnvironment } from "@babojubot/runtime";
import { expect, it } from "vitest";
import {
  createServerWork,
  FailedStartCleanup,
  ServerStartRefused,
  startServer,
} from "../src/index.ts";
import {
  acquireServer,
  drivenWorkspace,
  FailedStartEndFailure,
  listeningUrl,
  serverStopMs,
  type ServerStart,
} from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 실패할 시작이 쓸 작업 폴더를 만들기까지. */
    FAILED_START_FOLDER: Record<string, never>;
    /** 시작이 거절한 서버가 요청에 답하기까지. */
    FAILED_START_LISTENER_ANSWER: Record<string, never>;
  }
}

// 끝을 확인할 수 없는 시험은 정리를 직접 부르는 소유자에 맡겨 정리의 실패와 남은 폴더를 단언한다.

const owner = testFolders({ tier: "process" });

const unusedDocker = {
  checkDaemon: async () => {},
  probe: async () => {
    throw new TestEvidenceFailure({
      code: "UNEXPECTED_CALL",
      what: "the isolation probe",
    });
  },
  removeOrphans: async () => {},
} satisfies Omit<DockerEnvironment, "settings">;

/** 듣기 뒤에 시작을 실패시키는 채널. 듣기는 늘 같은 거절(`refusal`)을 던진다. `close`가 몇 번 불렸는지와 그 결과를 시험이 정한다. */
function refusingChannel(close: () => Promise<void> = async () => {}) {
  const refusal = new Error("the channel refused to listen");
  const channel = {
    closes: 0,
    refusal,
    name: "refusing",
    deliver: async () => {},
    listen: () => {
      throw refusal;
    },
    close: () => {
      channel.closes++;
      return close();
    },
  } satisfies NotificationChannel & { closes: number; refusal: Error };
  return channel;
}

/**
 * 시험 DB와 작업 폴더 위에서 실패할 서버 시작을 `resources`가 얻는다(시험 서버 입구 `acquireServer`, 실패를 기대함). 정리는 입구의
 * 판정으로 시작의 끝을 확인한다. 작업 폴더(`dataDir`)를 주지 않으면 `resources`가 이 컴퓨터의 임시 폴더 아래에 만든다.
 * 그 거절은 소유자의 `rejection`으로 받는다(`refused`): 시작이 성공하면 그 받기가 실패한다.
 */
async function failingStart(
  options: Omit<ServerStart, "db" | "dataDir">,
  {
    resources = owner,
    dataDir,
  }: {
    resources?: Pick<
      typeof owner,
      "acquire" | "make" | "rejection" | "step" | "within"
    >;
    dataDir?: string;
  } = {}
) {
  const database = await acquireTestDatabase(resources);
  const folder =
    dataDir ??
    (await resources.within(
      resources.make("babojubot-failed-start-"),
      "FAILED_START_FOLDER"
    ));
  const refused = resources.rejection(
    acquireServer(
      resources,
      { ...options, db: database.db, dataDir: folder },
      { what: "the server whose start fails", startMayFail: true }
    ),
    "SERVER_START"
  );
  return { refused, dataDir: folder };
}

/**
 * 끝을 확인할 수 없는 시험의 소유자와 그 소유자가 만든 작업 폴더 위의 실패할 시작. 정리는 폴더를 남기고, 시험은 그 실패가 일부러 낸
 * 것뿐임을 확인한 뒤에만 폴더를 이 파일의 소유자에 맡긴다(`owner.adopt`).
 */
async function keptFailingStart(options: Parameters<typeof failingStart>[0]) {
  const { driven, dataDir, cleanup } = await drivenWorkspace(
    owner,
    realClock,
    "process",
    "babojubot-failed-start-"
  );
  return {
    cleanup,
    dataDir,
    refused: (await failingStart(options, { resources: driven, dataDir }))
      .refused,
  };
}

const inUse = failureOf(ServerStartRefused, {
  detail: { code: "HTTP_SERVER_IN_USE" },
});

/** 끝을 확인하지 못한 시작(`failure`)의 정리가 내는 실패. */
const unconfirmed = (
  failure: unknown,
  code: "NOT_LISTENED" | "CLEANUP_FAILED"
) =>
  failureOf(TestResourceFailure, {
    detail: {
      code: "END_UNCONFIRMED",
      what: "the server whose start fails",
      after: "start",
    },
    cause: failureOf(AggregateError, {
      errors: [
        sameAs(failure),
        failureOf(FailedStartEndFailure, {
          detail: { code, what: "the server whose start fails" },
        }),
      ],
    }),
  });

// 파일 소유자의 정리가 입구의 판정(거절이 `FailedStartCleanup`이 아님, 들었던 주소의 연결 거부)으로 끝을 확인한다. 확인하지 못하면 그
// 정리가 실패해 시험이 실패한다.
it("stops what it opened before rejecting with the start error once its start failed after listening", async () => {
  const channel = refusingChannel();
  const { refused } = await failingStart({
    notificationChannels: [channel],
  });
  expect(await refused).toBe(channel.refusal);
  expect(channel.closes).toBe(1);
});

// 정리는 시작의 끝을 확인하지 못한 것으로 둔다(fail closed): 끄기는 모든 단계를 시도하고 실패를 모아 던져 남은 단계를 바깥에서 볼 길이 없다.
it("rejects with the start error and the stop failure together when stopping what it opened fails", async () => {
  const closeRefused = new Error("the channel did not close");
  const channel = refusingChannel(() => Promise.reject(closeRefused));
  const { cleanup, refused, dataDir } = await keptFailingStart({
    notificationChannels: [channel],
  });
  const failure = await refused;
  expect(failure).toEqual(
    failureOf(FailedStartCleanup, {
      cause: sameAs(channel.refusal),
      stopFailure: sameAs(closeRefused),
    })
  );
  expect(channel.closes).toBe(1);
  await expect(cleanup("passed")()).rejects.toEqual(
    unconfirmed(failure, "CLEANUP_FAILED")
  );
  owner.adopt(dataDir);
  expect(entryState(dataDir)).toBe("present");
});

it("rejects with the start error and leaves its end unconfirmed when the start failed before listening", async () => {
  const { cleanup, refused, dataDir } = await keptFailingStart({
    notificationChannels: [refusingChannel(), refusingChannel()],
  });
  const startFailure = await refused;
  expect(startFailure).toEqual(
    failureOf(ServerStartRefused, {
      detail: { code: "NOTIFICATION_CHANNEL_COUNT", count: 2 },
    })
  );
  await expect(cleanup("passed")()).rejects.toEqual(
    unconfirmed(startFailure, "NOT_LISTENED")
  );
  owner.adopt(dataDir);
  expect(entryState(dataDir)).toBe("present");
});

// 중계의 정책과 실패 지켜보기는 듣기 전에 붙는다. 듣기에 실패한 시작이 그것을 떼지 않으면 부른 쪽의 자원에 죽은 서버가 남는다.
it("detaches everything it attached before listening when its port is already taken", async () => {
  const holder = await acquireListener(
    owner,
    () => net.createServer(),
    { port: 0, host: "127.0.0.1" },
    "the listener that holds the port"
  );
  const channel = refusingChannel();
  const relay = { attached: 0, closed: 0 };
  const watches = { begun: 0, ended: 0 };
  const { cleanup, refused, dataDir } = await keptFailingStart({
    port: listeningAddress(holder).port,
    notificationChannels: [channel],
    isolation: {
      protectedPorts: [],
      docker: {
        settings: {
          docker: ["docker"],
          image: "babojubot-runner-test",
          owner: "owner-test",
          lateWork: createLateWork({ clock: realClock }),
          relay: {
            attach: () => void relay.attached++,
            open: () => {
              throw new TestEvidenceFailure({
                code: "UNEXPECTED_CALL",
                what: "opening a relay",
              });
            },
            revalidate: async () => {},
            close: async () => void relay.closed++,
          },
        },
        ...unusedDocker,
      },
    },
    providers: [
      {
        ...createFakeProvider(),
        credentialRelay: {
          verified: true,
          failed: () => false,
          recover: async () => {},
          onFailure: () => {
            watches.begun++;
            return () => void watches.ended++;
          },
          handle: () => {},
        },
      },
    ],
  });
  const failure = await refused;
  expect(failure).toMatchObject({ code: "EADDRINUSE" });
  expect(relay).toEqual({ attached: 1, closed: 1 });
  expect(watches).toEqual({ begun: 1, ended: 1 });
  expect(channel.closes).toBe(1);
  await expect(cleanup("passed")()).rejects.toEqual(
    unconfirmed(failure, "NOT_LISTENED")
  );
  owner.adopt(dataDir);
});

// 거절은 아무것도 열기 전이라, 부른 쪽이 듣게 한 서버는 그대로 듣는다.
it("refuses a server that already listens, and leaves it listening", async () => {
  const server = http.createServer((_req, res) => res.end("still here"));
  await acquireListener(
    owner,
    () => server,
    { port: 0, host: "127.0.0.1" },
    "the listener given to the start"
  );
  const channel = refusingChannel();
  const { cleanup, refused, dataDir } = await keptFailingStart({
    server,
    notificationChannels: [channel],
  });
  const failure = await refused;
  expect(failure).toEqual(inUse);
  expect(channel.closes).toBe(0);
  const answer = await owner.step(
    "FAILED_START_LISTENER_ANSWER",
    async (signal) => (await fetch(listeningUrl(server), { signal })).text(),
    { cancel: { endMs: stageTierMs.step } }
  );
  expect(answer).toBe("still here");
  await expect(cleanup("passed")()).rejects.toEqual(
    unconfirmed(failure, "NOT_LISTENED")
  );
  owner.adopt(dataDir);
});

it("refuses a server that was given to an earlier start, even once that start closed it", async () => {
  const server = http.createServer();
  const { refused: first } = await failingStart({
    server,
    notificationChannels: [refusingChannel()],
  });
  await first;
  expect(server.listening).toBe(false);
  // 아무것도 열기 전에 거절하므로 이 시작에는 거둘 것이 없다.
  const again = owner.acquire(
    () =>
      startServer({
        db: unusedDatabase(),
        work: createServerWork({ clock: realClock }),
        lateWork: createLateWork({ clock: realClock }),
        server,
        port: 0,
        clock: realClock,
      }),
    (running, deadline) => deadline.within(running.close(), "SERVER_STOP"),
    "a server that must be refused",
    { cap: stageTierMs.boot, releaseCap: serverStopMs }
  );
  expect(await owner.rejection(again, "SERVER_START")).toEqual(inUse);
});
