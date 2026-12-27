import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  type AgentRecoveryBlockReason,
  isolateUsageNumbers,
  runResultSchema,
  runtimeActivitySchema,
  type RunCancel,
  type RunRequest,
  type RunResult,
  type RuntimeAdapter,
  type SteerMessage,
  type SteerOutcome,
  type WakeReason,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import type { RunCancellation } from "@babojubot/core";
import {
  appendRunActivity,
  countSettleAttempt,
  endRunBeforeModel,
  claimNextRun,
  findActiveRun,
  listIntentsToSettle,
  loadRunWakeReasons,
  resolveAgentRecovery,
  findRunCancelReason,
  finishRun,
  interruptRun,
  listAgentsWithPendingWakes,
  recoverInterruptedRuns,
  type AfterCommit,
  type ClaimedRun,
  type Database,
} from "@babojubot/db";
import { applyAfterCommit } from "./after-commit.ts";
import type { EventHub } from "./event-hub.ts";
import { IsolationError } from "./isolation.ts";
import { TreeLaunchRefused } from "@babojubot/process";
import type { RunRequestAssembler } from "./run-request.ts";
import { RerunLoops } from "./rerun-loop.ts";
import { issueRunToken } from "./run-token.ts";
import { track, type ServerWork, type WorkName } from "./server-work.ts";
import type { IntentSettler } from "./tools.ts";
import { ServerOperationFailure } from "./server-operation-failure.ts";
import { WorkspaceIdentityError } from "./workspace.ts";

const failed = (error: string): RunResult => ({
  stopReason: "failed",
  error,
  summary: null,
  usage: null,
  nextSession: null,
});
/** 서버를 다른 연결 목록으로 다시 띄운 경우다. 다른 연결로 대신 돌리지 않는다. */
const missingProvider = failed(
  "이 실행 시도의 프로바이더 연결이 서버에 없습니다."
);
const shutdown: RunCancel = { type: "cancel", reason: "server_shutdown" };
/** 한 실행 시도 안의 복구 정산 시도 수(첫 시도 포함). 서버 재시작을 넘는 한도는 db `intentSettleAttemptLimit`다. */
const recoveryAttempts = 3;
/** `server_restart`는 서버 종료로 취소되어 돌아온 실행 시도, `beforeModel`은 모델을 부르기 전의 복구 정산에서 막히거나 취소된 실행 시도다. */
type Ending =
  | RunResult
  | "server_restart"
  | { beforeModel: { blocked: AgentRecoveryBlockReason } | "cancelled" };
const isShutdown = (signal: AbortSignal) =>
  signal.aborted &&
  (signal.reason as RunCancel | undefined)?.reason === "server_shutdown";
const cancelled: RunResult = {
  ...failed(""),
  stopReason: "cancelled",
  error: null,
};

/** 이 객체가 벌이는 일. 닫기는 이것이 모두 끝나야 끝난다. */
const dispatcherWork = ({ kind }: WorkName) =>
  kind === "agent" || kind === "wake_lookup" || kind === "run_activity";

/** 다시 촉진해도 처리되지 않은 깨우기가 남았다(다른 프로세스가 그 에이전트를 실행 중인 경우 등). */
export class WakesLeft extends Error {
  override readonly name = "WakesLeft";
  readonly code = "WAKES_LEFT";
  readonly detail: { agentIds: string[] };
  constructor(agentIds: string[]) {
    super(`agents still have unhandled wakes: ${agentIds.join(", ")}`);
    this.detail = { agentIds };
  }
}

/** 에이전트당 실행 시도 하나와 연결별 동시 실행 상한은 DB admission(`claimNextRun`)이 보장하고, 이 객체는 같은 프로세스 안에서 에이전트별로 한 줄씩 깨우기를 처리할 뿐이다. */
export class RunDispatcher {
  readonly #db: Database;
  readonly #hub: EventHub;
  readonly #providers: ReadonlyMap<string, RuntimeAdapter>;
  readonly #now: () => Date;
  readonly #assemble: RunRequestAssembler;
  readonly #work: ServerWork;
  readonly #handling = new RerunLoops(
    (agentId) => this.#work.begin({ kind: "agent", agentId }),
    (agentId) => this.#dispatch(agentId),
    (agentId, error) =>
      diagnostic(
        "error",
        "runs.dispatch-loop-stopped",
        "the dispatch loop of an agent stopped",
        { fields: { agentId }, cause: error }
      )
  );
  /** 끼워 넣기는 여기 있는 실행 시도에만 간다. */
  readonly #active = new Map<
    string,
    { controller: AbortController; adapter: RuntimeAdapter | undefined }
  >();
  readonly #onLoginRequired: (provider: string) => void;
  readonly #pendingFinishes = new Map<
    string,
    { runId: string; result: Ending }
  >();
  readonly #settleIntent: IntentSettler | undefined;
  readonly #recovery = new AbortController();
  #closed = false;
  /** 서버 시작 복구(`start`)가 끝나기 전의 촉진은 버리고, 끝난 뒤 대기 깨우기를 모두 다시 읽어 촉진한다. */
  #recovered = false;

  constructor(options: {
    db: Database;
    hub: EventHub;
    providers: ReadonlyMap<string, RuntimeAdapter>;
    now: () => Date;
    assemble: RunRequestAssembler;
    work: ServerWork;
    /** 종료를 저장한 뒤 부른다. */
    onLoginRequired?: (provider: string) => void;
    /** 없으면 정산할 의도가 있을 때 막는다. */
    settleIntent?: IntentSettler;
  }) {
    this.#settleIntent = options.settleIntent;
    this.#db = options.db;
    this.#hub = options.hub;
    this.#providers = options.providers;
    this.#now = options.now;
    this.#assemble = options.assemble;
    this.#work = options.work;
    this.#onLoginRequired = options.onLoginRequired ?? (() => {});
  }

  /** 복구 저장이 모두 성공한 뒤에야 촉진하므로, 그 전에는 어느 경로로도 실행 시도를 시작하지 않는다. */
  async start(): Promise<void> {
    const recovered = await recoverInterruptedRuns(this.#db, {
      now: this.#now,
    });
    this.#recovered = true;
    await this.#afterCommit(recovered);
    for (const agentId of await listAgentsWithPendingWakes(this.#db))
      this.kick(agentId);
  }

  /** 복구가 끝나기 전이면 아무것도 하지 않는다. 깨우기는 DB에 있고 복구가 끝나면 `start`가 모두 다시 읽는다. */
  kick(agentId: string): void {
    if (this.#closed || !this.#recovered) return;
    this.#handling.request(agentId);
  }

  running(runId: string): boolean {
    return this.#active.has(runId);
  }

  /** admission과 프로바이더 등록 사이의 실행 시도는 등록 직후 DB의 취소 요청을 다시 읽어 받는다(`#execute`). */
  cancel(cancellation: RunCancellation | null): void {
    for (const runId of cancellation?.runIds ?? [])
      this.#active.get(runId)?.controller.abort({
        type: "cancel",
        reason: cancellation!.reason,
      } satisfies RunCancel);
  }

  /**
   * 진행 중인 실행 시도에 사용자 메시지를 끼워 넣는다. 그 실행 시도를 맡은 adapter가 받았다고 확인해야 `accepted`이고,
   * 이 프로세스에서 진행 중이 아니거나(아직 등록 전·이미 끝남·취소됨) adapter가 거절하면 `rejected`다.
   * 통신 오류는 거절로 처리한다. 실제로 전달됐으나 응답을 잃은 경우는 감수한다.
   */
  async steer(message: SteerMessage): Promise<SteerOutcome> {
    const active = this.#active.get(message.runId);
    if (!active?.adapter?.steer || active.controller.signal.aborted)
      return "rejected";
    try {
      return (await active.adapter.steer(message)) === "accepted"
        ? "accepted"
        : "rejected";
    } catch (error) {
      diagnostic(
        "error",
        "runs.steer-failed",
        "a message could not be put into a run",
        { fields: { runId: message.runId }, cause: error }
      );
      return "rejected";
    }
  }

  /**
   * 호출자는 응답 전에 첫 조회를 기다려, 응답 뒤의 관찰(`drain` 등)이 이미 시작한 처리를 보게 한다.
   * 첫 조회가 실패하면 admission과 같은 backoff로 뒤에서 다시 조회하며, 그 끝까지 같은 등록을 쥔다. 깨우기는 DB에 있어 다시 조회해도 중복 호출이 없다.
   */
  kickOrganization(organizationId: string): Promise<void> {
    return this.#kickWaiting({ organizationId });
  }

  /** 자리를 누가 얻을지는 admission의 연결 잠금이 정하며, 기다린 순서를 보장하지 않는다. */
  kickProvider(provider: string): Promise<void> {
    return this.#kickWaiting({ provider });
  }

  async #kickWaiting(
    filter: { organizationId: string } | { provider: string }
  ) {
    const failed = (error: unknown) =>
      diagnostic(
        "error",
        "runs.kick-waiting-failed",
        "waking waiting agents failed; it is tried again",
        { fields: filter, cause: error }
      );
    const kickWaiting = async () => {
      for (const agentId of await listAgentsWithPendingWakes(this.#db, filter))
        this.kick(agentId);
    };
    const end = this.#work.begin({ kind: "wake_lookup" });
    try {
      await kickWaiting();
    } catch (error) {
      failed(error);
      void this.#retrying(failed, kickWaiting).finally(end);
      return;
    }
    end();
  }

  /** 테스트 helper: 실행 시도가 시작되지 않았음을 시간이 아니라 처리가 끝났다는 신호 뒤에 확인한다. */
  async handled(agentId: string): Promise<void> {
    await this.#handling.settled(agentId);
  }

  /** 테스트 helper. 남은 깨우기의 에이전트를 한 번씩 촉진하고, 그 처리가 끝나도 남으면 이 서버가 처리할 수 없는 것이라 실패한다. */
  async drain(): Promise<void> {
    const kicked = new Set<string>();
    for (;;) {
      await this.#handling.settledAll();
      const agentIds = await listAgentsWithPendingWakes(this.#db);
      if (agentIds.length === 0 || this.#closed) return;
      const unhandled = agentIds.filter((agentId) => kicked.has(agentId));
      if (unhandled.length > 0) throw new WakesLeft(unhandled);
      for (const agentId of agentIds) {
        kicked.add(agentId);
        this.kick(agentId);
      }
    }
  }

  /** 취소로 돌아온 실행 시도는 `server_restart`로 끝나고 그 깨우기는 다음 서버 시작 때 처리된다. */
  async close(): Promise<void> {
    this.#closed = true;
    this.#recovery.abort();
    for (const { controller } of this.#active.values())
      controller.abort(shutdown);
    await this.#handling.close();
    await this.#work.idle(dispatcherWork);
  }

  /** 프로바이더를 다시 부르지 않는다. */
  #dispatch(agentId: string) {
    const failed = (error: unknown) =>
      diagnostic(
        "error",
        "runs.dispatch-failed",
        "dispatching an agent failed; it is tried again",
        { fields: { agentId }, cause: error }
      );
    return this.#retrying(failed, () => this.#pump(agentId));
  }

  /** 서버 종료는 재시도 대기도 바로 끝낸다. */
  async #retrying(failed: (error: unknown) => void, task: () => Promise<void>) {
    let backoffMs = 100;
    while (!this.#closed) {
      try {
        await task();
        return;
      } catch (error) {
        failed(error);
        if (this.#closed) return;
        try {
          await delay(backoffMs, undefined, { signal: this.#recovery.signal });
        } catch (error) {
          if (this.#recovery.signal.aborted) return;
          throw error;
        }
        backoffMs = Math.min(backoffMs * 2, 5_000);
      }
    }
  }

  /**
   * 저장이 실패하면 같은 결과로 다시 저장하며 프로바이더를 다시 부르지 않는다.
   * 촉진은 첫 조회까지만 기다리므로 이 에이전트 자신을 다시 촉진해도 그 처리가 끝나기를 기다리지 않는다.
   */
  async #settle(agentId: string) {
    const pending = this.#pendingFinishes.get(agentId);
    if (!pending) return;
    const ended = await this.#finish(pending.runId, pending.result);
    this.#pendingFinishes.delete(agentId);
    if (ended.kind === "ok") await this.#afterCommit(ended.after);
  }

  #afterCommit(after: AfterCommit) {
    return applyAfterCommit({ hub: this.#hub, dispatcher: this }, after);
  }

  async #pump(agentId: string) {
    while (!this.#closed) {
      // 종료 저장을 끝내기 전에는 새 실행 시도를 claim하거나 프로바이더를 다시 부르지 않는다.
      await this.#settle(agentId);
      if (this.#closed) return;
      const { token, digest } = issueRunToken();
      const claimed = await claimNextRun(this.#db, agentId, {
        tokenDigest: digest,
        source: { newId: randomUUID, now: this.#now },
      });
      if (!claimed) return;
      this.#hub.publish(claimed.event);
      await this.#execute(claimed, token);
    }
  }

  async #execute(claimed: ClaimedRun, token: string) {
    const { run } = claimed;
    const controller = new AbortController();
    const adapter = this.#providers.get(run.provider);
    this.#active.set(run.id, { controller, adapter });
    // 닫는 중에 admission이 끝난 실행 시도도 바로 취소를 받는다.
    if (this.#closed) controller.abort(shutdown);
    let result: RunResult;
    try {
      // 등록 전에 commit된 사용자 제어 취소는 `cancel`이 이 controller를 찾지 못했으므로 여기서 받는다.
      const cancelReason = await findRunCancelReason(this.#db, run.id);
      if (cancelReason && !controller.signal.aborted)
        controller.abort({
          type: "cancel",
          reason: cancelReason,
        } satisfies RunCancel);
      // 서버 재시작으로 남은 실행 의도를 모델보다 먼저 정산하고, 그 결과를 실은 깨우기 사유로 프로바이더에 넘길 요청까지 준비한다.
      const prepared = await this.#prepare(
        claimed,
        token,
        controller.signal,
        adapter
      );
      switch (prepared.kind) {
        case "blocked":
        case "run_finished": {
          // 모델은 아무것도 받지 않았다. 서버 종료면 받은 깨우기를 모두 다시 넘기고, 아니면 막힘이나 사용자 취소대로 끝낸다.
          this.#active.delete(run.id);
          this.#pendingFinishes.set(run.agentId, {
            runId: run.id,
            result: isShutdown(controller.signal)
              ? "server_restart"
              : {
                  beforeModel:
                    prepared.kind === "blocked"
                      ? { blocked: prepared.reason }
                      : "cancelled",
                },
          });
          await this.#settle(run.agentId);
          return;
        }
        case "ok":
          break;
      }
      const raw = adapter
        ? await adapter.execute(prepared.request, {
            signal: controller.signal,
            emit: (activity) => this.#emit(run.id, activity),
          })
        : missingProvider;
      const parsed = runResultSchema.safeParse(isolateRunUsage(run.id, raw));
      if (parsed.success) result = parsed.data;
      else {
        diagnostic(
          "error",
          "runs.result-invalid",
          "the runtime returned an invalid result",
          { fields: { runId: run.id }, cause: parsed.error }
        );
        result = failed("프로바이더가 계약 밖의 종료 결과를 돌려주었습니다.");
      }
    } catch (error) {
      // 프로바이더 오류 내용은 공개 기록에 그대로 옮기지 않는다. 조직 폴더 확인 실패, 격리 실행 거절, 감독 실행기를 쓸 수 없어
      // 프로그램을 띄우지 않은 거절은 제품이 쓴 안내라 그대로 보인다.
      diagnostic(
        "error",
        "runs.runtime-failed",
        "the runtime ended with an error",
        { fields: { runId: run.id }, cause: error }
      );
      result = controller.signal.aborted
        ? cancelled
        : error instanceof WorkspaceIdentityError ||
            error instanceof IsolationError ||
            error instanceof TreeLaunchRefused
          ? failed(error.message)
          : failed("프로바이더가 오류로 끝났습니다.");
    } finally {
      this.#active.delete(run.id);
    }
    const shutDown = isShutdown(controller.signal);
    this.#pendingFinishes.set(run.agentId, {
      runId: run.id,
      // 서버 종료로 끝까지 하지 못한 실행 시도는 받은 깨우기를 다음 실행 시도에 다시 넘긴다. 프로바이더가 끝을 냈으면 그 결과다.
      result:
        shutDown && result.stopReason === "cancelled"
          ? "server_restart"
          : result,
    });
    await this.#settle(run.agentId);
    if (result.stopReason === "failed" && result.errorCode === "login_required")
      this.#onLoginRequired(run.provider);
  }

  /** 정산부터 프로바이더에 요청을 넘기기 직전까지(사유 다시 읽기·조립·연결 찾기·막힘 풀기·취소 관찰)가 모델을 부르기 전의 경계다. */
  async #prepare(
    claimed: ClaimedRun,
    token: string,
    signal: AbortSignal,
    adapter: RuntimeAdapter | undefined
  ): Promise<
    | { kind: "ok"; request: RunRequest }
    | { kind: "run_finished" }
    | { kind: "blocked"; reason: AgentRecoveryBlockReason }
  > {
    const { run } = claimed;
    const progress = (text: string) =>
      void this.#emit(run.id, { type: "progress", text });
    if (!claimed.wakeReasons.some((r) => r.kind === "intent_recovery"))
      return {
        kind: "ok",
        request: await this.#assemble(claimed, token, progress),
      };
    for (let attempt = 1; ; attempt++) {
      try {
        const listed = await listIntentsToSettle(this.#db, run);
        if (listed.kind === "blocked") return listed;
        // 이미 정산한 의도도 DB에 세야 모델 전 실패·서버 재시작이 한도를 되돌리지 않는다.
        if (!(await countSettleAttempt(this.#db, listed.recovered)))
          return { kind: "blocked", reason: "retry_exhausted" };
        if (listed.intents.length) {
          if (!this.#settleIntent)
            return { kind: "blocked", reason: "inconsistent_record" };
          void this.#emit(run.id, {
            type: "progress",
            text: `서버 재시작으로 남은 실행 의도 ${listed.intents.length}개를 모델보다 먼저 정산합니다.`,
          });
        }
        for (const intent of listed.intents) {
          const active =
            !signal.aborted && (await findActiveRun(this.#db, run.id));
          if (!active) return { kind: "run_finished" };
          const settled = await this.#settleIntent!(intent, active);
          if (settled.kind !== "settled") return settled;
        }
        const current = new Map(
          (await loadRunWakeReasons(this.#db, run.id)).map((r) => [r.wakeId, r])
        );
        const wakeReasons: WakeReason[] = [];
        for (const claimedReason of claimed.wakeReasons) {
          const reread = current.get(claimedReason.wakeId);
          if (reread === undefined)
            return { kind: "blocked", reason: "inconsistent_record" };
          wakeReasons.push(reread);
        }
        const request = await this.#assemble(
          { ...claimed, wakeReasons },
          token,
          progress
        );
        if (!adapter)
          throw new ServerOperationFailure(
            "PROVIDER_CONNECTION_MISSING",
            "provider connection is missing"
          );
        await this.#afterCommit(await resolveAgentRecovery(this.#db, run));
        if (signal.aborted) return { kind: "run_finished" };
        return { kind: "ok", request };
      } catch (error) {
        diagnostic(
          "error",
          "runs.intent-recovery-failed",
          "intent recovery failed",
          { fields: { runId: run.id, attempt }, cause: error }
        );
        if (attempt >= recoveryAttempts)
          return { kind: "blocked", reason: "retry_exhausted" };
        try {
          await delay(100 * 2 ** attempt, undefined, { signal });
        } catch (error) {
          if (signal.aborted) return { kind: "run_finished" };
          throw error;
        }
      }
    }
  }

  /** 저장이 계속 실패하면 실행 시도가 실행 중으로 남아 에이전트가 막히므로 몇 번 다시 시도한다. */
  async #finish(runId: string, result: Ending) {
    const source = { now: this.#now };
    for (let attempt = 1; ; attempt++) {
      try {
        return result === "server_restart"
          ? await interruptRun(this.#db, runId, source)
          : "beforeModel" in result
            ? await endRunBeforeModel(
                this.#db,
                runId,
                result.beforeModel,
                source
              )
            : await finishRun(this.#db, runId, result, source);
      } catch (error) {
        if (attempt >= 3) throw error;
        diagnostic(
          "error",
          "runs.finish-failed",
          "a run could not be finished; it is tried again",
          { fields: { runId, attempt }, cause: error }
        );
        await new Promise((r) => setTimeout(r, 100 * attempt));
      }
    }
  }

  /** 저장이 끝날 때까지 등록을 쥐므로, 부른 쪽이 기다리지 않아도 닫기가 기다린다. */
  #emit(runId: string, raw: unknown) {
    return track(this.#work, { kind: "run_activity", runId }, () =>
      this.#record(runId, raw)
    );
  }

  /** 허용한 공개 활동만 남긴다. 비공개·알 수 없는 값과 종료 뒤의 활동은 버린다. */
  async #record(runId: string, raw: unknown) {
    const activity = runtimeActivitySchema.safeParse(raw);
    if (!activity.success) {
      diagnostic(
        "warn",
        "runs.activity-dropped",
        "a non-public activity was dropped",
        { fields: { runId }, cause: activity.error }
      );
      return;
    }
    // 활동 기록이 실패해도 실행 시도는 계속한다.
    try {
      const event = await appendRunActivity(this.#db, runId, {
        source: "runtime",
        activity: activity.data,
      });
      if (event) this.#hub.publish(event);
    } catch (error) {
      diagnostic(
        "error",
        "runs.activity-unrecorded",
        "an activity could not be recorded",
        { fields: { runId }, cause: error }
      );
    }
  }
}

/** 사용량 숫자의 이상은 그 항목만 비우고 진단으로 남겨 실행 시도의 종료 사유·요약·다음 세션을 지킨다. 다른 계약 위반은 schema 검사가 거부한다. */
function isolateRunUsage(runId: string, raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || !("usage" in raw)) return raw;
  const { value, anomalies } = isolateUsageNumbers(raw.usage);
  for (const { field, reason } of anomalies)
    diagnostic(
      "warn",
      "runs.usage-unreported",
      "a usage number was left unreported",
      { fields: { runId, field, reason } }
    );
  return anomalies.length ? { ...raw, usage: value } : raw;
}
