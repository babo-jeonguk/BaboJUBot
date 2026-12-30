import { createLateWork, realClock } from "@babojubot/process";
import http from "node:http";
import path from "node:path";
import {
  createClaudeProvider,
  createCodexProvider,
  createOpenCodeProvider,
  createAntigravityProvider,
  createKiroProvider,
  createGrokProvider,
  createCursorProvider,
  prepareRunSupervisor,
} from "@babojubot/runtime";
import {
  conversationPageSchema,
  organizationDetailSchema,
  runDetailSchema,
  runSummaryListSchema,
} from "@babojubot/contracts";
import {
  listAgentsWithPendingWakes,
  openEphemeralDatabase,
} from "@babojubot/db";
import { createServerWork, startServer } from "@babojubot/server";
import { withCheckServer } from "./live/check-server.mjs";
import {
  LiveCheckFailure,
  acceptedBody,
  readAnswer,
} from "./live/live-check-failure.ts";
import { runsSettled } from "./live/runs-settled.ts";
import { afterOutput } from "@babojubot/process/after-output";

/** @import { DatabaseHandle } from "@babojubot/db" */
/** @import { RunningServer } from "@babojubot/server" */
const [provider, consent] = process.argv.slice(2);
const factories = {
  claude: createClaudeProvider,
  codex: createCodexProvider,
  opencode: createOpenCodeProvider,
  antigravity: createAntigravityProvider,
  kiro: createKiroProvider,
  grok: createGrokProvider,
  cursor: createCursorProvider,
};
if (
  provider === undefined ||
  !Object.hasOwn(factories, provider) ||
  consent !== "--allow-live" ||
  !process.env.BABOJUBOT_HOME
) {
  console.error(
    "Usage: BABOJUBOT_HOME=/absolute/product/home node scripts/provider-smoke.mjs <claude|codex|opencode|antigravity|kiro|grok|cursor> --allow-live"
  );
  console.error(
    "Requires product login and explicit permission to use subscription/model quota."
  );
  process.exit(await afterOutput(2));
}
const model =
  process.env.BABOJUBOT_SMOKE_MODEL ?? (provider === "claude" ? "haiku" : null);
if (!model && provider !== "opencode") {
  console.error(
    "Set BABOJUBOT_SMOKE_MODEL to the cheapest model available to your product account after checking its current catalog/pricing."
  );
  process.exit(await afterOutput(2));
}
const connection = factories[provider]({
  dataDir: path.resolve(process.env.BABOJUBOT_HOME),
  clock: realClock,
  now: () => new Date(),
});
const controller = new AbortController();
// 준비 확인도 프로그램을 띄운다. 감독 실행기는 서버 시작이 준비하므로 그 전에는 직접 준비한다.
await prepareRunSupervisor(realClock);
const ready = await connection.adapter.checkReadiness(controller.signal);
console.log("readiness:", ready);
if (ready.status === "not_ready") process.exit(await afterOutput(1));
const work = createServerWork({ clock: realClock });
/** @param {{ database: DatabaseHandle, workspace: string }} started */
const startSmokeServer = ({ database, workspace }) =>
  startServer({
    db: database.db,
    work,
    lateWork: createLateWork({ clock: realClock }),
    clock: realClock,
    server: http.createServer(),
    dataDir: workspace,
    port: 0,
    providers: [
      {
        ...connection,
        adapter: {
          ...connection.adapter,
          execute(input, control) {
            return connection.adapter.execute(
              {
                ...input,
                instructions: [
                  {
                    path: "AGENTS.md",
                    content:
                      'This is a short connectivity test. Call get_run_context once, then send_message with body "OK" once in the default owner conversation. Do not call other tools, start research, or create files. End immediately afterward.',
                  },
                ],
              },
              {
                ...control,
                signal: AbortSignal.any([control.signal, controller.signal]),
              }
            );
          },
        },
      },
    ],
  });

/**
 * 끝나면(실패해도) 진행 중인 실행을 멈춰 서버가 닫힐 수 있게 한다.
 * @param {{ database: DatabaseHandle, server: RunningServer }} opened
 */
async function smoke({ database, server }) {
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    await check(database, server);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

const readMs = 10_000;

/** @param {DatabaseHandle} database @param {RunningServer} server */
async function check(database, server) {
  /** @param {string} what @param {string} route @param {RequestInit} init */
  const ask = async (what, route, init) => {
    const response = await fetch(server.url + route, init);
    return acceptedBody(
      what,
      await readAnswer(`${init.method ?? "GET"} ${route}`, response)
    );
  };
  // 실행이 60초에서 멈춰도 그 결과는 읽어 낸다. 그래서 읽기의 상한은 실행의 신호와 따로다.
  const read = (what, route) =>
    ask(what, route, { signal: AbortSignal.timeout(readMs) });
  const organization = organizationDetailSchema.parse(
    await ask("organization", "/api/organizations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Provider smoke",
        goal: "Call get_run_context and reply OK once.",
        completionCriteria: "One context tool call and one short owner reply.",
        lead: { provider: connection.id, model },
      }),
      signal: controller.signal,
    })
  );
  const base = `/api/organizations/${organization.id}`;
  await runsSettled(work, () => listAgentsWithPendingWakes(database.db));
  const runs = runSummaryListSchema.parse(await read("runs", `${base}/runs`));
  const conversation = conversationPageSchema.parse(
    await read("messages", `${base}/messages`)
  );
  const run = runs[0];
  if (!run) throw new LiveCheckFailure({ code: "NO_RUN" });
  const detail = runDetailSchema.parse(
    await read("run", `${base}/runs/${run.id}`)
  );
  const reply = conversation.messages.some(
    (message) => message.author === "agent" && message.body.trim() === "OK"
  );
  const contextCalled = detail.transcript.some(
    (event) =>
      event.type === "run.activity" &&
      event.payload.activity.activity?.type === "org_tool" &&
      event.payload.activity.activity.tool === "get_run_context"
  );
  // Print metadata only. Product events retain the tool activity; no raw model output or token is captured.
  console.log(
    JSON.stringify(
      {
        provider,
        model: model ?? "catalog-free",
        status: run.status,
        oneLineReply: reply,
        contextCalled,
        usage: detail.usage ?? null,
      },
      null,
      2
    )
  );
  process.exitCode = succeeded(run.status) && reply && contextCalled ? 0 : 1;
}

/** @param {import("@babojubot/contracts").RunStatus} status */
function succeeded(status) {
  switch (status) {
    case "completed":
      return true;
    case "running":
    case "cancelled":
    case "failed":
    case "server_restart":
      return false;
  }
}

await withCheckServer(
  {
    prefix: "babojubot-smoke-",
    openDatabase: () => openEphemeralDatabase(realClock),
    timers: realClock,
    startServer: startSmokeServer,
  },
  smoke
);
