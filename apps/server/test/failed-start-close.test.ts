import type { NotificationChannel } from "@babojubot/contracts";
import {
  acquireTestDatabase,
  testDatabaseStartMs,
} from "@babojubot/db/testing";
import { outerMarginMs } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import { startServer } from "../src/index.ts";
import {
  eventuallyMs,
  serverStartMs,
  serverStopMs,
  within,
  workspaceFolderMs,
} from "./support.ts";

// 시작이 실패하면 제품은 그 시작이 연 것을 스스로 닫고(끄기) 원래 오류로 거절한다. 그 닫기의 실패는 원래 오류를 덮지 않도록 진단으로만
// 남는다. 시작을 부른 쪽은 그 닫기의 끝을 받을 길이 없어, 시험이 실패한 시작의 끝을 확인하려면 진단 목록을 엿봐야 했다. 시작의 수명
// 알림(`onFailedStartClose`)은 그 닫기를 한 번 알린다: 듣기 뒤 실패면 제품이 시작한 끄기의 Promise, 듣기 전 실패면 연 것이 없어 이미
// 끝난 Promise다. 알림을 받는 쪽이 던지거나 거절해도 시작의 거절과 끄기는 그대로다. 알림을 주지 않으면 지금과 같다.

/** 이 파일의 시험 자원(DB·작업 폴더·서버) 소유자. */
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
 * 시험 DB와 작업 폴더 위에서 실패할 서버 시작을 소유자가 얻는다. 알림이 넘긴 닫기를 받아 두고, 정리는 그 닫기의 끝으로 시작의 끝을
 * 확인한다(알림이 오지 않았으면 확인하지 못한 것이다).
 */
async function failingStart(
  options: Omit<Parameters<typeof startServer>[0], "db" | "port" | "dataDir">,
  /** 알림이 넘긴 닫기로 끝을 확인한다. 기본은 그 닫기가 끝나는 것이다. */
  confirmed: (closing: Promise<void>) => Promise<unknown> = (closing) => closing
) {
  const database = await acquireTestDatabase(owner);
  const dataDir = await owner.within(
    owner.make("babojubot-failed-start-"),
    workspaceFolderMs,
    "the workspace folder was not made"
  );
  const announced: Promise<void>[] = [];
  const observe = options.onFailedStartClose;
  const starting = owner.acquire(
    () =>
      startServer({
        ...options,
        db: database.db,
        port: 0,
        dataDir,
        // 시험이 준 관찰자가 있으면 그 결과(던짐·거절 포함)를 그대로 제품에 돌려준다.
        onFailedStartClose: (closing) => {
          announced.push(closing);
          return observe?.(closing);
        },
      }),
    (server, deadline) => deadline.within(server.close(), "the server to stop"),
    "the server whose start fails",
    {
      startMs: failedStartMs,
      releaseMs: serverStopMs,
      failedStart: async (_failure, deadline) => {
        if (announced.length !== 1)
          throw new Error(
            `the failed start announced ${announced.length} closes, not one`
          );
        await deadline.within(
          confirmed(announced[0]!),
          "the close after the failed start"
        );
      },
    }
  );
  return { starting, announced };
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

it(
  "announces a close that fails with the stop failure, while the start still rejects with its own error",
  async () => {
    const refused = new Error("the channel did not close");
    const channel = refusingChannel(() => Promise.reject(refused));
    // 끄기는 모든 단계를 시도하고 실패를 모아 던지며 실패가 하나면 그 오류를 그대로 던진다. 그래서 닫기가 정확히 넣은 실패로 끝났고 채널
    // 닫기가 한 번 불렸으면 나머지 단계는 실패 없이 끝난 것이다. 그것을 확인한 뒤에만 정리가 폴더를 지운다.
    const { starting, announced } = await failingStart(
      { notificationChannels: [channel] },
      (closing) =>
        closing.then(
          () => {
            throw new Error(
              "the close ended without the refused channel close"
            );
          },
          (failure: unknown) => {
            if (failure !== refused || channel.closes !== 1)
              throw new Error(
                `the close did not end with only the refused channel close (closed ${channel.closes} times)`,
                { cause: failure }
              );
          }
        )
    );
    await expect(
      owner.within(starting, failedStartMs, "the failed start did not end")
    ).rejects.toThrow("the channel refused to listen");
    expect(announced).toHaveLength(1);
    await expect(
      within(announced[0]!, serverStopMs, "the announced close did not end")
    ).rejects.toBe(refused);
  },
  failedStartTestMs
);

it(
  "announces an already ended close when the start failed before opening anything",
  async () => {
    const { starting, announced } = await failingStart({
      notificationChannels: [refusingChannel(), refusingChannel()],
    });
    await expect(
      owner.within(starting, failedStartMs, "the failed start did not end")
    ).rejects.toThrow("exactly one notification channel is supported, got 2");
    expect(announced).toHaveLength(1);
    await within(
      announced[0]!,
      serverStopMs,
      "the announced close did not end"
    );
  },
  failedStartTestMs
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
      onFailedStartClose: () => ({
        then: (_fulfilled: unknown, rejected: (error: unknown) => void) => {
          taken = true;
          rejected(new Error("the observer failed"));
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
    await expect(
      within(
        fetch(heard),
        eventuallyMs,
        "the request to the stopped server did not end"
      )
    ).rejects.toMatchObject({ cause: { code: "ECONNREFUSED" } });
  },
  failedStartTestMs
);
