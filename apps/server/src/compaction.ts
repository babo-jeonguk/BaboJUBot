import { relayIdentityHeaders } from "@babojubot/runtime";
import { completeStored, type AfterCommitDeps } from "./after-commit.ts";
import { repeatOn, type Clock } from "@babojubot/process";
import express from "express";
import {
  type OrgToolName,
  type RuntimeAdapter,
  type SessionState,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import {
  claimCompaction,
  compactionLeaseActive,
  finishCompaction,
  listCompactionCandidates,
  StoredContractError,
  recoverCompactions,
  type Database,
} from "@babojubot/db";
import { sessionIn, type Placement } from "./isolation.ts";
import { RerunLoop } from "./rerun-loop.ts";
import { ServerOperationFailure } from "./server-operation-failure.ts";
import { issueRunToken, digestRunToken } from "./run-token.ts";
import { track, type ServerWork, type WorkName } from "./server-work.ts";
import { mcpRoutes, requestCallers } from "./mcp.ts";

/** 압축은 화면에서 취소할 수 없고 끝날 때까지 그 에이전트의 실행 시도를 막으므로 서버 시계로 시간을 제한한다. */
export const compactionTimeLimitMs = 15 * 60 * 1000;

/** 압축 하나하나의 일(정기 확인은 따로다). */
const compactionWork = ({ kind }: WorkName) =>
  kind === "compaction" || kind === "lease_check";

/** Maintenance has a separate, list-only credential and never creates a Run or Event. */
export class CompactionScheduler {
  readonly tokens = new Map<
    string,
    { id: string; tools: OrgToolName[]; organizationId: string }
  >();
  readonly controllers = new Map<string, AbortController>();
  private readonly loop = new RerunLoop(
    () =>
      this.options.work.begin({ kind: "periodic_check", check: "compactions" }),
    () => this.sweep(),
    (error) =>
      diagnostic(
        "error",
        "compaction.maintenance-failed",
        "maintenance failed",
        { cause: error }
      )
  );
  private settlements = new Map<
    string,
    {
      ok: boolean;
      nextSession: SessionState | null;
    }
  >();
  private stopChecking: (() => void) | undefined;
  private closed = false;
  private readonly options: {
    db: Database;
    providers: ReadonlyMap<string, RuntimeAdapter>;
    /** 저장 뒤 할 일(`completeStored`)에만 넘긴다. */
    dispatcher: AfterCommitDeps["dispatcher"];
    hub: AfterCommitDeps["hub"];
    now: () => Date;
    place: (provider: string) => Promise<Placement>;
    work: ServerWork;
    clock: Clock;
  };
  constructor(options: CompactionScheduler["options"]) {
    this.options = options;
  }
  router() {
    const router = express.Router();
    const leases = requestCallers<{ tools: OrgToolName[] }>();
    router.use(async (req, res, next) => {
      const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
      const entry = token && this.tokens.get(digestRunToken(token));
      if (!entry) return next("router");
      // 격리 실행의 중계를 거친 요청은 그 조직의 세션 정비 중계에서 온 것이어야 한다.
      const relayOrganization = req.headers[relayIdentityHeaders.organization];
      if (
        relayOrganization !== undefined &&
        (relayOrganization !== entry.organizationId ||
          req.headers[relayIdentityHeaders.run] !== undefined)
      ) {
        res.status(401).json({ error: { code: "invalid_token" } });
        return;
      }
      if (
        req.path !== "/mcp" ||
        !(await compactionLeaseActive(this.options.db, entry.id))
      ) {
        res.status(403).json({ error: { code: "forbidden" } });
        return;
      }
      leases.admit(req, entry);
      next();
    });
    mcpRoutes(
      router,
      leases.of,
      async () => ({ status: 403, value: { error: { code: "forbidden" } } }),
      async (lease) => lease.tools
    );
    return router;
  }
  async recover() {
    await recoverCompactions(this.options.db);
  }
  start() {
    this.stopChecking = this.options.work.every("compactions", 1000, () =>
      this.loop.request()
    );
  }
  private async sweep() {
    const { db, providers } = this.options;
    const supported = [...providers]
      .filter(
        ([, adapter]) => adapter.capabilities.precompact && adapter.precompact
      )
      .map(([id]) => id);
    if (!supported.length) return;
    await this.settle();
    for (const candidate of await listCompactionCandidates(db)) {
      if (this.closed) return;
      const lease = await this.claim(candidate, supported);
      if (!lease) continue;
      if (this.closed) {
        this.settlements.set(lease.id, { ok: false, nextSession: null });
        await this.settle();
        return;
      }
      void track(
        this.options.work,
        { kind: "compaction", leaseId: lease.id },
        () => this.execute(lease)
      );
    }
  }
  /** 깨진 기록 하나는 그 세션의 압축만 막는다(진단은 읽는 쪽이 남긴다). 다른 세션의 차례는 이어진다. */
  private async claim(
    candidate: Parameters<typeof claimCompaction>[1],
    supported: readonly string[]
  ) {
    const { db, now } = this.options;
    try {
      return await claimCompaction(db, candidate, now(), supported);
    } catch (error) {
      if (!(error instanceof StoredContractError)) throw error;
      return undefined;
    }
  }
  private async execute(
    lease: NonNullable<Awaited<ReturnType<typeof claimCompaction>>>
  ) {
    const { db, providers, place, work, clock } = this.options;
    const leaseCheck = { kind: "lease_check", leaseId: lease.id } as const;
    const { token, digest } = issueRunToken(),
      controller = new AbortController();
    this.tokens.set(digest, {
      id: lease.id,
      tools: lease.tools,
      organizationId: lease.organizationId,
    });
    this.controllers.set(lease.id, controller);
    const limit = clock.setTimeout(
      () => controller.abort(),
      compactionTimeLimitMs
    );
    const stopChecking = repeatOn(clock, 250, () => {
      void track(work, leaseCheck, () =>
        compactionLeaseActive(db, lease.id)
          .then((active) => {
            if (!active) controller.abort();
          })
          .catch((error: unknown) => {
            diagnostic(
              "error",
              "compaction.lease-check-failed",
              "the lease check failed; stopping the compaction",
              { cause: error }
            );
            controller.abort();
          })
      );
    });
    // 멈춘 뒤의 답은 쓸 곳이 없다. 프로바이더가 늦게 끝나도 그동안 다시 묻지 않는다.
    controller.signal.addEventListener("abort", stopChecking, { once: true });
    let result: { ok: boolean; nextSession: SessionState | null } = {
      ok: false,
      nextSession: null,
    };
    try {
      // 중단 신호 뒤의 성공 보고도 버리지 않는다. 압축은 이미 끝났고, 저장할 세션의 누적 비용을 버리면 압축 비용이 다음 실행 시도에 잡힌다.
      const adapter = providers.get(lease.provider);
      if (!adapter?.precompact)
        throw new ServerOperationFailure(
          "PROVIDER_CONNECTION_MISSING",
          "the provider connection of the claimed compaction is missing"
        );
      const placement = await place(lease.provider);
      const session = sessionIn(placement.execution, lease.session);
      if (session)
        result = await adapter.precompact(
          {
            session,
            access: { toolsBaseUrl: placement.toolsBaseUrl, token },
            organizationId: lease.organizationId,
            execution: placement.execution,
          },
          controller.signal
        );
      else
        diagnostic(
          "info",
          "compaction.session-elsewhere",
          "the session was made in the other execution environment; it is kept and not compacted",
          {
            fields: {
              leaseId: lease.id,
              sessionExecution: lease.session.execution,
              execution: placement.execution,
            },
          }
        );
    } catch (error) {
      diagnostic(
        "error",
        "compaction.provider-failed",
        "the provider's compaction failed",
        { cause: error }
      );
      /* Provider failures stay out of Run activity; the server log keeps only the failure code. */
    } finally {
      stopChecking();
      clock.clearTimeout(limit);
      this.tokens.delete(digest);
      this.controllers.delete(lease.id);
    }
    this.settlements.set(lease.id, result);
    await this.settle();
    await work.idle(
      (name) => name.kind === "lease_check" && name.leaseId === lease.id
    );
  }
  private settling: Promise<void> | undefined;
  private async settle() {
    while (this.settling) await this.settling;
    // 정산을 시작하기 전에 진행 중으로 표시한다. 그 사이 다시 불린 정산은 이 정산이 끝나기를 기다린다.
    const settling = Promise.withResolvers<void>();
    this.settling = settling.promise;
    try {
      for (const [id, result] of this.settlements) {
        try {
          const stored = await finishCompaction(this.options.db, id, result);
          this.settlements.delete(id);
          if (!this.closed && stored)
            await completeStored(this.options, stored);
        } catch (error) {
          diagnostic(
            "error",
            "compaction.settlement-failed",
            "the settlement failed; it is tried again without sending compact again",
            { cause: error }
          );
        }
      }
    } finally {
      this.settling = undefined;
      settling.resolve();
    }
  }
  async close() {
    this.closed = true;
    this.stopChecking?.();
    for (const controller of this.controllers.values()) controller.abort();
    await this.loop.close();
    await this.options.work.idle(compactionWork);
    await this.settle();
  }
}
