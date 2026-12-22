import { expect, it } from "vitest";
import type { RunRequest, SessionState } from "@babojubot/contracts";
import { testFolders } from "@babojubot/process/testing";
import { callPlanOf } from "./call-plans.ts";
import { createClaudeProvider } from "./claude.ts";
import { request, requestReadsAfterPlan } from "./test-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** Claude 계획 시험의 폴더가 만들어지기까지. */
    CLAUDE_PLAN_HOME: Record<string, never>;
    /** 계획대로 시작한 호출이 끝나기까지. */
    CLAUDE_PLAN_RUN: Record<string, never>;
  }
}

const folders = testFolders({ tier: "quick" });

async function claude() {
  const dataDir = await folders.within(
    folders.make("babojubot-claude-plan-"),
    "CLAUDE_PLAN_HOME"
  );
  return createClaudeProvider({ dataDir }).adapter;
}

const planOf = (
  adapter: Awaited<ReturnType<typeof claude>>,
  input: RunRequest
) => {
  const plan = callPlanOf(adapter, input);
  if (!plan) throw new Error("Claude published no plan");
  return plan;
};

it("plans no follow-up attempt only for a request without a previous session, judged from the request alone", async () => {
  const adapter = await claude();
  expect(planOf(adapter, request()).followUp).toBe("none");
  // 이어 갈 세션이 있으면, 그 id가 이어 갈 수 없는 값이어도 새 세션으로 다시 시작할 수 있다.
  const sessions: SessionState[] = [{ id: "a-session" }, { id: 3 }, {}];
  for (const previousSession of sessions)
    expect(planOf(adapter, { ...request(), previousSession }).followUp).toBe(
      "possible"
    );
});

it("runs a planned call without reading the request after planning", async () => {
  const adapter = await claude();
  const watched = requestReadsAfterPlan({
    ...request(),
    execution: "container" as const,
  });
  const plan = planOf(adapter, watched.proxy);
  watched.planned();
  const result = await folders.within(
    folders.acquire(
      () =>
        plan.run({
          signal: new AbortController().signal,
          emit: async () => {},
        }),
      "ends by itself",
      "a planned Claude call"
    ),
    "CLAUDE_PLAN_RUN"
  );
  expect(watched.reads).toEqual([]);
  expect(result).toMatchObject({
    stopReason: "failed",
    summary: null,
    usage: null,
    nextSession: null,
  });
});
