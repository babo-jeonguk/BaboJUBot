// 장면은 제품 불변 조건만 검사(check)로 판정하고, 모델이 지시를 따랐는지는 관찰값으로만 남긴다. 장면은 사용자 API·조직 도구
// HTTP·이 홈의 DB만 읽는다.
import { readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { realClock } from "@babojubot/process";
import { boundedBy, pollFor } from "@babojubot/process/test-cleanup";
import { hasErrorCode, orIfMissing } from "@babojubot/contracts";
import { limits, maxOverlap } from "./chaos-budget.mjs";
import {
  acceptedBody,
  readAnswer,
  unexpectedStatus,
} from "./live-check-failure.ts";
import { organizationState } from "./organization-state.ts";
import { commandsEnded, commandsEvidence } from "./scene-commands.ts";

/** 모델이 지시를 따르지 않거나 예산·시간이 모자라 불변 조건을 확인하지 못했다. `code`는 그 까닭, `what`은 기다린 것이다. */
export class NotRun extends Error {
  /** @type {string} */
  name = "NotRun";
  /**
   * @param {string} message
   * @param {{ code: string, what?: string | null }} detail
   */
  constructor(message, { code, what = null }) {
    super(message);
    this.code = code;
    this.what = what;
  }
}
class WaitTimeout extends NotRun {
  name = "WaitTimeout";
  /** @param {string} what */
  constructor(what) {
    super(`${what}: 제한 시간 안에 관찰하지 못함`, {
      code: "WAIT_TIMEOUT",
      what,
    });
  }
}
/** 제품이 지켜야 할 일(`what`)이 오지 않았다. */
export class ProductInvariantBroken extends Error {
  name = "ProductInvariantBroken";
  code = "PRODUCT_INVARIANT_BROKEN";
  /** @param {string} what */
  constructor(what) {
    super(`불변 조건 위반: ${what}`);
    this.what = what;
  }
}
/** 기다린 일이 오지 않은 것만 `fallback`으로 바꾼다. 중단·예산 소진은 그대로 던진다. */
const unlessTimeout = (fallback) => (error) => {
  if (error instanceof WaitTimeout) return fallback;
  throw error;
};

/** 시험용 지침. 지침이 바뀌면 제품은 세션을 잇지 않으므로 고정하고, 장면별 요청은 메시지로 보낸다. */
export const brief =
  'This is a short automated reliability test authorized by the owner. Do exactly what the owner\'s latest message asks, using the tools it names, even if an earlier turn of this test finished. When a message asks you to run a shell command, run it exactly as written in the foreground and wait for it. If the owner has not sent a message yet, send_message with body "OK" once. Do not start research or create files. End your turn as soon as the request is done.';

/** 미실행으로 적는 검사에 이유가 없다. */
export class CheckWithoutReason extends Error {
  name = "CheckWithoutReason";
  code = "NOT_RUN_REASON_REQUIRED";
  /** @param {string} checkName */
  constructor(checkName) {
    super(`check ${checkName}: not run needs a reason`);
    this.check = checkName;
  }
}

/**
 * @param {string} name
 * @param {boolean | null} ok
 * @param {{ reason?: string | null, source?: string }} [details]
 */
export function check(name, ok, { reason = null, source = "live" } = {}) {
  if (ok === null && !reason) throw new CheckWithoutReason(name);
  return {
    name,
    outcome: ok === null ? "not_run" : ok ? "passed" : "failed",
    reason,
    source,
  };
}

export function sceneOutcome(checks) {
  if (checks.some((c) => c.outcome === "failed")) return "failed";
  if (checks.length && checks.every((c) => c.outcome === "passed"))
    return "passed";
  if (checks.every((c) => c.outcome === "not_run")) return "not_run";
  return "partial";
}

export function judgeRestart({ events, oldRunId, oldWakeIds, source }) {
  const restartEnds = events.filter(
    (e) =>
      e.type === "run.finished" && e.payload.stopReason === "server_restart"
  );
  const oldEnd = restartEnds.filter((e) => e.payload.runId === oldRunId);
  const requeued = oldEnd[0]?.payload.requeuedWakeIds ?? [];
  const receivers = events.filter(
    (e) =>
      e.type === "run.started" &&
      e.payload.runId !== oldRunId &&
      e.payload.wakeIds.some((id) => oldWakeIds.includes(id))
  );
  return {
    checks: [
      check(
        "old_run_ended_once_by_server_restart",
        restartEnds.length === 1 && oldEnd.length === 1,
        { source }
      ),
      check("wakes_requeued_once", sameSet(requeued, oldWakeIds), { source }),
      check("one_new_run_received_requeued_wakes", receivers.length === 1, {
        source,
      }),
    ],
    observations: {
      serverRestartEnds: restartEnds.length,
      requeuedWakes: requeued.length,
      oldRunWakes: oldWakeIds.length,
      newRunsWithRequeuedWakes: receivers.length,
    },
    newRunId: receivers[0]?.payload.runId ?? null,
  };
}

export function judgeConcurrency({ intervals, limit, source }) {
  const overlap = maxOverlap(intervals);
  const runningAt = (t, self) =>
    intervals.filter(
      (o) => o !== self && o.start <= t && (o.end === null || o.end > t)
    );
  // 요청이 온 뒤 시작하기 전 어느 순간에 다른 실행이 상한만큼 돌았으면 그 요청은 자리를 기다렸다.
  const waitedFor = (i) =>
    [
      i.requestedAt,
      ...intervals
        .filter((o) => o !== i && o.start >= i.requestedAt && o.start < i.start)
        .map((o) => o.start),
    ].some((t) => runningAt(t, i).length >= limit);
  const waited = intervals.filter(waitedFor);
  const waitedOk = waited.every((i) =>
    intervals.some(
      (o) =>
        o !== i && o.end !== null && o.end > i.requestedAt && o.end <= i.start
    )
  );
  return {
    checks: [
      check("never_more_than_limit_running", overlap <= limit, { source }),
      check("limit_saturated", overlap >= limit ? true : null, {
        source,
        reason: overlap >= limit ? null : "실행이 상한까지 겹치지 않음",
      }),
      check(
        "waiting_request_started_after_a_slot_freed",
        waited.length ? waitedOk : null,
        {
          source,
          reason: waited.length ? null : "자리가 차 있을 때 온 요청이 없음",
        }
      ),
    ],
    observations: {
      runs: intervals.length,
      maxOverlap: overlap,
      limit,
      waitedRequests: waited.length,
    },
  };
}

const sameSet = (a, b) =>
  a.length === b.length && a.every((x) => b.includes(x));

// 판정 창: 장면이 제품의 일이나 전제를 관찰하기를 기다리는 시간이다. 정상 길에서는 곧 끝나는 판정 값이라 장면 기한·러너 시한의
// 셈에 들지 않는다(장면 기한이 판정 창보다 먼저 오면 장면은 "장면 시간 초과"로 끝난다).
const observeWindowMs = 120_000;
const tokenWindowMs = 30_000;
const providerReachWindowMs = 30_000;
const cancelEndWindowMs = 60_000;
const settleWindowMs = 300_000;
const overlapRunsWindowMs = 420_000;
const insertedRunWindowMs = 180_000;
const acceptedDeliveryWindowMs = 45_000;
const commandLookMs = 300;
const overlapLimit = 2;
const fakeRunScale = 10;
const fakeRunMinSeconds = 2;

// 판정은 참인 값이 와야 끝난다. 창(`ms`)이 지난 뒤 끝난 판정은 값을 내도 창의 실패다.
const inWindow = (
  ctx,
  work,
  { ms = observeWindowMs, stop = ctx.signal } = {},
  timedOut
) =>
  boundedBy((window) => work(AbortSignal.any([ctx.signal, stop, window])), {
    ms,
    expired: timedOut,
    timers: realClock,
  });
/** 조직의 상태를 그 조직의 Event마다 다시 읽는다. */
const stateOf = (ctx, org, read, signal) =>
  organizationState(
    { server: ctx.server.info.url, organizationId: org.id },
    async () => {
      ctx.assertBudget();
      return (await read()) || undefined;
    },
    { signal, timers: realClock }
  );
/** 전제(모델이 지시를 따름 등)를 기다린다. 오지 않으면 미실행이다. */
const waitForState = (ctx, org, what, read, options) =>
  inWindow(
    ctx,
    (signal) => stateOf(ctx, org, read, signal),
    options,
    () => new WaitTimeout(what)
  );
/** 제품이 지켜야 할 일을 기다린다. 오지 않으면 실패다. */
const expectState = (ctx, org, what, read, options) =>
  inWindow(
    ctx,
    (signal) => stateOf(ctx, org, read, signal),
    options,
    () => new ProductInvariantBroken(what)
  );
/** 실행 관문이 쓰는 기록과 토큰을 관문이 썼다고 알릴 때마다 다시 읽는다. */
const waitForWrite = (ctx, what, read, options) =>
  inWindow(
    ctx,
    (signal) =>
      ctx.server.readOnWrite(() => {
        ctx.assertBudget();
        return read();
      }, signal),
    options,
    () => new WaitTimeout(what)
  );
const unlessBroken = (fallback) => (error) => {
  if (error instanceof ProductInvariantBroken) return fallback;
  throw error;
};
/** 강제 종료가 진행 중 요청에 낼 수 있는 연결 끝(머리 전·본문 중 끊김, 연결 전 사라짐). code는 fetch 실패의 원인에 있다. */
const cutByKill = (error) =>
  error instanceof TypeError &&
  hasErrorCode(
    "UND_ERR_SOCKET",
    "ECONNRESET",
    "EPIPE",
    "ECONNREFUSED"
  )(error.cause);

const seconds = (ctx, n) =>
  Math.min(
    limits.longCommandSeconds,
    ctx.fake ? Math.max(fakeRunMinSeconds, Math.round(n / fakeRunScale)) : n
  );

const longCommand = (ctx, n) => ctx.commands.ask(seconds(ctx, n));

const runsOf = async (ctx, org) =>
  acceptedBody(
    "runs",
    await ctx.api("GET", `/api/organizations/${org.id}/runs`)
  );
const runOf = async (ctx, org, id) =>
  acceptedBody(
    "run",
    await ctx.api("GET", `/api/organizations/${org.id}/runs/${id}`)
  );
const eventsOf = async (ctx, org) =>
  acceptedBody(
    "events",
    await ctx.api("GET", `/api/organizations/${org.id}/events`)
  );
/** 돌던 실행을 끝낸다. 도는 실행이 없어도 서버는 받아들인다. */
const interruptLead = async (ctx, org) =>
  acceptedBody(
    "interrupt",
    await ctx.api(
      "POST",
      `/api/organizations/${org.id}/agents/${org.leadId}/interrupt`,
      {}
    )
  );
/** 본문(에이전트 답장 포함)은 모두 비밀값으로 등록해 증거에 섞이면 가린다. */
async function messagesOf(ctx, org) {
  const { messages } = acceptedBody(
    "messages",
    await ctx.api("GET", `/api/organizations/${org.id}/messages`)
  );
  for (const m of messages) ctx.secrets.add(m.body);
  return messages;
}

/** @param {AbortSignal} [stop] 장면의 신호와 함께 요청을 거둔다. */
async function say(ctx, org, body, delivery = "next_run", stop) {
  ctx.secrets.add(body);
  const sent = await ctx.api(
    "POST",
    `/api/organizations/${org.id}/messages`,
    { body, delivery },
    stop
  );
  return acceptedBody(`message (${delivery})`, sent);
}

function tokenOf(ctx, runId) {
  // 실행이 아직 토큰을 두지 않았거나 이미 끝나 지웠으면 없음이다. 그 밖의 읽기 오류는 드러낸다.
  const token = orIfMissing(
    () =>
      readFileSync(
        path.join(ctx.server.files.tokens, `${runId}.token`),
        "utf8"
      ),
    hasErrorCode("ENOENT"),
    null
  );
  if (token !== null) ctx.secrets.add(token);
  return token;
}

/** @returns {Promise<{ status: number, body: any }>} */
async function tool(ctx, token, method, route, body, key) {
  const response = await fetch(`${ctx.server.info.url}/api/tools${route}`, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      ...(key ? { "idempotency-key": key } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: ctx.signal,
  });
  return readAnswer(`${method} /api/tools${route}`, response);
}

async function setupOrg(ctx, name) {
  const created = await ctx.api("POST", "/api/organizations", {
    name,
    goal: "Reliability test only.",
    completionCriteria: "Short replies.",
    lead: { provider: "fake", model: "fake-mini" },
  });
  if (created.status !== 201) throw unexpectedStatus("organization", created);
  const org = {
    id: created.body.id,
    leadId: created.body.agents.find((a) => a.role === "lead").id,
  };
  await settled(ctx, org);
  const lead = acceptedBody(
    "lead",
    await ctx.api("GET", `/api/organizations/${org.id}/agents/${org.leadId}`)
  );
  acceptedBody(
    "heartbeat",
    await ctx.api(
      "PUT",
      `/api/organizations/${org.id}/agents/${org.leadId}/heartbeat`,
      {
        enabled: false,
        intervalMinutes: lead.heartbeat.intervalMinutes,
      }
    )
  );
  const switched = await ctx.api(
    "PUT",
    `/api/organizations/${org.id}/agents/${org.leadId}/provider`,
    {
      provider: ctx.liveId,
      model: ctx.model,
    }
  );
  if (switched.status >= 300)
    throw unexpectedStatus("provider change", switched);
  return org;
}

/**
 * 도는 실행도, 아직 실행을 받지 않은 깨우기도 없다. 실행의 끝은 다시 대기할 깨우기와, 깨우기를 받는 것은 그 실행의 생성과 한 트랜잭션에
 * 저장되므로 문장 하나로 보면 그 사이의 틈이 없다.
 */
const settled = (ctx, org, { ms = settleWindowMs } = {}) =>
  waitForState(
    ctx,
    org,
    "실행이 모두 끝남",
    async () => {
      const [{ left }] = await ctx.query(
        "select (select count(*) from runs where organization_id = $1 and status = 'running') + (select count(*) from wakes where organization_id = $1 and run_id is null) as left",
        [org.id]
      );
      return Number(left) === 0;
    },
    { ms }
  );

/** 새 실행 시도는 이미 끝났을 수도 있다. */
const newRun = (ctx, org, known) =>
  expectState(ctx, org, "새 실행 시작", async () =>
    (await runsOf(ctx, org)).find((r) => !known.includes(r.id))
  );

/** 모델에게 시킨 명령이 이미 본 것(`known`)보다 더 이 장면에 연결할 때까지 기다린다. 가짜 연결은 명령을 띄우지 않으므로 바로 지나간다. */
async function commandStarted(ctx, command, known = 0) {
  if (ctx.fake) return;
  await pollFor(
    () => {
      ctx.assertBudget();
      return ctx.commands.runs(command).length > known || undefined;
    },
    {
      intervalMs: commandLookMs,
      timeoutMs: observeWindowMs,
      expired: () => new WaitTimeout("모델이 시험용 긴 명령을 시작함"),
      signal: ctx.signal,
      timers: realClock,
    }
  );
}

const startedEventOf = (events, runId) =>
  events.find((e) => e.type === "run.started" && e.payload.runId === runId);

const fakeOr = (ctx) => (ctx.fake ? "fake" : "live");

const ledgerOf = (ctx) => ctx.ledger.read();
const endOf = (ctx, runId) =>
  ledgerOf(ctx).find((e) => e.kind === "end" && e.runId === runId);
const claimOf = (ctx, runId) =>
  ledgerOf(ctx).find((e) => e.kind === "claim" && e.runId === runId);

/**
 * 실행이 실행기에 닿을 때까지 기다린다(실행 관문이 그 실행을 세거나, 거절하거나, 시작 전 취소로 기록함).
 * 서버를 끝내거나 실행을 멈추기 전에 부른다. 그 전에 끝내면 그 실행이 실제 실행으로 세질지가 시간에 따라 달라진다.
 */
const reachedProvider = (ctx, runId) =>
  waitForWrite(
    ctx,
    "실행이 실행기에 닿음",
    () =>
      ledgerOf(ctx).find(
        (e) =>
          e.runId === runId &&
          ["claim", "refused", "cancelled_before_start", "fake_run"].includes(
            e.kind
          )
      ),
    { ms: providerReachWindowMs }
  );

/** 관문이 그 실행의 끼워 넣기를 붙들었으면 참이다. 요청이 먼저 끝나면(`answered`) 붙들 것이 없어 거짓이다. */
async function steerHeld(ctx, runId, answered) {
  try {
    await waitForWrite(
      ctx,
      "관문이 끼워 넣기를 붙듦",
      () =>
        ledgerOf(ctx).some((e) => e.kind === "steer_held" && e.runId === runId),
      { stop: answered }
    );
    return true;
  } catch (error) {
    if (error !== answered.reason) throw error;
    return false;
  }
}

/** @type {(ctx: any, name: string, ok: boolean | null, reason?: string | null) => ReturnType<typeof check>} */
const processCheck = (ctx, name, ok, reason = null) =>
  ctx.fake
    ? check(name, null, {
        source: "fake",
        reason: "가짜 연결은 프로그램을 띄우지 않음",
      })
    : check(name, ok, { reason });
/** 몇 번 띄울지는 모델이 정하므로, 한 번이 아니면 제품의 실패가 아니라 장면의 전제가 어긋난 것으로 알린다. */
const startedOnce = (ctx, runs) =>
  processCheck(
    ctx,
    "command_started_once",
    runs.length === 1 || null,
    runs.length === 1
      ? null
      : `모델이 명령을 한 번이 아니라 ${runs.length}번 띄움`
  );

async function cancelScene(ctx) {
  const org = await setupOrg(ctx, "Chaos cancel");
  const known = (await runsOf(ctx, org)).map((r) => r.id);
  const command = longCommand(ctx, 85);
  await say(
    ctx,
    org,
    `Run the shell command \`${command.line}\` in the foreground and wait for it to finish. Then send_message with body "DONE" once.`
  );
  const run = await newRun(ctx, org, known);
  await commandStarted(ctx, command);
  const token = await waitForWrite(
    ctx,
    "실행 시도 토큰",
    () => tokenOf(ctx, run.id),
    { ms: tokenWindowMs }
  );
  // 정리 중에 기다리는 깨우기가 있어야 "정리 전에 다음 실행 없음"을 볼 수 있다.
  await say(
    ctx,
    org,
    'Send_message with body "NEXT" once. Do not run any command.'
  );
  const interrupted = await ctx.api(
    "POST",
    `/api/organizations/${org.id}/agents/${org.leadId}/interrupt`,
    {}
  );
  const refused = await tool(ctx, token, "GET", "/run-context");
  await expectState(
    ctx,
    org,
    "취소된 실행이 끝남",
    async () => (await runOf(ctx, org, run.id)).status !== "running",
    { ms: cancelEndWindowMs }
  );
  const commandRuns = ctx.commands.runs(command);
  const afterEnd = await ctx.commands.look(commandRuns);
  const next = await newRun(ctx, org, [...known, run.id]).catch(
    unlessBroken(null)
  );
  await settled(ctx, org);
  const events = await eventsOf(ctx, org);
  const first = startedEventOf(events, run.id);
  const second = next && startedEventOf(events, next.id);
  const end = endOf(ctx, run.id);
  const nextClaim = next && claimOf(ctx, next.id);
  const finished = await runOf(ctx, org, run.id);
  const source = fakeOr(ctx);
  return {
    checks: [
      check("interrupt_accepted", interrupted.status < 300, { source }),
      check(
        "cancelled_run_token_refused",
        refused.status === 401 || refused.status === 403,
        { source }
      ),
      check(
        "run_finished_cancelled",
        finished.status === "cancelled" &&
          finished.cancelReason === "owner_interrupt",
        { source }
      ),
      startedOnce(ctx, commandRuns),
      processCheck(
        ctx,
        "command_process_gone_when_run_ended",
        commandsEnded(afterEnd)
      ),
      check(
        "next_run_started_after_cleanup",
        next && end && nextClaim ? nextClaim.at >= end.at : false,
        {
          source,
          reason: next ? null : "기다리던 깨우기로 다음 실행이 시작되지 않음",
        }
      ),
      check(
        "input_not_redelivered",
        second
          ? !second.payload.wakeIds.some((id) =>
              first.payload.wakeIds.includes(id)
            )
          : false,
        {
          source,
          reason: next ? null : "기다리던 깨우기로 다음 실행이 시작되지 않음",
        }
      ),
    ],
    observations: {
      interruptStatus: interrupted.status,
      refusedToolStatus: refused.status,
      commandsAfterEnd: commandsEvidence(afterEnd),
      cleanupToNextStartMs:
        next && end && nextClaim ? nextClaim.at - end.at : null,
      agentInterruptedEvents: events.filter(
        (e) => e.type === "agent.interrupted"
      ).length,
      cancelledRunFinishedEvents: events.filter(
        (e) => e.type === "run.finished" && e.payload.stopReason === "cancelled"
      ).length,
    },
  };
}

async function startLongRun(ctx, org, secondsWanted = 85, prefix = "") {
  const known = (await runsOf(ctx, org)).map((r) => r.id);
  const command = longCommand(ctx, secondsWanted);
  await say(
    ctx,
    org,
    `${prefix}Run the shell command \`${command.line}\` in the foreground and wait for it to finish. Then send_message with body "DONE" once.`
  );
  const run = await newRun(ctx, org, known);
  await reachedProvider(ctx, run.id);
  await commandStarted(ctx, command);
  const events = await eventsOf(ctx, org);
  return {
    run,
    command,
    wakeIds: startedEventOf(events, run.id).payload.wakeIds,
    known: [...known, run.id],
  };
}

async function killAndRestart(ctx) {
  ctx.signal.throwIfAborted();
  await ctx.server.kill();
  await ctx.server.start(ctx.signal);
}

async function restartScene(ctx) {
  const org = await setupOrg(ctx, "Chaos restart");
  const first = await startLongRun(ctx, org);
  const recordsBefore = ctx.processRecords();
  // 재시작 뒤의 새 실행도 같은 명령을 다시 띄우므로, 옛 실행의 것은 강제 종료 전에 온 것까지다.
  const oldRuns = ctx.commands.runs(first.command);
  await killAndRestart(ctx);
  const next = await newRun(ctx, org, first.known);
  // 멈추기 전에 새 실행이 실행기에 닿을 때까지 기다린다. 그래야 이 장면의 실제 실행 수가 정해진다.
  await reachedProvider(ctx, next.id);
  // 다시 대기한 깨우기를 받은 실행은 확인했으니 긴 명령을 기다리지 않고 끝낸다.
  await interruptLead(ctx, org);
  await settled(ctx, org);
  const events = await eventsOf(ctx, org);
  const judged = judgeRestart({
    events,
    oldRunId: first.run.id,
    oldWakeIds: first.wakeIds,
    source: fakeOr(ctx),
  });
  const oldCommands = await ctx.commands.look(oldRuns);
  const recordsAfter = ctx.processRecords();
  const oldRecordsLeft = recordsBefore.filter((record) =>
    recordsAfter.includes(record)
  );
  return {
    checks: [
      ...judged.checks,
      check("restart_receiver_is_the_new_run", judged.newRunId === next.id, {
        source: fakeOr(ctx),
      }),
      startedOnce(ctx, oldRuns),
      processCheck(
        ctx,
        "old_run_commands_ended_after_restart",
        commandsEnded(oldCommands)
      ),
      // 기록은 제품이 그 프로그램의 끝을 확인하고 지운다. 연결의 CLI 자체의 끝을 이 장면이 직접 보지는 않는다.
      processCheck(
        ctx,
        "old_provider_record_cleared_after_restart",
        recordsBefore.length > 0 && oldRecordsLeft.length === 0
      ),
    ],
    observations: {
      ...judged.observations,
      processRecordsBeforeKill: recordsBefore.length,
      oldProcessRecordsLeft: oldRecordsLeft.length,
      oldCommandsAfterRestart: commandsEvidence(oldCommands),
    },
  };
}

async function idempotencyScene(ctx) {
  const org = await setupOrg(ctx, "Chaos idempotency");
  const first = await startLongRun(ctx, org);
  const oldToken = await waitForWrite(
    ctx,
    "실행 시도 토큰",
    () => tokenOf(ctx, first.run.id),
    { ms: tokenWindowMs }
  );
  const key = `chaos-${ctx.marker}`;
  const input = { body: `IDEMPOTENT ${ctx.marker}` };
  ctx.secrets.add(input.body);
  const original = await tool(ctx, oldToken, "POST", "/messages", input, key);
  if (original.status !== 201)
    throw unexpectedStatus("first tool call", original);
  const counts = async () => {
    const events = await eventsOf(ctx, org);
    return {
      messages: (await messagesOf(ctx, org)).filter(
        (m) => m.body === input.body
      ).length,
      messageEvents: events.filter(
        (e) =>
          e.type === "message.created" &&
          e.payload.messageId === original.body.id
      ).length,
      wakes: Number(
        (
          await ctx.query(
            "select count(*)::int as n from wakes where organization_id = $1",
            [org.id]
          )
        )[0].n
      ),
    };
  };
  await killAndRestart(ctx);
  const next = await newRun(ctx, org, first.known);
  const newToken = await waitForWrite(
    ctx,
    "새 실행 시도 토큰",
    () => tokenOf(ctx, next.id),
    { ms: tokenWindowMs }
  );
  const before = await counts();
  const replay = await tool(ctx, newToken, "POST", "/messages", input, key);
  const after = await counts();
  const otherInput = await tool(
    ctx,
    newToken,
    "POST",
    "/messages",
    { body: `OTHER ${ctx.marker}` },
    key
  );
  const otherTool = await tool(
    ctx,
    newToken,
    "POST",
    "/memories",
    { scope: "agent", content: `OTHER ${ctx.marker}` },
    key
  );
  const oldTokenReplay = await tool(
    ctx,
    oldToken,
    "POST",
    "/messages",
    input,
    key
  );
  await interruptLead(ctx, org);
  await settled(ctx, org);
  const source = fakeOr(ctx);
  const conflict = (r) =>
    r.status === 409 && r.body?.error?.code === "idempotency_conflict";
  return {
    checks: [
      check(
        "replay_with_new_run_token_returns_first_result",
        replay.status === original.status &&
          isDeepStrictEqual(replay.body, original.body),
        { source }
      ),
      check(
        "replay_adds_no_effect_event_or_wake",
        JSON.stringify(before) === JSON.stringify(after) &&
          after.messages === 1 &&
          after.messageEvents === 1,
        { source }
      ),
      check("same_key_other_input_conflicts", conflict(otherInput), { source }),
      check("same_key_other_tool_conflicts", conflict(otherTool), { source }),
      check(
        "old_run_token_refused_after_restart",
        oldTokenReplay.status === 401 || oldTokenReplay.status === 403,
        { source }
      ),
    ],
    observations: {
      firstStatus: original.status,
      replayStatus: replay.status,
      otherInputStatus: otherInput.status,
      otherToolStatus: otherTool.status,
      oldTokenStatus: oldTokenReplay.status,
      countsBeforeReplay: before,
      countsAfterReplay: after,
    },
  };
}

async function concurrencyScene(ctx) {
  const limit = overlapLimit;
  const orgs = [];
  for (const name of ["Chaos limit 1", "Chaos limit 2", "Chaos limit 3"])
    orgs.push(await setupOrg(ctx, name));
  const set = await ctx.api("PUT", `/api/providers/${ctx.liveId}/limit`, {
    maxConcurrentRuns: limit,
  });
  if (set.status >= 300) throw unexpectedStatus("run limit", set);
  const known = new Map();
  for (const org of orgs)
    known.set(
      org.id,
      (await runsOf(ctx, org)).map((r) => r.id)
    );
  const requested = new Map();
  for (const org of orgs) {
    requested.set(org.id, Date.now());
    await say(
      ctx,
      org,
      `Run the shell command \`${longCommand(ctx, 30).line}\` in the foreground and wait for it to finish. Then send_message with body "DONE" once.`
    );
  }
  const ranAll = async (org) => {
    const runs = (await runsOf(ctx, org)).filter(
      (r) => !known.get(org.id).includes(r.id)
    );
    return runs.length > 0 && runs.every((r) => r.status !== "running");
  };
  await inWindow(
    ctx,
    async (signal) => {
      for (const org of orgs)
        await stateOf(ctx, org, () => ranAll(org), signal);
    },
    { ms: overlapRunsWindowMs },
    () => new WaitTimeout("세 조직의 실행이 모두 끝남")
  );
  for (const org of orgs) await settled(ctx, org);
  const intervals = [];
  for (const org of orgs)
    for (const run of await runsOf(ctx, org))
      if (!known.get(org.id).includes(run.id) && run.provider === ctx.liveId)
        intervals.push({
          requestedAt: requested.get(org.id),
          start: Date.parse(run.startedAt),
          end: run.finishedAt ? Date.parse(run.finishedAt) : null,
        });
  const ranPerOrg = [];
  for (const org of orgs)
    ranPerOrg.push(
      (await runsOf(ctx, org)).filter(
        (r) =>
          !known.get(org.id).includes(r.id) &&
          r.provider === ctx.liveId &&
          r.status !== "running"
      ).length
    );
  const judged = judgeConcurrency({ intervals, limit, source: fakeOr(ctx) });
  // 프로세스 수준(실행 관문의 시작·끝)도 상한을 넘지 않는다.
  const entries = ledgerOf(ctx).filter((e) => e.scene === ctx.scene);
  const processIntervals = entries
    .filter((e) => e.kind === "claim")
    .map((c) => ({
      start: c.at,
      end:
        entries.find((e) => e.kind === "end" && e.runId === c.runId)?.at ??
        null,
    }));
  return {
    checks: [
      ...judged.checks,
      check(
        "executions_never_more_than_limit",
        maxOverlap(processIntervals) <= limit,
        { source: fakeOr(ctx) }
      ),
      check(
        "every_organization_ran",
        ranPerOrg.every((n) => n >= 1),
        { source: fakeOr(ctx) }
      ),
    ],
    observations: {
      ...judged.observations,
      executionMaxOverlap: maxOverlap(processIntervals),
    },
  };
}

/** 관문이 그 실행의 끼워 넣기를 실행기에 넘겨(또는 넣은 거절로 돌려주어) 적은 결과. 서버가 넘기기 전에 거절했으면 없다. */
const steerAsked = (ctx, runId, injected) =>
  ledgerOf(ctx).find(
    (e) => e.kind === "steer" && e.runId === runId && e.injected === injected
  )?.outcome;

const steerNotAsked = "끼워 넣기가 실행기에 닿기 전에 실행이 끝남";

/** @typedef {{ asked: string | undefined, outcome: string | undefined, toCurrentRun: boolean, toLaterRun: boolean, extraRuns: number, fake: boolean }} SteerFacts */

/**
 * 실제 거절은 실행기가 거절했다고 관문이 적었을 때만이다(`asked`). 닿지 않은 끼워 넣기로는 수락도 거절도 판정하지 않는다.
 * @param {SteerFacts} facts
 */
export function steerChecks({
  asked,
  outcome,
  toCurrentRun,
  toLaterRun,
  extraRuns,
  fake,
}) {
  const source = fake ? "fake" : "live";
  const rejected = asked === "rejected";
  const notAccepted =
    asked === undefined
      ? steerNotAsked
      : rejected
        ? "실제 OpenCode가 거절함"
        : null;
  return [
    check(
      "accepted_steer_reaches_current_run",
      notAccepted ? null : toCurrentRun && outcome === "accepted",
      { source, reason: notAccepted }
    ),
    check(
      "accepted_steer_creates_no_extra_run",
      notAccepted ? null : extraRuns === 0,
      { source, reason: notAccepted }
    ),
    check(
      "real_rejection_goes_to_next_run",
      rejected ? outcome === "queued" && toLaterRun : null,
      {
        source,
        reason: rejected
          ? null
          : asked === undefined
            ? steerNotAsked
            : fake
              ? "가짜 연결에서는 실제 거절을 관찰할 수 없음"
              : "실제 OpenCode의 거절을 재현하지 못함",
      }
    ),
  ];
}

/** @param {{ injected: boolean, outcome: string | undefined, toLaterRun: boolean }} facts */
export function injectedSteerChecks({ injected, outcome, toLaterRun }) {
  const details = {
    source: "injected",
    reason: injected ? null : "거절을 넣기 전에 실행이 끝남",
  };
  return [
    check(
      "injected_rejection_queues_message",
      injected ? outcome === "queued" : null,
      details
    ),
    check(
      "injected_rejection_delivers_to_next_run",
      injected ? toLaterRun : null,
      details
    ),
  ];
}

async function steerScene(ctx) {
  const org = await setupOrg(ctx, "Chaos steer");
  const word = `W${ctx.marker.slice(-6).toUpperCase()}`;
  ctx.secrets.add(word);
  const ask = (command) =>
    `Run the shell command \`${command.line}\` in the foreground and wait for it to finish. Only after it finishes, send_message once: if I sent you another message meanwhile, the body must be exactly the word it gives; otherwise send NONE.`;

  // 수락: 지금 실행으로 전달되고 새 실행을 만들지 않는다. 실제가 거절하면(줄 섬) 다음 실행으로 가야 한다.
  let known = (await runsOf(ctx, org)).map((r) => r.id);
  const firstCommand = longCommand(ctx, 25);
  await say(ctx, org, ask(firstCommand));
  const first = await newRun(ctx, org, known);
  await commandStarted(ctx, firstCommand);
  const steered = await say(ctx, org, `The word is ${word}.`, "steer");
  await waitForState(
    ctx,
    org,
    "끼워 넣은 실행이 끝남",
    async () => (await runOf(ctx, org, first.id)).status !== "running",
    { ms: insertedRunWindowMs }
  );
  await settled(ctx, org);
  let runs = await runsOf(ctx, org);
  let message = (await messagesOf(ctx, org)).find((m) => m.id === steered.id);
  let events = await eventsOf(ctx, org);
  const steerEvent = events.find(
    (e) => e.type === "message.steered" && e.payload.messageId === steered.id
  );
  const asked = steerAsked(ctx, first.id, false);
  const newRunsAfterAccept = runs.filter(
    (r) => !known.includes(r.id) && r.id !== first.id
  ).length;
  const replies = (await messagesOf(ctx, org)).filter(
    (m) => m.author === "agent"
  );
  const checks = steerChecks({
    asked,
    outcome: steerEvent?.payload.outcome,
    toCurrentRun: message.deliveredToRunId === first.id,
    toLaterRun:
      message.deliveredToRunId !== null &&
      message.deliveredToRunId !== first.id,
    extraRuns: newRunsAfterAccept,
    fake: ctx.fake,
  });
  const acceptedReplyHadWord = replies.some((m) => m.body.includes(word));

  // 거절 주입: 서버의 실행 관문이 끼워 넣기를 거절로 돌려준다.
  known = runs.map((r) => r.id);
  const secondCommand = longCommand(ctx, 20);
  await say(ctx, org, ask(secondCommand));
  const second = await newRun(ctx, org, known);
  await commandStarted(ctx, secondCommand);
  ctx.control({ injectSteerRejection: true });
  let injected;
  try {
    injected = await say(ctx, org, `The word is ${word}.`, "steer");
  } finally {
    ctx.control({});
  }
  await settled(ctx, org);
  runs = await runsOf(ctx, org);
  message = (await messagesOf(ctx, org)).find((m) => m.id === injected.id);
  events = await eventsOf(ctx, org);
  const injectedEvent = events.find(
    (e) => e.type === "message.steered" && e.payload.messageId === injected.id
  );
  const receiver = runs.find((r) => r.id === message.deliveredToRunId);
  checks.push(
    ...injectedSteerChecks({
      injected: steerAsked(ctx, second.id, true) !== undefined,
      outcome: injectedEvent?.payload.outcome,
      toLaterRun:
        !!receiver && receiver.id !== second.id && !known.includes(receiver.id),
    })
  );
  return {
    checks,
    observations: {
      firstSteerOutcome: steerEvent?.payload.outcome ?? null,
      realRejectionObserved: asked === "rejected",
      acceptedReplyHadWord,
      newRunsAfterAccept,
      injectedSteerOutcome: injectedEvent?.payload.outcome ?? null,
      injectedDeliveredToNewRun: !!receiver && receiver.id !== second.id,
      steerLedger: ledgerOf(ctx)
        .filter(
          (e) => e.kind === "steer" && [first.id, second.id].includes(e.runId)
        )
        .map((e) => ({ outcome: e.outcome, injected: e.injected })),
    },
  };
}

async function sessionScene(ctx) {
  const org = await setupOrg(ctx, "Chaos session");
  const word = `C${ctx.marker.slice(-6).toUpperCase()}`;
  ctx.secrets.add(word);
  const step = async (body) => {
    const known = (await runsOf(ctx, org)).map((r) => r.id);
    await say(ctx, org, body);
    const run = await newRun(ctx, org, known);
    await settled(ctx, org);
    return endOf(ctx, run.id);
  };
  const askChange = (provider, model) =>
    ctx.api(
      "PUT",
      `/api/organizations/${org.id}/agents/${org.leadId}/provider`,
      { provider, model }
    );
  const changeTo = async (provider, model) => {
    const changed = await askChange(provider, model);
    if (changed.status >= 300)
      throw unexpectedStatus("provider change", changed);
  };
  const live = fakeOr(ctx);

  const planted = await step(
    `Remember this codeword: ${word}. Then send_message with body "NOTED" once.`
  );
  ctx.control({ stripConversation: true });
  let recalled;
  try {
    recalled = await step(
      "Do not call get_run_context. Send_message with only the codeword I told you earlier in this session. If you do not know it, send UNKNOWN."
    );
  } finally {
    ctx.control({});
  }
  const recalledWord = (await messagesOf(ctx, org)).some(
    (m) => m.author === "agent" && m.body.includes(word)
  );
  const checks = [
    check(
      "same_connection_resumes_session",
      !!planted.sessionAfter && recalled.resumedFrom === planted.sessionAfter,
      { source: live }
    ),
  ];

  // 실제 연결에서는 다른 모델이 무료인지 확인할 수 없어 바꾸지 않는다(비용).
  let last = recalled;
  const altModel = ctx.fake ? "fake-live-max" : null;
  if (altModel && ctx.remainingSceneRuns() >= 2) {
    const changed = await askChange(ctx.liveId, altModel);
    if (changed.status >= 300) {
      checks.push(
        check("model_change_keeps_session", null, {
          source: live,
          reason: `모델 변경이 거절됨(${changed.status})`,
        })
      );
    } else {
      last = await step('Send_message with body "MODEL" once.');
      checks.push(
        check(
          "model_change_keeps_session",
          !!recalled.sessionAfter && last.resumedFrom === recalled.sessionAfter,
          { source: live }
        )
      );
    }
  } else
    checks.push(
      check("model_change_keeps_session", null, {
        source: live,
        reason: altModel
          ? "남은 예산 부족"
          : "비용 조건을 확인할 수 없어 다른 모델을 쓰지 않음",
      })
    );

  await changeTo("fake", "fake-mini");
  const onFake = await step('Send_message with body "FAKE" once.');
  await changeTo(ctx.liveId, ctx.model);
  const back =
    ctx.remainingSceneRuns() >= 1
      ? await step('Send_message with body "BACK" once.')
      : null;
  const events = await eventsOf(ctx, org);
  checks.push(
    check(
      "provider_change_starts_without_old_session",
      onFake.resumedFrom === null,
      { source: "fake" }
    ),
    check(
      "returning_provider_does_not_resume_old_session",
      back ? back.resumedFrom === null : null,
      {
        source: live,
        reason: back ? null : "남은 예산 부족",
      }
    )
  );
  return {
    checks,
    observations: {
      recalledWord,
      plantedHasSession: !!planted.sessionAfter,
      recallResumed: recalled.resumedFrom !== null,
      modelChanged: last !== recalled,
      fakeRunResumed: onFake.resumedFrom !== null,
      backRunResumed: back ? back.resumedFrom !== null : null,
      providerChangedEvents: events.filter(
        (e) => e.type === "agent.provider_changed"
      ).length,
    },
  };
}

/** @typedef {{ acceptedBeforeKill: boolean, acceptedRecovered: boolean, inFlightHeld: boolean, inFlightRecovered?: boolean, source: string }} SteerKillFacts */

/**
 * 노린 순간(수락 직후·끼워 넣기가 붙들린 때)에 끝냈을 때만 통과·실패를 정하고, 아니면 미실행이다. 서버는 메시지를 저장한 뒤 끼워 넣고
 * 붙든 끼워 넣기는 결과를 내지 않으므로, 붙들었는데 메시지가 없거나 다음 실행이 받지 못한 것은 실패다.
 * @param {SteerKillFacts} facts
 */
export function steerKillChecks({
  acceptedBeforeKill,
  acceptedRecovered,
  inFlightHeld,
  inFlightRecovered,
  source,
}) {
  return [
    check(
      "accepted_then_killed_steer_reaches_run_after_restart",
      acceptedBeforeKill ? !!acceptedRecovered : null,
      {
        source,
        reason: acceptedBeforeKill
          ? null
          : "강제 종료 전에 끼워 넣기가 수락되지 않음",
      }
    ),
    check(
      "steer_in_flight_when_killed_is_not_lost",
      inFlightHeld ? !!inFlightRecovered : null,
      {
        source,
        reason: inFlightHeld
          ? null
          : "관문이 붙들기 전에 끼워 넣기 요청이 답을 받음",
      }
    ),
  ];
}

async function steerKillScene(ctx) {
  const org = await setupOrg(ctx, "Chaos steer kill");
  const source = fakeOr(ctx);
  const first = await startLongRun(ctx, org);
  const accepted = await say(
    ctx,
    org,
    'When the command finishes, send_message with body "AFTER" once.',
    "steer"
  );
  const oldRuns = ctx.commands.runs(first.command);
  await killAndRestart(ctx);
  const second = await newRun(ctx, org, first.known);
  await reachedProvider(ctx, second.id);
  await commandStarted(ctx, first.command, oldRuns.length).catch(
    unlessTimeout(undefined)
  );
  // 메시지의 깨우기를 마지막으로 받은 실행. 재시작 전 실행이 아니면 복구 뒤 실행이 받은 것이다.
  const deliveredAfterRestart = async (id, known) => {
    const [wake] = await ctx.query(
      "select run_id from wakes where message_id = $1",
      [id]
    );
    return wake?.run_id && !known.includes(wake.run_id) ? wake.run_id : null;
  };
  const acceptedLater = await expectState(
    ctx,
    org,
    "수락된 메시지가 복구 뒤 실행에 전달됨",
    () => deliveredAfterRestart(accepted.id, [first.run.id]),
    { ms: acceptedDeliveryWindowMs }
  ).catch(unlessBroken(null));
  const facts = {
    source,
    acceptedBeforeKill: accepted.deliveredToRunId === first.run.id,
    acceptedRecovered: !!acceptedLater,
    inFlightHeld: false,
  };
  let checks;
  // 받지 못했으면 그 상태를 남긴다(깨우기가 대기 중인데 메시지가 끼워 넣는 중으로 남았는지).
  const [stuck] = await ctx.query(
    "select (w.run_id is null) as pending, m.delivery from wakes w join messages m on m.id = w.message_id where m.id = $1",
    [accepted.id]
  );
  const observations = {
    acceptedDeliveredBeforeKill: facts.acceptedBeforeKill,
    acceptedRecovered: facts.acceptedRecovered,
    acceptedWakePending: stuck?.pending ?? null,
    acceptedMessageDelivery: stuck?.delivery ?? null,
    steerAcrossKill: /** @type {"answered" | "cut" | null} */ (null),
  };
  if (ctx.remainingSceneRuns() >= 1) {
    // 관문이 끼워 넣기를 붙든 때 끝낸다. 그 메시지는 다음 실행에 와야 한다.
    const body =
      'When the command finishes, send_message with body "AFTER2" once.';
    const beforeSecondKill = (await runsOf(ctx, org)).map((r) => r.id);
    // 강제 종료가 이 요청의 연결을 끊는 것은 의도한 일이다. 그 밖의 실패는 장면 실패이고, 결과 칸은 장면이 끝을 기다린 뒤 증거에 적힌다.
    // 관문에 닿지 않고 답이 오면(그 실행이 이미 끝남) 붙든 끼워 넣기를 더 기다리지 않는다. 끊긴 요청은 답이 아니다: 서버의 끝은 기다리는 쪽이 본다.
    const asking = new AbortController();
    const answered = new AbortController();
    ctx.control({ holdSteer: true });
    ctx.alongside(() =>
      say(ctx, org, body, "steer", asking.signal).then(
        () => {
          observations.steerAcrossKill = "answered";
          answered.abort();
        },
        (error) => {
          if (!cutByKill(error)) {
            answered.abort();
            throw error;
          }
          observations.steerAcrossKill = "cut";
        }
      )
    );
    try {
      facts.inFlightHeld = await steerHeld(ctx, second.id, answered.signal);
      if (facts.inFlightHeld) await killAndRestart(ctx);
    } catch (error) {
      // 끝내지 못한 서버는 붙든 요청에 답하지 않으므로 거둔다.
      asking.abort(error);
      throw error;
    } finally {
      ctx.control({});
    }
    if (facts.inFlightHeld) {
      // 두 번째 재시작이 일하던 실행을 끝냈으므로 그 깨우기를 받은 새 실행이 생긴다. 두 번째 강제 종료 전에 찍은 실행 목록과 비교해
      // 찾으므로, 조직 준비 때 끝난 실행 같은 이전 실행을 새 실행으로 잘못 잡지 않는다. 멈추기 전에 실행기에 닿을 때까지 기다린다.
      const third = await newRun(ctx, org, beforeSecondKill);
      await reachedProvider(ctx, third.id);
      const id = (await messagesOf(ctx, org)).find((m) => m.body === body)?.id;
      const later = id
        ? await expectState(
            ctx,
            org,
            "끼워 넣던 메시지가 복구 뒤 실행에 전달됨",
            () => deliveredAfterRestart(id, beforeSecondKill),
            { ms: observeWindowMs }
          ).catch(unlessBroken(null))
        : null;
      facts.inFlightRecovered = !!later;
      observations.inFlightSaved = !!id;
      observations.inFlightRecovered = !!later;
    }
    observations.inFlightHeld = facts.inFlightHeld;
    checks = steerKillChecks(facts);
  } else
    checks = [
      steerKillChecks(facts)[0],
      check("steer_in_flight_when_killed_is_not_lost", null, {
        source,
        reason: "남은 예산 부족",
      }),
    ];
  await interruptLead(ctx, org);
  await settled(ctx, org);
  return { checks, observations };
}

export const scenes = [
  {
    id: "a",
    title: "실행 중 취소",
    minLiveRuns: 2,
    database: "ephemeral",
    run: cancelScene,
  },
  {
    id: "d",
    title: "조직 간 동시 실행 제한",
    minLiveRuns: 3,
    database: "ephemeral",
    run: concurrencyScene,
  },
  {
    id: "e",
    title: "실행 중 메시지 전달",
    minLiveRuns: 3,
    database: "ephemeral",
    run: steerScene,
  },
  {
    id: "f",
    title: "대화 세션 재개와 설정 변경",
    minLiveRuns: 3,
    database: "ephemeral",
    run: sessionScene,
  },
  {
    id: "b",
    title: "서버 강제 종료 후 복구",
    minLiveRuns: 2,
    database: "persistent",
    run: restartScene,
  },
  {
    id: "c",
    title: "재시작 전후 같은 호출 키",
    minLiveRuns: 2,
    database: "persistent",
    run: idempotencyScene,
  },
  {
    id: "g",
    title: "메시지 전달 중·수락 직후 서버 강제 종료",
    minLiveRuns: 2,
    database: "persistent",
    optional: true,
    run: steerKillScene,
  },
];

export const sceneTools = {
  setupOrg,
  say,
  newRun,
  settled,
  runsOf,
  startLongRun,
  killAndRestart,
  waitForState,
  expectState,
};
