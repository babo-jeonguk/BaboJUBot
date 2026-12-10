import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test as base } from "@playwright/test";
import { withOwner } from "@babojubot/process/test-cleanup";
import { startServerProcess, type ServerOwner } from "./server-process.ts";

// 공용 E2E 서버(e2e/global-setup.ts)는 모든 spec과 반복 실행이 DB 하나를 같이 써서 비어 있다고 가정할 수 없다.
// 빈 상태나 전체 개수처럼 서버 전체를 보는 검사는 이 fixture가 테스트마다 띄우는 자기 서버(임시 embedded Postgres·제품 폴더)에서 한다.
// 화면 빌드(apps/web/dist)는 공용 설정의 webServer(`vite build`)가 테스트 전에 끝낸다.

const main = fileURLToPath(
  new URL("../../../server/src/main.ts", import.meta.url)
);
const clockMain = fileURLToPath(
  new URL("../../../server/test/clock-server.ts", import.meta.url)
);

/** 서버 프로세스와 그 멈춤은 시험에 내주지 않는다: 소유자 범위가 맡는다. */
type IsolatedServer = {
  url: string;
  /** 기록 시각과 대시보드 기준 시각 모두 이 시계다. 서버가 받았다고 답한 뒤 돌아오고, `clock`을 주고 띄운 서버만 할 수 있다. */
  setNow: (iso: string) => Promise<void>;
};

/** fixture 시험(isolated-server.spec.ts)은 끝 확인용 값과 서버 프로세스도 본다. */
type OwnedIsolatedServer = IsolatedServer & {
  pid: number;
  postgresPid: number;
  /** 서버의 제품 폴더·임시 폴더를 담은 폴더. */
  folder: string;
  /** 시험 중간의 멈춤은 소유자의 `end(child)`로 한다. fixture 밖에서 멈춤 요청을 보내는 시험이 쓴다. */
  child: ChildProcess;
};

/**
 * `clock`(ISO 시각)을 주면 서버 시계가 그 시각에 멈춘 채 시작하고 `setNow`로만 움직인다. 없으면 제품 진입점을 실제 시계로 띄운다.
 * `stopFailureExpected`는 멈춤의 실패를 기대하는 fixture 시험만 준다(server-process.ts).
 */
export async function startIsolatedServer(
  owner: ServerOwner,
  {
    clock,
    stopFailureExpected = false,
  }: { clock?: string; stopFailureExpected?: boolean } = {}
): Promise<OwnedIsolatedServer> {
  const server = await startServerProcess(owner, {
    entry: clock ? clockMain : main,
    label: "격리 E2E 서버",
    env: {
      // 조직 생성만 보므로 기본 가짜 프로바이더 하나면 된다. 공용 서버의 프로바이더 고르기용 설정은 넘기지 않는다.
      BABOJUBOT_FAKE_PROVIDERS: "1",
      ...(clock && { BABOJUBOT_TEST_CLOCK_START: clock }),
    },
    stopFailureExpected,
  });
  return { ...server, setNow: clockSetter(server.child, !!clock) };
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

/** 시계 서버가 그 까닭에 함께 보내는 글과 같다. */
function refusalNamed(reason: ClockRefusal, iso: string) {
  switch (reason) {
    case "NOT_A_TIME":
      return `시각이 아니다: ${iso}`;
  }
}

function clockSetMessage(detail: ClockSetFailureDetail) {
  switch (detail.code) {
    case "CLOCK_DISABLED":
      return "시계를 옮기려면 `clock`을 주고 서버를 띄워야 한다";
    case "REFUSED":
      return refusalNamed(detail.reason, detail.iso);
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

/** 자원을 쥐는 fixture라 시한을 두지 않는다(`timeout: 0`): 정리는 단계마다의 기한(server-process.ts `serverReleaseMs`)이 끝낸다. */
export const test = base.extend({
  baseURL: [
    async ({}, use) =>
      withOwner(async (owner) => {
        const server = await startIsolatedServer(owner);
        await use(server.url);
      }),
    { scope: "test", timeout: 0 },
  ],
});

/** 날짜 경계를 보는 검사가 실행하는 날의 벽시계에 기대지 않게, 서버 시계가 `clock`에 멈춘 자기 서버에서 돈다. */
export const withServerClock = (clock: string) =>
  base.extend<{ server: IsolatedServer }>({
    server: [
      async ({}, use) =>
        withOwner(async (owner) => {
          const { url, setNow } = await startIsolatedServer(owner, { clock });
          await use({ url, setNow });
        }),
      { timeout: 0 },
    ],
    baseURL: async ({ server }, use) => use(server.url),
  });
