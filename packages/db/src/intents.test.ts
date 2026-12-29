import { createHash, randomUUID } from "node:crypto";
import type { WakeReason } from "@babojubot/contracts";
import { ofKind, only } from "@babojubot/contracts/testing";
import { planOwnerMessage } from "@babojubot/core";
import { testFolders } from "@babojubot/process/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { controlAgent } from "./control.ts";
import { insertOwnerMessage } from "./conversations.ts";
import {
  acceptIntent,
  countSettleAttempt,
  findIntent,
  intentSettleAttemptLimit,
} from "./intents.ts";
import { createdOrganization } from "./organization-scene-support.ts";
import { updateProviderLimit } from "./providers.ts";
import { findAgentDetail } from "./run-views.ts";
import {
  claimNextRun,
  endRunBeforeModel,
  interruptRun,
  listAgentsWithPendingWakes,
} from "./runs.ts";
import { acquireTestDatabase, type OwnedTestDatabase } from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 DB에 질의하는 단계. */
    DATABASE_QUERY: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });
let t: OwnedTestDatabase;
beforeEach(async () => {
  t = await acquireTestDatabase(owner);
  await owner.step("DATABASE_QUERY", () =>
    updateProviderLimit(t.db, "fake", 0)
  );
});

const source = { newId: randomUUID, now: () => new Date() };
const kinds = (reasons: WakeReason[] | undefined) =>
  (reasons ?? []).map((r) => r.kind);

/** Lead의 실행 시도가 의도 하나를 수락한 채 서버 재시작으로 끝나고, 복구 깨우기를 받은 다음 실행 시도가 시작된 상태. */
async function recovering() {
  const {
    creation,
    lead,
    organizationId: orgId,
    claim,
  } = await createdOrganization({
    db: t.db,
    owner,
    source,
    firstEnd: {
      stopReason: "completed",
      error: null,
      summary: null,
      usage: null,
      nextSession: null,
    },
  });
  const say = async (body: string) => {
    const plan = planOwnerMessage(
      { organizationId: orgId, agents: creation.agents },
      creation.defaultConversation,
      { body, delivery: "next_run" },
      source
    );
    expect(
      (
        await owner.step("DATABASE_QUERY", () =>
          insertOwnerMessage(t.db, plan, { steerable: () => false })
        )
      ).kind
    ).toBe("ok");
  };
  await say("일 시작");
  const first = await claim();
  const request = JSON.stringify({ params: {}, body: { body: "답장" } });
  const accepted = ofKind(
    await owner.step("DATABASE_QUERY", () =>
      acceptIntent(
        t.db,
        { id: first.run.id },
        {
          key: "k-1",
          tool: "send_message",
          request,
          digest: createHash("sha256").update(request).digest("hex"),
          source: null,
        }
      )
    ),
    "accepted",
    "the first intent"
  );
  await owner.step("DATABASE_QUERY", () =>
    interruptRun(t.db, first.run.id, source)
  );
  const second = await claim();
  expect(kinds(second.wakeReasons)).toEqual([
    "owner_message",
    "intent_recovery",
  ]);
  const recovery = only(
    second.wakeReasons.filter((reason) => reason.kind === "intent_recovery"),
    "the recovery wake"
  );
  return {
    orgId,
    lead,
    claim,
    say,
    second,
    intentId: accepted.intent.id,
    intentRecoveryWakeId: recovery.wakeId,
  };
}

describe("a run that ends before the model", () => {
  it("keeps the recovery wake and its pending intents when the owner cancels during recovery, while the other inputs follow the cancel contract", async () => {
    const { orgId, lead, claim, second, intentId, intentRecoveryWakeId } =
      await recovering();
    expect(
      (
        await owner.step("DATABASE_QUERY", () =>
          controlAgent(t.db, orgId, lead.id, "pause")
        )
      ).kind
    ).toBe("ok");
    const ended = await owner.step("DATABASE_QUERY", () =>
      endRunBeforeModel(t.db, second.run.id, "cancelled", source)
    );
    expect(
      ended.kind === "ok"
        ? {
            kind: ended.kind,
            value: ended.value,
            events: ended.after.events.map((event) =>
              event.type === "run.finished"
                ? {
                    type: event.type,
                    payload: {
                      stopReason: event.payload.stopReason,
                      requeuedWakeIds: event.payload.requeuedWakeIds,
                    },
                  }
                : event
            ),
          }
        : { kind: ended.kind, reason: ended.reason }
    ).toEqual({
      kind: "ok",
      value: "ended",
      events: [
        {
          type: "run.finished",
          payload: {
            stopReason: "cancelled",
            requeuedWakeIds: [intentRecoveryWakeId],
          },
        },
      ],
    });
    expect(
      (await owner.step("DATABASE_QUERY", () => findIntent(t.db, intentId)))
        ?.status
    ).toBe("accepted");
    // 일시정지 동안에는 받지 않고, 재개하면 복구 깨우기만 다시 받는다(사용자 메시지는 취소된 실행 시도의 입력이라 다시 보내지 않음).
    expect(
      await owner.step("DATABASE_QUERY", () =>
        claimNextRun(t.db, lead.id, { tokenDigest: randomUUID(), source })
      )
    ).toBeUndefined();
    await owner.step("DATABASE_QUERY", () =>
      controlAgent(t.db, orgId, lead.id, "resume")
    );
    const resumed = await claim();
    expect(kinds(resumed.wakeReasons)).toEqual(["intent_recovery"]);
  });

  it("requeues every input when recovery is blocked, keeps the agent out of admission until the owner retries, and resets the attempt count on retry", async () => {
    const { orgId, lead, claim, say, second, intentId } = await recovering();
    for (let i = 0; i < intentSettleAttemptLimit; i++)
      expect(
        await owner.step("DATABASE_QUERY", () =>
          countSettleAttempt(t.db, [intentId])
        )
      ).toBe(true);
    expect(
      await owner.step("DATABASE_QUERY", () =>
        countSettleAttempt(t.db, [intentId])
      )
    ).toBe(false);
    const ended = await owner.step("DATABASE_QUERY", () =>
      endRunBeforeModel(
        t.db,
        second.run.id,
        { blocked: "retry_exhausted" },
        source
      )
    );
    expect(
      ended.kind === "ok"
        ? ended.after.events.map((event) => event.type)
        : ended
    ).toEqual(["run.finished", "agent.recovery_blocked"]);
    const detail = await owner.step("DATABASE_QUERY", () =>
      findAgentDetail(t.db, orgId, lead.id)
    );
    expect(
      detail?.recovery
        ? { state: detail.recovery.state, reason: detail.recovery.reason }
        : detail?.recovery
    ).toEqual({ state: "blocked", reason: "retry_exhausted" });
    await say("막힌 동안");
    expect(
      await owner.step("DATABASE_QUERY", () =>
        claimNextRun(t.db, lead.id, { tokenDigest: randomUUID(), source })
      )
    ).toBeUndefined();
    expect(
      await owner.step("DATABASE_QUERY", () =>
        listAgentsWithPendingWakes(t.db, { organizationId: orgId })
      )
    ).toEqual([]);

    expect(
      (
        await owner.step("DATABASE_QUERY", () =>
          controlAgent(t.db, orgId, lead.id, "recover")
        )
      ).kind
    ).toBe("ok");
    expect(
      (
        await owner.step("DATABASE_QUERY", () =>
          findAgentDetail(t.db, orgId, lead.id)
        )
      )?.recovery?.state
    ).toBe("retrying");
    expect(
      await owner.step("DATABASE_QUERY", () =>
        countSettleAttempt(t.db, [intentId])
      )
    ).toBe(true);
    const resumed = await claim();
    expect(kinds(resumed.wakeReasons)).toEqual([
      "owner_message",
      "intent_recovery",
      "owner_message",
    ]);
  });
});
