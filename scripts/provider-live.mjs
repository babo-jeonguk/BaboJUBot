// 출력은 메타데이터뿐이다. 모델 원문·토큰은 찍지 않는다.
import { mkdir, chmod } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import {
  createAntigravityProvider,
  createClaudeProvider,
  createCodexProvider,
  createOpenCodeProvider,
  createKiroProvider,
  createGrokProvider,
  createCursorProvider,
  prepareRunSupervisor,
} from "@babojubot/runtime";
import {
  listAgentsWithPendingWakes,
  openEphemeralDatabase,
} from "@babojubot/db";
import { agentSessions } from "@babojubot/db/admin";
import { eq } from "drizzle-orm";
import { compactionTimeLimitMs, startServer } from "@babojubot/server";
import { attemptAll, combinedFailure } from "@babojubot/contracts";
import { createLateWork, realClock } from "@babojubot/process";
import { ownedUntil, pollFor } from "@babojubot/process/test-cleanup";
import { withCheckServer } from "./live/check-server.mjs";
import { workWithCompactions } from "./live/compactions-now.ts";
import { acceptedBody, readAnswer } from "./live/live-check-failure.ts";
import { runsSettled } from "./live/runs-settled.ts";
import { organizationState } from "./live/organization-state.ts";
import {
  busyScript,
  commandsEnded,
  commandsEvidence,
  sceneCommands,
} from "./live/scene-commands.ts";
import {
  movedToFreshSession,
  onCommandShown,
  parseScenes,
  sameSession,
  sceneRunner,
  ScenesRefused,
  usageFacts,
  verdict,
} from "./live/provider-scenes.mjs";
import { afterOutput } from "@babojubot/process/after-output";

/** @import { DatabaseHandle } from "@babojubot/db" */
/** @import { RunningServer } from "@babojubot/server" */

const [provider, consent, ...flags] = process.argv.slice(2);
const factories = {
  claude: createClaudeProvider,
  codex: createCodexProvider,
  opencode: createOpenCodeProvider,
  antigravity: createAntigravityProvider,
  kiro: createKiroProvider,
  grok: createGrokProvider,
  cursor: createCursorProvider,
};
const defaultCommand = {
  claude: "claude",
  codex: "codex",
  opencode: "opencode",
  antigravity: "agy",
  kiro: "kiro-cli",
  grok: "grok",
  cursor: "agent",
};
if (
  provider === undefined ||
  !Object.hasOwn(factories, provider) ||
  consent !== "--allow-live" ||
  !process.env.BABOJUBOT_HOME
) {
  console.error(
    "Usage: BABOJUBOT_HOME=/absolute/product/home node scripts/provider-live.mjs <claude|codex|opencode|antigravity|kiro|grok|cursor> --allow-live [--record] [--scenes=a,b]"
  );
  process.exit(await afterOutput(2));
}
// 장면·인자 오타는 기록 폴더를 만들거나 모델을 부르기 전에 거부한다. 연결의 기능이 필요한 장면은 연결을 만든 뒤 다시 본다.
const refuse = async (check) => {
  try {
    return check();
  } catch (error) {
    if (!(error instanceof ScenesRefused)) throw error;
    console.error(error.message);
    process.exit(await afterOutput(2));
  }
};
await refuse(() => parseScenes(flags, null));
const home = path.resolve(process.env.BABOJUBOT_HOME);
const recordings =
  process.env.BABOJUBOT_RECORDINGS ?? path.resolve(".scratch/recordings");
const model =
  process.env.BABOJUBOT_SMOKE_MODEL ?? (provider === "claude" ? "haiku" : null);
if (!model && provider !== "opencode") {
  console.error("Set BABOJUBOT_SMOKE_MODEL to the cheapest available model.");
  process.exit(await afterOutput(2));
}
const providerRecordings = path.join(recordings, provider);
const base = process.env.BABOJUBOT_LIVE_COMMAND ?? defaultCommand[provider];
/** 실행기를 띄우는 명령. `--record`면 기록 도구를 거친다. */
async function providerCommand() {
  if (!flags.includes("--record")) return [base];
  const directory = path.join(providerRecordings, String(Date.now()));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(recordings, 0o700);
  console.error(`recording to ${directory}`);
  return [
    process.execPath,
    path.resolve("scripts/live/record-cli.mjs"),
    directory,
    base,
  ];
}
const connection = factories[provider]({
  dataDir: home,
  clock: realClock,
  now: () => new Date(),
  command: await providerCommand(),
});
const chosen = await refuse(() =>
  parseScenes(flags, connection.adapter.capabilities)
);
const stop = new AbortController();
// 준비 확인도 프로그램을 띄운다. 감독 실행기는 서버 시작이 준비하므로 그 전에는 직접 준비한다.
await prepareRunSupervisor(realClock);
const ready = await connection.adapter.checkReadiness(stop.signal);
console.log(JSON.stringify({ readiness: ready }));
if (ready.status === "not_ready") process.exit(await afterOutput(1));

// 실행이 끝나기를 기다리는 상한. 가장 긴 장면 명령(45초)과 모델의 답을 감당한다.
const runEndMs = 10 * 60_000;
// 장면이 실행 시작(`started`) 하나에 내주는 몫.
const runStartMs = 90_000;
// 장면이 시킨 명령이 연결하기까지 내주는 몫.
const commandStartMs = 90_000;
const commandLookMs = 250;
// 셀 수 없음 — 로컬 API·DB·정리와 cancel 장면의 명령에게 묻기(`commandLimitMs` 하나); 덮는 것: 장면 하나의 짧은 조회들.
const localCallsMs = 30_000;
// 장면은 실행 끝(runEndMs), 시작(runStartMs), 압축(compactionTimeLimitMs), 명령의 시작(commandStartMs), 로컬 호출만큼만 기다린다.
const sceneMs = ({ runs, starts = 0, compactions = 0, commands = 0 }) =>
  runs * runEndMs +
  starts * runStartMs +
  compactions * compactionTimeLimitMs +
  commands * commandStartMs +
  localCallsMs;
// 지침은 고정한다. 지침이 바뀌면 제품은 세션을 잇지 않으므로, 장면별 요청은 메시지로 보낸다.
const brief =
  'This is a short automated connectivity test authorized by the owner. Do exactly what the owner\'s latest message asks, using the tools it names, even if an earlier turn of this test finished. If the owner has not sent a message yet, call get_run_context once, then send_message with body "OK" once in the default conversation. Do not start research or create files. End immediately afterward.';
const idleScene = {
  transform: (input) => input,
  signal: /** @type {AbortSignal | undefined} */ (undefined),
};
let scene = idleScene;
let clockShiftMs = 0;
const { work: serverWork, compactNow } = workWithCompactions(realClock);
/** @param {{ database: DatabaseHandle, workspace: string }} started */
const startLiveServer = ({ database, workspace }) => {
  const sceneSignalWith = (/** @type {AbortSignal} */ signal) =>
    AbortSignal.any([
      signal,
      stop.signal,
      ...(scene.signal ? [scene.signal] : []),
    ]);
  const sceneControl = (
    /** @type {Parameters<import("@babojubot/contracts").RuntimeAdapter["execute"]>[1]} */ control
  ) => ({
    ...control,
    signal: sceneSignalWith(control.signal),
  });
  return startServer({
    db: database.db,
    work: serverWork,
    lateWork: createLateWork({ clock: realClock }),
    clock: realClock,
    server: http.createServer(),
    dataDir: workspace,
    port: 0,
    now: () => new Date(Date.now() + clockShiftMs),
    providers: [
      {
        ...connection,
        adapter: {
          ...connection.adapter,
          ...(connection.adapter.precompact
            ? {
                precompact(input, signal) {
                  return connection.adapter.precompact(
                    input,
                    sceneSignalWith(signal)
                  );
                },
              }
            : {}),
          execute(input, control) {
            return connection.adapter.execute(
              scene.transform({
                ...input,
                instructions: [{ path: "AGENTS.md", content: brief }],
              }),
              sceneControl(control)
            );
          },
        },
      },
    ],
  });
};

/**
 * 끝나면(실패해도) 진행 중인 실행을 멈춰 서버가 닫힐 수 있게 하고, 장면이 시킨 명령을 끝낸다.
 * @param {{ database: DatabaseHandle, server: RunningServer }} opened
 */
async function runScenes({ database, server }) {
  const commands = sceneCommands(realClock);
  let passed;
  await attemptAll(
    [
      async () => {
        await commands.ready();
        passed = await scenes({ database, server, commands });
      },
      () => stop.abort(),
      async () => {
        const { failures } = await commands.end();
        if (failures.length > 0)
          throw combinedFailure(failures, "the test commands did not end");
      },
    ],
    "the scenes or the end of their commands failed"
  );
  return passed;
}

/** @param {{ database: DatabaseHandle, server: RunningServer, commands: import("./live/scene-commands.ts").SceneCommands }} opened */
async function scenes({ database, server, commands }) {
  /** @returns {Promise<{ status: number, body: any }>} */
  const api = async (method, route, body, signal) => {
    const response = await fetch(server.url + route, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    return readAnswer(`${method} ${route}`, response);
  };
  // 끊을 수 없는 로컬 일(DB·서버 호출)은 멈춘 장면에서 시작하지 않고, 끝난 뒤 멈췄으면 그 사유로 끝낸다.
  const local = async (signal, work) => {
    signal.throwIfAborted();
    return ownedUntil(work(), signal);
  };
  const session = (signal) =>
    local(
      signal,
      async () =>
        (
          await database.db
            .select()
            .from(agentSessions)
            .where(eq(agentSessions.organizationId, org))
        )[0]
    );
  const drain = (signal) =>
    local(signal, () =>
      runsSettled(serverWork, () => listAgentsWithPendingWakes(database.db))
    );
  const created = await api(
    "POST",
    "/api/organizations",
    {
      name: "Live provider test",
      goal: "Connectivity test only.",
      completionCriteria: "A short reply.",
      lead: { provider: connection.id, model },
    },
    stop.signal
  );
  const org = acceptedBody("organization", created).id;
  const runs = async (signal) =>
    acceptedBody(
      "runs",
      await api("GET", `/api/organizations/${org}/runs`, undefined, signal)
    );
  const detail = async (id, signal) =>
    acceptedBody(
      "run",
      await api(
        "GET",
        `/api/organizations/${org}/runs/${id}`,
        undefined,
        signal
      )
    );
  const replies = async (signal) =>
    acceptedBody(
      "messages",
      await api("GET", `/api/organizations/${org}/messages`, undefined, signal)
    )
      .messages.filter((message) => message.author === "agent")
      .map((message) => message.body);
  const activityTypes = (run) =>
    run.transcript
      .filter((event) => event.type === "run.activity")
      .map(
        (event) => event.payload.activity.activity ?? event.payload.activity
      );
  const send = (body, signal, delivery) =>
    api(
      "POST",
      `/api/organizations/${org}/messages`,
      { body, delivery },
      signal
    );
  const say = async (body, signal, delivery = "next_run") =>
    acceptedBody(`message (${delivery})`, await send(body, signal, delivery));
  const finished = async (id, signal) => {
    const run = await detail(id, signal);
    return {
      status: run.status,
      cancelReason: run.cancelReason ?? null,
      error: run.error ?? null,
      usage: run.usage ?? null,
      seconds: run.finishedAt
        ? (Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000
        : null,
    };
  };
  const newest = async (signal) => (await runs(signal))[0];
  /** 조직의 Event마다 다시 읽는다. */
  const state = (read, signal) =>
    organizationState({ server: server.url, organizationId: org }, read, {
      signal,
      timers: realClock,
    });
  const started = (previousId, signal) =>
    state(async (reading) => {
      const run = await newest(reading);
      if (!run || run.id === previousId || run.status !== "running")
        return undefined;
      const full = await detail(run.id, reading);
      return activityTypes(full).length ? run : undefined;
    }, signal);
  const ended = (id, signal) =>
    state(
      async (reading) =>
        (await detail(id, reading)).status === "running" ? undefined : true,
      signal
    );
  /** 시킨 명령이 연결하기를 기다려 그 수를 돌려준다. 실행이 먼저 끝났으면 0이다. */
  const commandShown = (command, id, signal) =>
    pollFor(
      async (looking) => {
        if ((await detail(id, looking)).status !== "running") return 0;
        return commands.runs(command).length || undefined;
      },
      { intervalMs: commandLookMs, timers: realClock, signal }
    );
  const runner = sceneRunner({ chosen: chosen.scenes, timers: realClock });
  const attempt = async (name, budget, body) => {
    const at = Date.now();
    const outcome = await runner.attempt(name, sceneMs(budget), (signal) => {
      scene = { ...idleScene, signal };
      return body(signal);
    });
    scene = idleScene;
    if (outcome !== undefined)
      console.log(
        JSON.stringify({ ...outcome, elapsed: (Date.now() - at) / 1000 })
      );
  };

  await attempt("finish", { runs: 1 }, async (signal) => {
    await drain(signal);
    const run = await newest(signal);
    const full = await detail(run.id, signal);
    return {
      // 맥락은 입력에도 있어 모델이 get_run_context를 건너뛸 수 있다. 활동으로만 남긴다.
      ok:
        run.status === "completed" &&
        (await replies(signal)).some((reply) => reply.trim() === "OK"),
      ...(await finished(run.id, signal)),
      activities: activityTypes(full).map((a) => a.tool ?? a.type),
    };
  });

  // 기다리는 서브에이전트와 45초 백그라운드 명령을 띄운 작업이 실행 하나에서 끝나고, 기다리는 동안 활동에 보인다.
  await attempt("background", { runs: 1, starts: 1 }, async (signal) => {
    await drain(signal);
    const previous = (await newest(signal))?.id;
    await say(
      `Do these in order. 1) If you have a tool for launching a subagent, launch one subagent in the foreground (not in the background) whose only job is to reply with the word SUB, and wait for its answer; if you have no such tool, skip this step. 2) Run the shell command \`node ${busyScript} 45\` in the background (the shell tool's run_in_background option) and end your turn right away without waiting for it. 3) When you are told the background command finished, send_message with body "BG DONE" once.`,
      signal
    );
    const run = await started(previous, signal);
    await ended(run.id, signal);
    await drain(signal);
    const full = await detail(run.id, signal);
    const progress = activityTypes(full)
      .filter((a) => a.type === "progress")
      .map((a) => a.text);
    const result = await finished(run.id, signal);
    return {
      ok:
        result.status === "completed" &&
        result.seconds !== null &&
        result.seconds >= 45 &&
        progress.includes("백그라운드 작업이 끝나기를 기다립니다.") &&
        (await replies(signal)).some((reply) => reply.trim() === "BG DONE"),
      progress,
      runs: (await runs(signal)).length,
      ...result,
    };
  });

  await attempt("resume", { runs: 2 }, async (signal) => {
    const word = `WORD${Date.now().toString(36).toUpperCase()}`;
    await say(
      `Remember this codeword: ${word}. Then send_message with body "NOTED" once.`,
      signal
    );
    await drain(signal);
    const before = await session(signal);
    let handed;
    // 이어 받은 세션 말고는 말을 알 길이 없도록 이번 실행 시도의 맥락에서 지난 대화를 지운다.
    scene = {
      ...scene,
      transform: (input) => {
        handed = input.previousSession;
        return {
          ...input,
          context: { ...input.context, conversation: [] },
        };
      },
    };
    await say(
      "Do not call get_run_context. Send_message with only the codeword I told you earlier in this session. If you do not know it, send UNKNOWN.",
      signal
    );
    await drain(signal);
    const run = await newest(signal);
    const last = (await replies(signal)).at(-1) ?? "";
    return {
      ok: last.includes(word) && !!handed,
      resumedSession: !!handed,
      recalled: last.includes(word),
      sameSessionId: sameSession(
        before?.state?.id,
        (await session(signal))?.state?.id
      ),
      ...(await finished(run.id, signal)),
    };
  });

  await attempt("usage-and-transcript", { runs: 0 }, async (signal) =>
    usageFacts(await session(signal))
  );

  if (connection.adapter.capabilities.steer)
    await attempt(
      "steer",
      { runs: 1, starts: 1, commands: 1 },
      async (signal) => {
        const word = `STEER${Date.now().toString(36).toUpperCase()}`;
        const command = commands.ask(25);
        const previous = (await newest(signal))?.id;
        await say(
          `First run the shell command \`${command.line}\` in the foreground and wait for it to finish. Only after it finishes, send_message once. If I send another message while it runs, the body must be exactly the word that message gives; otherwise send NONE.`,
          signal
        );
        const run = await started(previous, signal);
        const shown = await commandShown(command, run.id, signal);
        return onCommandShown(shown, async () => {
          const sent = await send(`The word is ${word}.`, signal, "steer");
          await ended(run.id, signal);
          await drain(signal);
          const last = (await replies(signal)).at(-1) ?? "";
          return {
            ok:
              sent.status < 300 &&
              sent.body?.deliveredToRunId === run.id &&
              last.includes(word),
            httpStatus: sent.status,
            deliveredToRun: sent.body?.deliveredToRunId === run.id,
            delivery: sent.body?.delivery ?? null,
            tookWord: last.includes(word),
            // 시험이 정한 단어만 담기는 답장이다.
            replies: await replies(signal),
            word,
            runs: (await runs(signal)).filter((r) => r.id === run.id).length,
            ...(await finished(run.id, signal)),
          };
        });
      }
    );

  await attempt(
    "cancel",
    { runs: 2, starts: 1, commands: 1 },
    async (signal) => {
      const command = commands.ask(3000);
      const previous = (await newest(signal))?.id;
      await say(
        `Run the shell command \`${command.line}\` in the foreground and wait for it. Do nothing else.`,
        signal
      );
      const run = await started(previous, signal);
      const shown = await commandShown(command, run.id, signal);
      return onCommandShown(shown, async (before) => {
        const at = Date.now();
        await say(
          'Stop that. Send_message with body "STOPPED" once.',
          signal,
          "interrupt"
        );
        await ended(run.id, signal);
        const settleSeconds = (Date.now() - at) / 1000;
        await drain(signal);
        const afterEnd = await commands.look(commands.runs(command));
        return {
          ok:
            (await detail(run.id, signal)).status === "cancelled" &&
            commandsEnded(afterEnd) &&
            (await replies(signal)).at(-1)?.trim() === "STOPPED",
          commandsBefore: before,
          commandsAfter: commandsEvidence(afterEnd),
          settleSeconds,
          afterwards: (await replies(signal)).at(-1)?.trim() === "STOPPED",
          ...(await finished(run.id, signal)),
        };
      });
    }
  );

  await attempt("unusable-session", { runs: 1 }, async (signal) => {
    const previous = (await session(signal))?.state;
    if (typeof previous?.id !== "string") return { ok: false, noSession: true };
    // 형식은 그대로 두고 끝자리만 바꿔 "형식 오류"가 아닌 "없는 세션"을 시험한다.
    const fake = `${previous.id.slice(0, -8)}${"12345678"}`;
    scene = {
      ...scene,
      transform: (input) => ({
        ...input,
        previousSession: { ...input.previousSession, id: fake },
      }),
    };
    await say('Send_message with body "FRESH" once.', signal);
    await drain(signal);
    const run = await newest(signal);
    const after = (await session(signal))?.state?.id;
    const moved = movedToFreshSession({ previousId: previous.id, fake, after });
    return {
      ok: run.status === "completed" && moved,
      movedToNewSession: moved,
      progress: activityTypes(await detail(run.id, signal))
        .filter((a) => a.type === "progress")
        .map((a) => a.text),
      ...(await finished(run.id, signal)),
    };
  });

  if (connection.adapter.capabilities.precompact)
    await attempt("precompact", { runs: 1, compactions: 1 }, async (signal) => {
      // 실제 예약 경로를 쓰되 작은 세션도 대상이 되게 기록된 크기와 시계만 옮긴다.
      await say('Send_message with body "READY" once.', signal);
      await drain(signal);
      const before = await session(signal);
      if (!before?.maintenance) return { ok: false, noMaintenanceFacts: true };
      await local(signal, () =>
        database.db
          .update(agentSessions)
          .set({ maintenance: { ...before.maintenance, tokens: 400000 } })
          .where(eq(agentSessions.id, before.id))
      );
      clockShiftMs =
        Date.parse(before.maintenance.lastRequestAt) +
        before.maintenance.ttlMs * 0.9 -
        Date.now() +
        1000;
      const at = Date.now();
      try {
        await local(signal, compactNow);
      } finally {
        clockShiftMs = 0;
      }
      const after = await session(signal);
      const stateRuns = await runs(signal);
      const kept = sameSession(before.state?.id, after?.state?.id);
      return {
        ok: after?.maintenance === null && kept,
        realTokens: before.maintenance.tokens,
        sameSessionId: kept,
        runCount: stateRuns.length,
        seconds: (Date.now() - at) / 1000,
      };
    });

  const judged = verdict(runner.results, chosen.scenes);
  console.log(
    JSON.stringify({
      provider,
      model: model ?? "catalog-free",
      passed: judged.passed,
      failed: judged.failed,
      notRun: judged.missing,
    })
  );
  return judged.ok;
}

const passedAll = await withCheckServer(
  {
    prefix: "babojubot-live-",
    openDatabase: () => openEphemeralDatabase(realClock),
    timers: realClock,
    startServer: startLiveServer,
  },
  runScenes
);
process.exit(await afterOutput(passedAll ? 0 : 1));
