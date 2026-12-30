import { createLateWork, realClock } from "@babojubot/process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attemptEach, combinedFailure } from "@babojubot/contracts";
import { TestEvidenceFailure } from "@babojubot/contracts/testing";
import { openEphemeralDatabase } from "@babojubot/db";
import { afterOutput } from "@babojubot/process/after-output";
import { breakFake } from "@babojubot/process/fake-end";
import { createFakeProviders } from "@babojubot/runtime";
import { z } from "zod";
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
  throw new TestEvidenceFailure({
    code: "SETUP_FAILED",
    what: `the time in BABOJUBOT_TEST_CLOCK_START (${start})`,
  });
const answer = process.send?.bind(process);
if (!answer)
  throw new TestEvidenceFailure({
    code: "SETUP_FAILED",
    what: "the IPC channel that moves the clock",
  });
const deadlineMs = Number(env.BABOJUBOT_SHUTDOWN_TIMEOUT_MS ?? 30_000);
if (!Number.isInteger(deadlineMs) || deadlineMs < 1)
  throw new TestEvidenceFailure({
    code: "SETUP_FAILED",
    what: `the positive integer in BABOJUBOT_SHUTDOWN_TIMEOUT_MS (${deadlineMs})`,
  });

const clockMessageSchema = z.object({ id: z.number(), now: z.unknown() });

/**
 * 부모가 보낸 시각으로 옮기고 같은 id로 답한다. 답을 받은 뒤의 요청은 새 시각으로 기록·집계된다. 멈춤 메시지는 시각이 아니다.
 * 거절하면 그 까닭을 갈래마다 하나인 `code`로, 사람이 읽을 글을 `error`로 답한다.
 */
process.on("message", (received: unknown) => {
  const message = clockMessageSchema.safeParse(received);
  if (!message.success || !("now" in message.data)) return;
  const { id, now } = message.data;
  const next = new Date(typeof now === "string" ? now : Number.NaN);
  if (Number.isNaN(next.getTime())) {
    answer({
      id,
      code: "NOT_A_TIME",
      error: `시각이 아니다: ${String(now)}`,
    });
    return;
  }
  clock = next;
  answer({ id });
});

// 멈춤 요청은 시작 전에 받는다. 시작 중에 온 요청으로 내장 Postgres를 남긴 채 끝나지 않는다.
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  const endLate = async () => {
    console.error(`[clock-server] shutdown did not finish in ${deadlineMs}ms`);
    process.exit(await afterOutput(1, { urgent: realClock }));
  };
  setTimeout(() => {
    endLate().catch(breakFake);
  }, deadlineMs);
  // 서버와 DB를 제품 진입점과 같은 순서로 닫는다. 하나가 실패해도 나머지를 닫고, 실패는 알린 뒤 실패 코드로 끝낸다.
  void closeStarted(startup, realClock, reportFailedStep).then(
    async (ok) => process.exit(await afterOutput(ok ? 0 : 1)),
    async (error: unknown) => {
      console.error("[clock-server] shutdown failed", error);
      process.exit(await afterOutput(1));
    }
  );
};
onStopRequest(process, stop);

const startup = (async () => {
  const handle = await openEphemeralDatabase(realClock);
  if (stopping) return { handle, server: undefined };
  try {
    const started = await startServer({
      db: handle.db,
      work: createServerWork({ clock: realClock }),
      lateWork: createLateWork({ clock: realClock }),
      server: http.createServer(),
      port: Number(env.PORT ?? 0),
      host: env.HOST ?? "127.0.0.1",
      providers: createFakeProviders(
        Math.max(1, Number(env.BABOJUBOT_FAKE_PROVIDERS ?? 1) || 1)
      ),
      now: () => new Date(clock),
      webDistDir: path.join(repoRoot, "apps/web/dist"),
      clock: realClock,
    });
    return { handle, server: started };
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
