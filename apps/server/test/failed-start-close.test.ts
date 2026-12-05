import type { NotificationChannel } from "@babojubot/contracts";
import { existsSync } from "node:fs";
import {
  acquireTestDatabase,
  testDatabaseStartMs,
} from "@babojubot/db/testing";
import { outerMarginMs } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import { FailedStartCleanup } from "../src/index.ts";
import {
  acquireServer,
  drivenWorkspace,
  servedReleaseMs,
  serverStartMs,
  serverStopMs,
  workspaceFolderMs,
  type ServerStart,
} from "./support.ts";

// 듣기 뒤에 실패한 시작은 연 것을 끈 뒤에만 거절한다: 거절을 받은 쪽은 끄기가 끝났음을 안다. 끄기가 실패하면 원래 오류(원인)와 끄기의
// 실패를 함께 담은 형(`FailedStartCleanup`)으로 거절한다. 시험의 정리는 실패한 시작의 끝을 시험 서버 입구(`acquireServer`)의 판정으로
// 확인한다: 거절이 그 형이 아니고 들었던 주소가 연결을 거부하면 확인된다. 끝을 확인할 수 없는 시험(끄기가 실패함, 듣기 전 실패)은 정리를
// 직접 부르는 소유자에 맡기고 폴더를 실행 단위 폴더(`testRunFolder()`) 아래에 만들어, 정리의 실패와 남은 폴더를 단언한다. 남긴 폴더는
// 모든 worker가 끝난 뒤 시험 cluster의 정리가 지운다.

/** 이 파일의 시험 자원(DB·작업 폴더·서버) 소유자. 끝을 확인하는 시험이 쓴다. */
const owner = testFolders();

/** 실패할 시작을 기다리는 상한: 서버 시작(`serverStartMs`)과 그 실패 뒤 제품이 마치는 끄기(`serverStopMs`). */
const failedStartMs = serverStartMs + serverStopMs;
/** 이 파일의 시험 러너 시한(보고 없이 끊는 시한): 시험 DB, 작업 폴더, 실패할 시작의 보고하는 시한 합에 여유를 더한다. */
const failedStartTestMs =
  testDatabaseStartMs + workspaceFolderMs + failedStartMs + outerMarginMs;
/** 끝을 확인할 수 없는 시험의 러너 시한: 본문이 정리(판정, DB 놓기)를 기다리는 몫(`servedReleaseMs`)을 더한다. */
const keptFailedStartTestMs = failedStartTestMs + servedReleaseMs;

/** 듣기 뒤에 시작을 실패시키는 채널. `close`가 몇 번 불렸는지와 그 결과를 시험이 정한다. */
function refusingChannel(close: () => Promise<void> = async () => {}) {
  const channel = {
    closes: 0,
    name: "refusing",
    deliver: async () => {},
    listen: () => {
      throw new Error("the channel refused to listen");
    },
    close: () => {
      channel.closes++;
      return close();
    },
  } satisfies NotificationChannel & { closes: number };
  return channel;
}

/**
 * 시험 DB와 작업 폴더 위에서 실패할 서버 시작을 `resources`가 얻는다(시험 서버 입구 `acquireServer`, 실패를 기대함). 정리는 입구의
 * 판정으로 시작의 끝을 확인한다. 작업 폴더(`dataDir`)를 주지 않으면 `resources`가 이 컴퓨터의 임시 폴더 아래에 만든다.
 */
async function failingStart(
  options: Omit<ServerStart, "db" | "dataDir">,
  {
    resources = owner,
    dataDir,
  }: {
    resources?: Pick<typeof owner, "acquire" | "make" | "within">;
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
  const starting = resources.within(
    acquireServer(
      resources,
      { ...options, db: database.db, dataDir: folder },
      { what: "the server whose start fails", startMayFail: true }
    ),
    failedStartMs,
    "the failed start did not end"
  );
  return { starting, dataDir: folder };
}

/** 끝을 확인할 수 없는 시험의 소유자와, 실행 단위 폴더 아래에 만든 작업 폴더 위의 실패할 시작. */
async function keptFailingStart(options: Parameters<typeof failingStart>[0]) {
  const { driven, dataDir } = await drivenWorkspace("babojubot-failed-start-", {
    kept: true,
  });
  return {
    driven,
    dataDir,
    starting: (await failingStart(options, { resources: driven, dataDir }))
      .starting,
  };
}

// 파일 소유자의 정리가 입구의 판정(거절이 `FailedStartCleanup`이 아님, 들었던 주소의 연결 거부)으로 끝을 확인한다. 확인하지 못하면 그
// 정리가 실패해 시험이 실패한다.
it(
  "stops what it opened before rejecting with the start error once its start failed after listening",
  async () => {
    const channel = refusingChannel();
    const { starting } = await failingStart({
      notificationChannels: [channel],
    });
    await expect(starting).rejects.toThrow("the channel refused to listen");
    expect(channel.closes).toBe(1);
  },
  failedStartTestMs
);

// 끄기가 실패하면 그 실패는 시작의 거절에 담긴다: 원래 오류는 원인(`cause`), 끄기의 실패는 `stopFailure`다. 정리는 시작의 끝을 확인하지
// 못한 것으로 둔다(fail closed): 끄기는 모든 단계를 시도하고 실패를 모아 던지므로 어느 단계가 남았는지는 오류 정체로만 가를 수 있고,
// 프로세스 안 단계는 바깥에서 볼 길이 없다.
it(
  "rejects with the start error and the stop failure together when stopping what it opened fails",
  async () => {
    const refused = new Error("the channel did not close");
    const channel = refusingChannel(() => Promise.reject(refused));
    const { driven, starting, dataDir } = await keptFailingStart({
      notificationChannels: [channel],
    });
    await expect(starting).rejects.toBeInstanceOf(FailedStartCleanup);
    // 이 파일의 거절 단언: 거절은 오류 인스턴스라(stack·형) 값 전체를 견줄 수 없어 문구와 담긴 원인만 본다. 원인 목록(`errors`)은 길이까지 견준다.
    await expect(starting).rejects.toMatchObject({
      cause: { message: "the channel refused to listen" },
      stopFailure: refused,
    });
    expect(channel.closes).toBe(1);
    await expect(driven.cleanup()).rejects.toMatchObject({
      cause: {
        errors: [
          expect.any(FailedStartCleanup),
          {
            message:
              "the server whose start fails failed to stop what its failed start opened, so its end is not confirmed",
          },
        ],
      },
    });
    expect(existsSync(dataDir)).toBe(true);
  },
  keptFailedStartTestMs
);

// 듣기 전 실패는 다른 길로 볼 주소가 없어 정리는 끝을 확인하지 못한 것으로 둔다(fail closed).
it(
  "rejects with the start error and leaves its end unconfirmed when the start failed before listening",
  async () => {
    const { driven, starting, dataDir } = await keptFailingStart({
      notificationChannels: [refusingChannel(), refusingChannel()],
    });
    await expect(starting).rejects.toThrow(
      "exactly one notification channel is supported, got 2"
    );
    await expect(driven.cleanup()).rejects.toMatchObject({
      cause: {
        errors: [
          { message: "exactly one notification channel is supported, got 2" },
          {
            message:
              "the server whose start fails failed before listening, so there is no address to confirm its end another way",
          },
        ],
      },
    });
    expect(existsSync(dataDir)).toBe(true);
  },
  keptFailedStartTestMs
);

// 듣기 뒤 시작을 부른 쪽의 콜백(`onListening`)이 던져도 듣기 뒤의 실패다: 제품은 연 것을 끈 뒤 그 오류로 거절하고, 파일 소유자의 정리가
// 들었던 주소의 연결 거부로 끝을 확인한다. 듣기 전 실패로 보면 아직 듣는 서버를 끄지 않고 거절해, 부른 쪽이 그 DB와 폴더를 지웠다.
it(
  "stops what it opened when the listening callback throws, and frees the port",
  async () => {
    const { starting } = await failingStart({
      onListening: () => {
        throw new Error("the listening callback failed");
      },
    });
    await expect(starting).rejects.toThrow("the listening callback failed");
  },
  failedStartTestMs
);
