import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  openDatabase,
  openEphemeralDatabase,
  type DatabaseHandle,
} from "@babojubot/db";
import {
  providerCapabilitiesSchema,
  providerIdSchema,
  providerReadinessCheckSchema,
  steerOutcomes,
  usageSchema,
  destinationSchema,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { createLateWork, lateWorkLimitMs, realClock } from "@babojubot/process";
import { afterOutput } from "@babojubot/process/after-output";
import {
  createConnection,
  createDockerEnvironment,
  createRelayHub,
  createFakeProviders,
  type ContainerSettings,
} from "@babojubot/runtime";
import { z } from "zod";
import { FailedStartCleanup, startServer } from "./app.ts";
import { containerOwner } from "./isolation.ts";
import { readPublicOrigins } from "./request-source.ts";
import { ServerStartRefused } from "./server-start-refused.ts";
import { createServerWork } from "./server-work.ts";
import {
  closeStarted,
  defaultShutdownDeadlineMs,
  reportFailedStep,
  type ClosingPlace,
} from "./shutdown.ts";
import { onStopRequest } from "./stop-request.ts";

/** 이 프로그램의 시한을 모두 재는 시계. 여기서만 고르고 나머지는 받는다. */
const clock = realClock;
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../.."
);
const env = process.env;
const productHome = path.resolve(
  env.BABOJUBOT_HOME ?? path.join(repoRoot, ".babojubot")
);
const shutdownDeadlineMs = readShutdownDeadline(
  env.BABOJUBOT_SHUTDOWN_TIMEOUT_MS
);
const publicOrigins = readPublicOrigins(env.BABOJUBOT_PUBLIC_ORIGINS);
// 종료 시한이 짧으면 남은 일을 기다리는 시간도 줄여, DB를 닫을 시간을 남긴다.
const lateWork = createLateWork({
  clock,
  limitMs: Math.min(lateWorkLimitMs, shutdownDeadlineMs / 3),
});
const containerSettings: ContainerSettings = {
  lateWork,
  docker: [env.BABOJUBOT_DOCKER_COMMAND || "docker"],
  image: env.BABOJUBOT_CONTAINER_IMAGE || "babojubot-runner",
  // 연결이 없는 격리 안전 확인의 폴더도 다음 시작이 거두게 제품 폴더에 적는다.
  relay: createRelayHub({
    clock,
    recordHome: path.join(productHome, "providers", "isolation-probe"),
  }),
  destinations: z
    .array(destinationSchema)
    .parse(JSON.parse(env.BABOJUBOT_MODEL_DESTINATIONS || "[]")),
  // 같은 Docker를 쓰는 다른 제품 폴더의 컨테이너는 건드리지 않는다.
  owner: containerOwner(productHome),
};
// Real connections are opt-in. `claude:work`처럼 쓰면 같은 프로그램의 다른 계정 연결이 된다.
const enabled = (env.BABOJUBOT_PROVIDERS ?? "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);
const realProviders = [...new Set(enabled)].map((name) =>
  createConnection(name, {
    dataDir: productHome,
    container: containerSettings,
    clock,
    now: () => new Date(),
  })
);

async function openConfiguredDatabase(): Promise<{
  handle: DatabaseHandle;
  label: string;
}> {
  if (env.DATABASE_URL)
    return {
      handle: await openDatabase({ url: env.DATABASE_URL }),
      label: "external Postgres",
    };
  if (env.BABOJUBOT_EPHEMERAL_DB === "1")
    return {
      handle: await openEphemeralDatabase(clock),
      label: "ephemeral embedded Postgres",
    };
  const dataDir = path.join(productHome, "postgres");
  const configuredPort = Number(env.EMBEDDED_POSTGRES_PORT ?? 54329);
  return {
    handle: await openDatabase({
      embedded: {
        dataDir,
        port: configuredPort === 0 ? undefined : configuredPort,
        persistent: true,
      },
      clock,
    }),
    label: `embedded Postgres ${dataDir}`,
  };
}

const fakeProviderSettingsSchema = z.record(
  providerIdSchema,
  z.strictObject({
    capabilities: providerCapabilitiesSchema.partial().optional(),
    readiness: providerReadinessCheckSchema.optional(),
    usage: usageSchema.optional(),
    steerOutcome: z.enum(steerOutcomes).optional(),
    loginCommand: z.string().nullable().optional(),
  })
);
const fakeProviderSettings = fakeProviderSettingsSchema.parse(
  JSON.parse(env.BABOJUBOT_FAKE_PROVIDER_SETTINGS || "{}")
);

// 요청이 여러 번 와도 정리는 한 번이다. 시작하는 동안 온 요청은 시작을 마친 뒤 같은 순서로 정리한다(서버는 띄우지 않는다).
// 정리가 시한 안에 끝나지 않으면 1로 끝낸다.
let stopping: Promise<never> | undefined;
onStopRequest(process, (reason) => {
  stopping ??= shutdown(reason);
});

const startup = start();
const { server, label } = await startup.catch((error: unknown) => {
  // 멈추는 중이면 시작의 실패는 shutdown이 원인 코드로 알리고 끝낸다. 여기서 던지면 그 문구가 그대로 나간다.
  if (stopping) return stopping;
  throw error;
});
if (server)
  process.stdout.write(
    `BaboJUBot server on ${server.url} (${label}, product folder ${productHome})\n`
  );

async function start() {
  const database = await openConfiguredDatabase();
  if (stopping) return { ...database, server: undefined };
  try {
    const running = await startServer({
      db: database.handle.db,
      work: createServerWork({ clock }),
      lateWork,
      clock,
      server: http.createServer(),
      dataDir: productHome,
      port: Number(env.PORT ?? 3100),
      host: env.HOST ?? "127.0.0.1",
      publicOrigins,
      // 컨테이너에서 이 컴퓨터의 DB 포트에 닿지 않는지도 안전 확인에서 본다.
      isolation: {
        docker: createDockerEnvironment(containerSettings, clock),
        protectedPorts: [Number(new URL(database.handle.url).port) || 5432],
      },
      providers: [
        ...createFakeProviders(
          Math.max(1, Number(env.BABOJUBOT_FAKE_PROVIDERS ?? 1) || 1),
          { settings: fakeProviderSettings }
        ),
        ...realProviders,
      ],
      webDistDir: path.join(repoRoot, "apps/web/dist"),
    });
    return { ...database, server: running };
  } catch (error) {
    await database.handle
      .close()
      .catch((closeError: unknown) =>
        diagnostic(
          "error",
          "server.close-after-start-failed",
          "closing the database after a failed start failed",
          { cause: closeError }
        )
      );
    throw error;
  }
}

async function shutdown(reason: string): Promise<never> {
  let closing: (() => ClosingPlace) | undefined;
  const endLate = async () => {
    diagnostic(
      "error",
      "server.shutdown-timeout",
      "the shutdown did not finish in time",
      {
        fields: {
          reason,
          deadlineMs: shutdownDeadlineMs,
          closing: closing?.(),
        },
      }
    );
    process.exit(await afterOutput(1, { urgent: clock }));
  };
  // 프로세스를 붙든다: 닫기가 손잡이 없이 멈춰도 진단 없이 0으로 끝나지 않는다.
  clock.setTimeout(() => void endLate(), shutdownDeadlineMs);
  const ok = await closeStarted(
    startup,
    clock,
    // 진단에는 오류 문구 대신 원인 코드를 남긴다. 문구에는 바깥 출력(내장 Postgres가 시작 전에 끝나면 그 로그 끝)이 섞인다.
    (step, error) => {
      if (error instanceof FailedStartCleanup) {
        reportFailedStep(step, error.cause);
        diagnostic(
          "error",
          "server.stop-after-start-failed",
          "stopping after a failed start failed",
          { cause: error.stopFailure }
        );
        return;
      }
      reportFailedStep(step, error);
    },
    (where) => (closing = where)
  );
  process.exit(await afterOutput(ok ? 0 : 1));
}

/** Node 타이머는 1ms 미만이나 2147483647ms 초과를 1ms로 바꾸므로 그 범위의 정수만 받는다. */
function readShutdownDeadline(value: string | undefined): number {
  if (value === undefined || value === "") return defaultShutdownDeadlineMs;
  const ms = Number(value);
  if (!Number.isInteger(ms) || ms < 1 || ms > 2_147_483_647)
    throw new ServerStartRefused({ code: "SHUTDOWN_DEADLINE_INVALID", value });
  return ms;
}
