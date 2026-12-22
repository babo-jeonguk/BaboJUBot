import type { NotificationChannel } from "@babojubot/contracts";
import {
  acquireTestDatabase,
  testDatabaseStartMs,
} from "@babojubot/db/testing";
import { entryState, outerMarginMs } from "@babojubot/process/test-support";
import { failureOf, sameAs, testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import { FailedStartCleanup, ServerStartRefused } from "../src/index.ts";
import {
  acquireServer,
  drivenWorkspace,
  FailedStartEndFailure,
  servedReleaseMs,
  serverStartMs,
  serverStopMs,
  workspaceFolderMs,
  type ServerStart,
} from "./support.ts";

// 끝을 확인할 수 없는 시험은 정리를 직접 부르는 소유자에 맡기고 폴더를 실행 단위 폴더 아래에 만들어 정리의 실패와 남은 폴더를 단언한다.

const owner = testFolders();

/** 실패할 시작을 기다리는 상한: 서버 시작(`serverStartMs`)과 그 실패 뒤 제품이 마치는 끄기(`serverStopMs`). */
const failedStartMs = serverStartMs + serverStopMs;
/** 이 파일의 시험 러너 시한(보고 없이 끊는 시한): 시험 DB, 작업 폴더, 실패할 시작의 보고하는 시한 합에 여유를 더한다. */
const failedStartTestMs =
  testDatabaseStartMs + workspaceFolderMs + failedStartMs + outerMarginMs;
/** 끝을 확인할 수 없는 시험의 러너 시한: 본문이 정리(판정, DB 놓기)를 기다리는 몫(`servedReleaseMs`)을 더한다. */
const keptFailedStartTestMs = failedStartTestMs + servedReleaseMs;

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
    resources?: Pick<typeof owner, "acquire" | "make" | "rejection" | "within">;
    dataDir?: string;
  } = {}
) {
  const database = await acquireTestDatabase(resources);
  const folder =
    dataDir ??
    (await resources.within(
      resources.make("babojubot-failed-start-"),
      workspaceFolderMs,
      "the workspace folder was not made"
    ));
  const refused = resources.rejection(
    acquireServer(
      resources,
      { ...options, db: database.db, dataDir: folder },
      { what: "the server whose start fails", startMayFail: true }
    ),
    failedStartMs,
    "the failed start did not refuse"
  );
  return { refused, dataDir: folder };
}

/**
 * 끝을 확인할 수 없는 시험의 소유자와 그 소유자가 만든 작업 폴더 위의 실패할 시작. 정리는 폴더를 남기고, 시험은 그 실패가 일부러 낸
 * 것뿐임을 확인한 뒤에만 폴더를 이 파일의 소유자에 맡긴다(`owner.adopt`).
 */
async function keptFailingStart(options: Parameters<typeof failingStart>[0]) {
  const { driven, dataDir } = await drivenWorkspace("babojubot-failed-start-");
  return {
    driven,
    dataDir,
    refused: (await failingStart(options, { resources: driven, dataDir }))
      .refused,
  };
}

// 파일 소유자의 정리가 입구의 판정(거절이 `FailedStartCleanup`이 아님, 들었던 주소의 연결 거부)으로 끝을 확인한다. 확인하지 못하면 그
// 정리가 실패해 시험이 실패한다.
it(
  "stops what it opened before rejecting with the start error once its start failed after listening",
  async () => {
    const channel = refusingChannel();
    const { refused } = await failingStart({
      notificationChannels: [channel],
    });
    expect(await refused).toBe(channel.refusal);
    expect(channel.closes).toBe(1);
  },
  failedStartTestMs
);

// 정리는 시작의 끝을 확인하지 못한 것으로 둔다(fail closed): 끄기는 모든 단계를 시도하고 실패를 모아 던져 남은 단계를 바깥에서 볼 길이 없다.
it(
  "rejects with the start error and the stop failure together when stopping what it opened fails",
  async () => {
    const closeRefused = new Error("the channel did not close");
    const channel = refusingChannel(() => Promise.reject(closeRefused));
    const { driven, refused, dataDir } = await keptFailingStart({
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
    await expect(driven.cleanup()).rejects.toMatchObject({
      cause: {
        errors: [
          sameAs(failure),
          failureOf(FailedStartEndFailure, {
            detail: {
              code: "CLEANUP_FAILED",
              what: "the server whose start fails",
            },
          }),
        ],
      },
    });
    owner.adopt(dataDir);
    expect(entryState(dataDir)).toBe("present");
  },
  keptFailedStartTestMs
);

it(
  "rejects with the start error and leaves its end unconfirmed when the start failed before listening",
  async () => {
    const { driven, refused, dataDir } = await keptFailingStart({
      notificationChannels: [refusingChannel(), refusingChannel()],
    });
    expect(await refused).toEqual(
      failureOf(ServerStartRefused, {
        detail: { code: "NOTIFICATION_CHANNEL_COUNT", count: 2 },
      })
    );
    await expect(driven.cleanup()).rejects.toMatchObject({
      cause: {
        errors: [
          failureOf(ServerStartRefused, {
            detail: { code: "NOTIFICATION_CHANNEL_COUNT", count: 2 },
          }),
          failureOf(FailedStartEndFailure, {
            detail: {
              code: "NOT_LISTENED",
              what: "the server whose start fails",
            },
          }),
        ],
      },
    });
    owner.adopt(dataDir);
    expect(entryState(dataDir)).toBe("present");
  },
  keptFailedStartTestMs
);

// 듣기 전 실패로 보면 아직 듣는 서버를 끄지 않고 거절해, 부른 쪽이 그 DB와 폴더를 지운다.
it(
  "stops what it opened when the listening callback throws, and frees the port",
  async () => {
    const thrown = new Error("the listening callback failed");
    const { refused } = await failingStart({
      onListening: () => {
        throw thrown;
      },
    });
    expect(await refused).toBe(thrown);
  },
  failedStartTestMs
);
