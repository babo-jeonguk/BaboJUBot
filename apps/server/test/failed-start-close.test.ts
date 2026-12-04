import type { NotificationChannel } from "@babojubot/contracts";
import { existsSync } from "node:fs";
import {
  acquireTestDatabase,
  testDatabaseStartMs,
  testRunFolder,
} from "@babojubot/db/testing";
import { outerMarginMs } from "@babojubot/process/test-support";
import { drivenTestFolders, testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import { FailedStartCleanup, startServer } from "../src/index.ts";
import {
  confirmFailedStartEnded,
  eventuallyMs,
  servedReleaseMs,
  serverStartMs,
  serverStopMs,
  within,
  workspaceFolderMs,
} from "./support.ts";

// 시작이 실패하면 제품은 그 시작이 연 것을 스스로 닫고(끄기) 원래 오류로 거절한다. 그 닫기의 실패는 원래 오류를 덮지 않도록 진단으로만
// 남는다. 시작을 부른 쪽은 그 닫기의 끝을 받을 길이 없어, 시험이 실패한 시작의 끝을 확인하려면 진단 목록을 엿봐야 했다. 시작의 수명
// 알림(`onFailedStartClose`)은 그 닫기를 한 번 알린다: 듣기 뒤 실패면 제품이 시작한 끄기의 Promise, 듣기 전 실패면 연 것이 없어 이미
// 끝난 Promise다. 알림을 받는 쪽이 던지거나 거절해도 시작의 거절과 끄기는 그대로다. 알림을 주지 않으면 지금과 같다.
// 시험의 정리는 실패한 시작의 끝을 시험 서버 입구와 같은 판정표(`confirmFailedStartEnded`)로 확인한다. 끝을 확인할 수 없는 시험(끄기가
// 거절함, 듣기 전 실패)은 정리를 직접 부르는 소유자에 맡기고 폴더를 실행 단위 폴더(`testRunFolder()`) 아래에 만들어, 정리의 실패와 남은
// 폴더를 단언한다. 남긴 폴더는 모든 worker가 끝난 뒤 시험 cluster의 정리가 지운다.

/** 이 파일의 시험 자원(DB·작업 폴더·서버) 소유자. 끝을 확인하는 시험이 쓴다. */
const owner = testFolders();

/** 실패할 시작을 기다리는 상한: 서버 시작(`serverStartMs`)과 그 실패 뒤 제품이 마치는 끄기(`serverStopMs`). */
const failedStartMs = serverStartMs + serverStopMs;
/**
 * 이 파일의 시험 러너 시한(보고 없이 끊는 시한): 시험 DB, 작업 폴더, 실패할 시작, 알린 닫기를 기다리는 `serverStopMs`, 끝을 보는 단계
 * 하나(`eventuallyMs`)의 보고하는 시한 합에 여유를 더한다.
 */
const failedStartTestMs =
  testDatabaseStartMs +
  workspaceFolderMs +
  failedStartMs +
  serverStopMs +
  eventuallyMs +
  outerMarginMs;
/** 끝을 확인할 수 없는 시험의 러너 시한: 본문이 정리(판정의 `serverStopMs`, DB 놓기)를 기다리는 몫(`servedReleaseMs`)을 더한다. */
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
 * 시험 DB와 작업 폴더 위에서 실패할 서버 시작을 `resources`가 얻는다. 알림이 넘긴 닫기와 들었던 주소를 받아 두고, 정리는 시험 서버
 * 입구의 판정표(`confirmFailedStartEnded`)로 시작의 끝을 확인한다. `base`는 작업 폴더를 만들 곳이다(기본은 이 컴퓨터의 임시 폴더).
 */
async function failingStart(
  options: Omit<Parameters<typeof startServer>[0], "db" | "port" | "dataDir">,
  {
    resources = owner,
    base,
  }: {
    resources?: Pick<typeof owner, "acquire" | "make" | "within">;
    base?: string;
  } = {}
) {
  const database = await acquireTestDatabase(resources);
  const dataDir = await resources.within(
    resources.make("babojubot-failed-start-", base),
    workspaceFolderMs,
    "the workspace folder was not made"
  );
  const announced: Promise<void>[] = [];
  let heard: string | undefined;
  const { onListening, onFailedStartClose: observe } = options;
  const what = "the server whose start fails";
  const starting = resources.acquire(
    () =>
      startServer({
        ...options,
        db: database.db,
        port: 0,
        dataDir,
        onListening: (url) => {
          heard = url;
          onListening?.(url);
        },
        // 시험이 준 관찰자가 있으면 그 결과(던짐·거절 포함)를 그대로 제품에 돌려준다.
        onFailedStartClose: (closing) => {
          announced.push(closing);
          return observe?.(closing);
        },
      }),
    (server, deadline) => deadline.within(server.close(), "the server to stop"),
    what,
    {
      startMs: failedStartMs,
      releaseMs: serverStopMs,
      failedStart: (_failure, deadline) =>
        confirmFailedStartEnded(
          { what, expected: true, announced, heard },
          deadline
        ),
    }
  );
  return { starting, announced, dataDir };
}

/** 끝을 확인할 수 없는 시험의 소유자와, 실행 단위 폴더 아래에 작업 폴더를 만드는 실패할 시작. */
async function keptFailingStart(options: Parameters<typeof failingStart>[0]) {
  const driven = drivenTestFolders({ removeTimeoutMs: workspaceFolderMs });
  return {
    driven,
    ...(await failingStart(options, {
      resources: driven,
      base: testRunFolder(),
    })),
  };
}

it(
  "announces the close it started once its start failed after listening, and rejects with the start error",
  async () => {
    const channel = refusingChannel();
    const { starting, announced } = await failingStart({
      notificationChannels: [channel],
    });
    await expect(
      owner.within(starting, failedStartMs, "the failed start did not end")
    ).rejects.toThrow("the channel refused to listen");
    expect(announced).toHaveLength(1);
    await within(
      announced[0]!,
      serverStopMs,
      "the announced close did not end"
    );
    expect(channel.closes).toBe(1);
  },
  failedStartTestMs
);

// 알린 끄기가 거절하면 정리는 시작의 끝을 확인하지 못한 것으로 둔다(fail closed): 끄기는 모든 단계를 시도하고 실패를 모아 던지므로 어느
// 단계가 남았는지는 오류 정체로만 가를 수 있고, 프로세스 안 단계는 바깥에서 볼 길이 없다.
it(
  "announces a close that fails with the stop failure, while the start still rejects with its own error",
  async () => {
    const refused = new Error("the channel did not close");
    const channel = refusingChannel(() => Promise.reject(refused));
    const { driven, starting, announced, dataDir } = await keptFailingStart({
      notificationChannels: [channel],
    });
    // 끄기의 실패는 시작의 거절에 담긴다: 원래 오류는 원인(`cause`), 끄기의 실패는 `stopFailure`다.
    const failed = driven.within(
      starting,
      failedStartMs,
      "the failed start did not end"
    );
    await expect(failed).rejects.toBeInstanceOf(FailedStartCleanup);
    await expect(failed).rejects.toMatchObject({
      cause: { message: "the channel refused to listen" },
      stopFailure: refused,
    });
    expect(announced).toHaveLength(1);
    await expect(
      within(announced[0]!, serverStopMs, "the announced close did not end")
    ).rejects.toBe(refused);
    expect(channel.closes).toBe(1);
    await expect(driven.cleanup()).rejects.toMatchObject({
      cause: {
        errors: [{ message: "the channel refused to listen" }, refused],
      },
    });
    expect(existsSync(dataDir)).toBe(true);
  },
  keptFailedStartTestMs
);

// 듣기 전 실패는 다른 길로 볼 주소가 없다. 제품이 알린 "이미 끝난 닫기"는 자기 보고라 정리는 끝을 확인하지 못한 것으로 둔다(fail closed).
it(
  "announces an already ended close when the start failed before opening anything",
  async () => {
    const { driven, starting, announced, dataDir } = await keptFailingStart({
      notificationChannels: [refusingChannel(), refusingChannel()],
    });
    await expect(
      driven.within(starting, failedStartMs, "the failed start did not end")
    ).rejects.toThrow("exactly one notification channel is supported, got 2");
    expect(announced).toHaveLength(1);
    await within(
      announced[0]!,
      serverStopMs,
      "the announced close did not end"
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

it.each([
  {
    observer: "throws",
    observe: () => {
      throw new Error("the observer failed");
    },
  },
  {
    observer: "rejects",
    observe: () => Promise.reject(new Error("the observer failed")),
  },
])(
  "keeps its start error and its close when the observer of the close $observer",
  async ({ observe }) => {
    const channel = refusingChannel();
    const { starting, announced } = await failingStart({
      notificationChannels: [channel],
      onFailedStartClose: observe,
    });
    await expect(
      owner.within(starting, failedStartMs, "the failed start did not end")
    ).rejects.toThrow("the channel refused to listen");
    await within(
      announced[0]!,
      serverStopMs,
      "the announced close did not end"
    );
    expect(channel.closes).toBe(1);
  },
  failedStartTestMs
);

// 관찰자가 Promise가 아닌 thenable을 돌려줘도 제품은 그 결과를 받는다(동기 던짐·Promise·thenable·다른 realm의 Promise가 한 길). 받지 않으면
// 그 거절은 아무 데도 닿지 않는다.
it(
  "takes the result of an observer of the close that returns a thenable",
  async () => {
    let taken = false;
    const channel = refusingChannel();
    const { starting, announced } = await failingStart({
      notificationChannels: [channel],
      // Promise가 아닌 thenable이다. 거절은 받는 쪽이 `then`을 부른 뒤에만 닿는다.
      onFailedStartClose: (): PromiseLike<never> => ({
        then: (_fulfilled, rejected) => {
          taken = true;
          return Promise.reject(new Error("the observer failed")).then(
            undefined,
            rejected
          );
        },
      }),
    });
    await expect(
      owner.within(starting, failedStartMs, "the failed start did not end")
    ).rejects.toThrow("the channel refused to listen");
    await within(
      announced[0]!,
      serverStopMs,
      "the announced close did not end"
    );
    expect(taken).toBe(true);
  },
  failedStartTestMs
);

// 듣기 뒤 시작을 부른 쪽의 콜백(`onListening`)이 던져도 듣기 뒤의 실패다: 제품은 연 것을 끄고 그 끄기를 알린 뒤 그 오류로 거절한다.
// 듣기 전 실패로 보면 이미 끝난 닫기를 알려, 부른 쪽은 아직 듣는 서버를 끝난 것으로 보고 그 DB와 폴더를 지웠다.
it(
  "announces the stop it started when the listening callback throws, and frees the port",
  async () => {
    let heard: string | undefined;
    const { starting, announced } = await failingStart({
      onListening: (url) => {
        heard = url;
        throw new Error("the listening callback failed");
      },
    });
    await expect(
      owner.within(starting, failedStartMs, "the failed start did not end")
    ).rejects.toThrow("the listening callback failed");
    expect(announced).toHaveLength(1);
    await within(
      announced[0]!,
      serverStopMs,
      "the announced close did not end"
    );
    if (heard === undefined) throw new Error("the server did not listen");
    // 끈 서버의 포트는 연결을 거부한다(`ECONNREFUSED`). 시한이 끊은 기다림이나 연결을 받고 답하지 않는 서버는 이 결과가 아니다.
    // 요청은 이 기다림이 끝나면 끊는다(시험이 끝난 뒤까지 연결이 남지 않는다).
    const probe = new AbortController();
    await expect(
      within(
        fetch(heard, { signal: probe.signal }),
        eventuallyMs,
        "the request to the stopped server did not end"
      ).finally(() => probe.abort())
    ).rejects.toMatchObject({ cause: { code: "ECONNREFUSED" } });
  },
  failedStartTestMs
);
