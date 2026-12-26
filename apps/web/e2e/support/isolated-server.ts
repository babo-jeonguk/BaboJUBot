import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { APIRequestContext } from "@playwright/test";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { tieredTest } from "./owner.ts";
import { startServerProcess, type ServerProcess } from "./server-process.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 격리 서버에 묶인 요청 문맥을 만들기까지. */
    WEB_SERVER_REQUESTS: Record<string, never>;
    /** 시계 서버가 옮긴 시각을 받았다고 답하기까지. */
    WEB_SERVER_CLOCK_SET: Record<string, never>;
  }
}

// 공용 E2E 서버(e2e/global-setup.ts)는 모든 spec과 반복 실행이 DB 하나를 같이 써서 비어 있다고 가정할 수 없다.
// 빈 상태나 전체 개수처럼 서버 전체를 보는 검사는 이 fixture가 테스트마다 띄우는 자기 서버(임시 embedded Postgres·제품 폴더)에서 한다.
// 화면 빌드(apps/web/dist)는 공용 설정의 webServer(`vite build`)가 테스트 전에 끝낸다.

const main = fileURLToPath(
  new URL("../../../server/src/main.ts", import.meta.url)
);
const clockMain = fileURLToPath(
  new URL("../../../server/test/clock-server.ts", import.meta.url)
);

type ServerClock = {
  /** 기록 시각과 대시보드 기준 시각 모두 이 시계다. 서버가 받았다고 답한 뒤 돌아오고, `clock`을 주고 띄운 서버만 할 수 있다. */
  setNow: (iso: string) => Promise<void>;
};

/** 서버 프로세스와 그 멈춤은 시험에 내주지 않는다: 시험의 소유자가 맡는다. */
type IsolatedServer = ServerClock & {
  /** 화면은 이 주소로 만든 절대 주소로 연다. */
  url: string;
  /** 이 서버에 묶인 요청. 상대 주소가 이 서버로 간다. */
  request: APIRequestContext;
};

/**
 * `clock`(ISO 시각)을 주면 서버 시계가 그 시각에 멈춘 채 시작하고 `setNow`로만 움직인다. 없으면 제품 진입점을 실제 시계로 띄운다.
 * `stopFailureExpected`는 멈춤의 실패를 기대하는 fixture 시험만 준다(server-process.ts).
 */
export async function startIsolatedServer(
  owner: TieredOwner,
  {
    clock,
    stopFailureExpected = false,
  }: { clock?: string; stopFailureExpected?: boolean } = {}
): Promise<ServerProcess & ServerClock> {
  const server = await startServerProcess(owner, {
    command: [process.execPath, clock ? clockMain : main],
    label: "격리 E2E 서버",
    env: {
      // 조직 생성만 보므로 기본 가짜 프로바이더 하나면 된다. 공용 서버의 프로바이더 고르기용 설정은 넘기지 않는다.
      BABOJUBOT_FAKE_PROVIDERS: "1",
      ...(clock && { BABOJUBOT_TEST_CLOCK_START: clock }),
    },
    stopFailureExpected,
  });
  const setClock = clockSetter(server.child, !!clock);
  return {
    ...server,
    setNow: (iso) =>
      owner.wait(
        owner.observe(setClock(iso), `the server clock moved to ${iso}`),
        "WEB_SERVER_CLOCK_SET"
      ),
  };
}

/** 시계 서버(apps/server/test/clock-server.ts)가 옮기기를 거절한 까닭. 거절 갈래마다 code 하나다. */
type ClockRefusal = "NOT_A_TIME";

/** 시계 서버의 답. 거절이면 까닭(`code`)과 글(`error`)이 있다. */
type ClockReply =
  { id: number } | { id: number; code: ClockRefusal; error: string };

export type ClockSetFailureDetail =
  | { code: "CLOCK_DISABLED" }
  | { code: "REFUSED"; iso: string; reason: ClockRefusal }
  | { code: "ENDED_BEFORE_SET"; iso: string };

function clockSetMessage(detail: ClockSetFailureDetail) {
  switch (detail.code) {
    case "CLOCK_DISABLED":
      return "시계를 옮기려면 `clock`을 주고 서버를 띄워야 한다";
    case "REFUSED":
      return `시계를 ${detail.iso}로 옮기기를 시계 서버가 거절했다(${detail.reason})`;
    case "ENDED_BEFORE_SET":
      return `시계를 ${detail.iso}로 옮기기 전에 서버가 끝났다`;
  }
}

/** 시계 서버의 시계를 옮기지 못했다(`setNow`). */
export class ClockSetFailure extends Error {
  override readonly name = "ClockSetFailure";
  readonly code: ClockSetFailureDetail["code"];
  readonly detail: ClockSetFailureDetail;
  constructor(detail: ClockSetFailureDetail) {
    super(clockSetMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

function clockSetter(child: ChildProcess, enabled: boolean) {
  let nextId = 0;
  return (iso: string) => {
    if (!enabled)
      return Promise.reject(new ClockSetFailure({ code: "CLOCK_DISABLED" }));
    const id = ++nextId;
    return new Promise<void>((resolve, reject) => {
      const done = (error?: Error) => {
        child.off("message", onMessage);
        child.off("exit", onExit);
        if (error) reject(error);
        else resolve();
      };
      const onMessage = (reply: ClockReply) => {
        if (reply.id === id)
          done(
            "error" in reply
              ? new ClockSetFailure({
                  code: "REFUSED",
                  iso,
                  reason: reply.code,
                })
              : undefined
          );
      };
      const onExit = () =>
        done(new ClockSetFailure({ code: "ENDED_BEFORE_SET", iso }));
      child.on("message", onMessage);
      child.on("exit", onExit);
      child.send({ id, now: iso }, (error) => error && done(error));
    });
  };
}

/**
 * 시험의 소유자가 얻는 자기 서버(`server`). 소유자가 `page`에 기대어 `baseURL`을 서버에서 만들 수 없으므로 비운다: 상대 주소로 연 화면과
 * `page.request`는 공용 서버로 새지 않고 바로 실패한다.
 */
const isolated = (clock?: string) =>
  tieredTest("process").extend<{ server: IsolatedServer }>({
    baseURL: async ({}, use) => use(undefined),
    server: async ({ owner, playwright }, use) => {
      const { url, setNow } = await startIsolatedServer(
        owner,
        clock === undefined ? {} : { clock }
      );
      const request = await owner.within(
        owner.acquire(
          () => playwright.request.newContext({ baseURL: url }),
          (context) => context.dispose(),
          "the isolated server's requests"
        ),
        "WEB_SERVER_REQUESTS"
      );
      await use({ url, request, setNow });
    },
  });

export const test = isolated();

/** 날짜 경계를 보는 검사가 실행하는 날의 벽시계에 기대지 않게, 서버 시계가 `clock`에 멈춘 자기 서버에서 돈다. */
export const withServerClock = (clock: string) => isolated(clock);
