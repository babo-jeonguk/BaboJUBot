import { randomUUID } from "node:crypto";
import { only, present } from "@babojubot/contracts/testing";
import {
  planOrganizationCreation,
  type HarnessLibraryContents,
} from "@babojubot/core";
import { testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import { listApprovals } from "./approvals.ts";
import {
  findOrganization,
  insertOrganizationCreation,
  listOrganizationEvents,
  updateApprovalPolicy,
} from "./organizations.ts";
import { claimNextRun } from "./runs.ts";
import {
  acquireTestDatabase,
  queuedOn,
  setOrganizationStage,
} from "./testing.ts";
import { addWorker } from "./workers.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 DB에 질의하는 단계. */
    DATABASE_QUERY: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });
const source = { newId: randomUUID, now: () => new Date() };
const library: HarnessLibraryContents = {
  roles: new Map([
    [
      "researcher",
      {
        label: "연구원",
        agent: "worker",
        skills: [],
        files: [],
        heartbeatMinutes: 30,
      },
    ],
  ]),
  templates: new Map(),
};

it("judges a new worker by the policy under the organization's lock, not by the one read before it", async () => {
  const { db } = await acquireTestDatabase(owner);
  const query = <T>(ask: () => Promise<T>) => owner.step("DATABASE_QUERY", ask);
  const creation = planOrganizationCreation(
    { name: "조직", goal: "목표", lead: { provider: "fake", model: null } },
    { files: [] },
    source
  );
  await query(() => insertOrganizationCreation(db, creation));
  const lead = only(creation.agents, "the Lead of the creation plan");
  const organization = lead.organizationId;
  await query(() => setOrganizationStage(db, organization, "researching"));
  const claimed = await query(() =>
    claimNextRun(db, lead.id, { tokenDigest: randomUUID(), source })
  );
  const { run: leadRun } = present(claimed, "the creation run");
  const run = { id: leadRun.id, agentRole: lead.role };

  // 도구 경로의 접수를 거치지 않으므로 두 일 모두 조직 행을 한 번만 잠근다.
  const [policy, added] = await queuedOn(owner, db, { organization }, [
    () =>
      query(() => updateApprovalPolicy(db, organization, { addWorker: true })),
    () =>
      query(() =>
        addWorker(
          db,
          run,
          { role: "researcher" },
          {
            library,
            connections: [],
            source,
            activity: {
              source: "control_plane",
              activity: {
                type: "org_tool",
                tool: "add_worker",
                summary: "작업자 추가: researcher",
              },
            },
          }
        )
      ),
  ]);

  expect(policy.kind).toBe("ok");
  const requests = await query(() => listApprovals(db, organization));
  expect(requests).toEqual([
    expect.objectContaining({
      kind: "add_worker",
      status: "pending",
      requestedByAgentId: lead.id,
    }),
  ]);
  expect(added).toMatchObject({
    kind: "ok",
    value: {
      status: "pending_approval",
      approval: { id: only(requests, "the approval request").id },
    },
  });
  const stored = await query(() => findOrganization(db, organization));
  expect(stored?.agents.map((agent) => agent.id)).toEqual([lead.id]);
  const events = await query(() => listOrganizationEvents(db, organization));
  expect(events.map((event) => event.type).slice(-3)).toEqual([
    "organization.approval_policy_changed",
    "approval.requested",
    "run.activity",
  ]);
});
