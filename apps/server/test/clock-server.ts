import { createLateWork } from "@babojubot/process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attemptEach, combinedFailure } from "@babojubot/contracts";
import { openEphemeralDatabase } from "@babojubot/db";
import { afterOutput } from "@babojubot/process/after-output";
import { breakFake } from "@babojubot/process/fake-end";
import { createFakeProviders } from "@babojubot/runtime";
import { startServer } from "../src/app.ts";
import { createServerWork } from "../src/server-work.ts";
import { closeStarted, reportFailedStep } from "../src/shutdown.ts";
import { onStopRequest } from "../src/stop-request.ts";

// 시각을 테스트가 정하는 E2E 서버(apps/web/e2e/support/isolated-server.ts의 `clock` 서버). 제품 진입점에는 시계를 바꾸는 길을 두지 않고,
// 이 진입점만 서버의 `now`를 부모가 IPC로 보낸 시각에 고정한다. 그 밖의 시작·멈춤 요청·정리 시한은 제품 진입점과 같은 방식이다.
// `now`로 적는 시각과 대시보드 기준 시각만 이 시계이고, DB 기본값으로 적는 시각(조직 생성 시각 등)은 실제 시계다.

const env = process.env;
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../.."
);
const start = env.BABOJUBOT_TEST_CLOCK_START;
let clock = new Date(start ?? Number.NaN);
if (Number.isNaN(clock.getTime()))
  throw new Error(`BABOJUBOT_TEST_CLOCK_START가 시각이 아니다: ${start}`);
if (!process.send) throw new Error("IPC 채널로 띄워야 시계를 옮길 수 있다");
const deadlineMs = Number(env.BABOJUBOT_SHUTDOWN_TIMEOUT_MS ?? 30_000);
if (!Number.isInteger(deadlineMs) || deadlineMs < 1)
  throw new Error(
    `BABOJUBOT_SHUTDOWN_TIMEOUT_MS가 양의 정수가 아니다: ${deadlineMs}`
  );

/**
 * 부모가 보낸 시각으로 옮기고 같은 id로 답한다. 답을 받은 뒤의 요청은 새 시각으로 기록·집계된다. 멈춤 메시지는 시각이 아니다.
 * 거절하면 그 까닭을 갈래마다 하나인 `code`로, 사람이 읽을 글을 `error`로 답한다.
 */
process.on("message", (message: { id?: number; now?: unknown }) => {
  if (typeof message?.id !== "number" || !("now" in message)) return;
  const next = new Date(message.now as string);
  if (Number.isNaN(next.getTime())) {
    process.send!({
      id: message.id,
      code: "NOT_A_TIME",
      error: `시각이 아니다: ${message.now}`,
    });
    return;
  }
  clock = next;
  process.send!({ id: message.id });
});

// 멈춤 요청은 시작 전에 받는다. 시작 중에 온 요청으로 내장 Postgres를 남긴 채 끝나지 않는다.
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  const endLate = async () => {
    console.error(`[clock-server] shutdown did not finish in ${deadlineMs}ms`);
    process.exit(await afterOutput(1, "urgent"));
  };
  setTimeout(() => {
    endLate().catch(breakFake);
  }, deadlineMs).unref();
  // 서버와 DB를 제품 진입점과 같은 순서로 닫는다. 하나가 실패해도 나머지를 닫고, 실패는 알린 뒤 실패 코드로 끝낸다.
  void closeStarted(startup, reportFailedStep).then(
    async (ok) => process.exit(await afterOutput(ok ? 0 : 1)),
    async (error: unknown) => {
      console.error("[clock-server] shutdown failed", error);
      process.exit(await afterOutput(1));
    }
  );
};
onStopRequest(process, stop);

const startup = (async () => {
  const handle = await openEphemeralDatabase();
  if (stopping) return { handle, server: undefined };
  try {
    const server = await startServer({
      db: handle.db,
      work: createServerWork(),
      lateWork: createLateWork(),
      server: http.createServer(),
      port: Number(env.PORT ?? 0),
      host: env.HOST ?? "127.0.0.1",
      providers: createFakeProviders(
        Math.max(1, Number(env.BABOJUBOT_FAKE_PROVIDERS ?? 1) || 1)
      ),
      now: () => new Date(clock),
      webDistDir: path.join(repoRoot, "apps/web/dist"),
    });
    return { handle, server };
  } catch (error) {
    throw combinedFailure(
      [error, ...(await attemptEach([() => handle.close()]))],
      "the server did not start and closing its database failed",
      { cause: error }
    );
  }
})();
const { server } = await startup;
if (server) console.log(`BaboJUBot server on ${server.url} (test clock)`);
