import { randomUUID } from "node:crypto";
import {
  defaultAgentAppearance,
  defaultHeartbeatMinutes,
  faceColors,
} from "@babojubot/contracts";
import { ofKind, only, present } from "@babojubot/contracts/testing";
import {
  instructionsBundleVersion,
  planOrganizationCreation,
} from "@babojubot/core";
import { neverAborted, testFolders } from "@babojubot/process/testing";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { beforeEach, describe, expect, it } from "vitest";
import {
  findOrganization,
  insertOrganizationCreation,
  listOrganizationEvents,
  listOrganizations,
  readNetworkPolicy,
  updateNetworkPolicy,
} from "./organizations.ts";
import { migrateDatabase } from "./client.ts";
import { updateAgentProfile } from "./agents.ts";
import { findAgentInstructions } from "./harness.ts";
import {
  acquireTestDatabase,
  databaseBefore,
  type OwnedTestDatabase,
  databaseRefusal,
  lockWaiting,
  queuedOn,
} from "./testing.ts";
import { updateProviderLimit } from "./providers.ts";
import { listAgentsWithPendingWakes } from "./runs.ts";
import { agents, organizations, wakes } from "./schema.ts";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { watchDiagnostics } from "@babojubot/process/test-support";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 DB에 질의하는 단계. */
    DATABASE_QUERY: Record<string, never>;
    /** 조직 잠금 밖의 연결을 여는 단계. */
    ORGANIZATIONS_CLIENT_OPEN: Record<string, never>;
    /** 조직 잠금 밖의 연결을 닫는 단계. */
    ORGANIZATIONS_CLIENT_CLOSE: Record<string, never>;
    /** 조직 잠금 밖의 연결이 이름을 먼저 잡기까지. */
    ORGANIZATIONS_LOCK_HELD: Record<string, never>;
    /** 잠금을 기다리는 이름 변경의 도착을 기다리는 단계. */
    ORGANIZATIONS_LOCK_WAIT: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });
let t: OwnedTestDatabase;
beforeEach(async () => {
  t = await acquireTestDatabase(owner);
  // 한 검사가 진행 중인 실행 시도를 여럿 남긴다. 가짜 연결의 동시 실행 상한을 풀어 서로 막지 않게 한다.
  await owner.step("DATABASE_QUERY", () =>
    updateProviderLimit(t.db, "fake", 0)
  );
});

const plan = (name: string, completionCriteria?: string) =>
  planOrganizationCreation(
    {
      name,
      goal: `${name}의 목표`,
      completionCriteria,
      lead: { provider: "fake", model: null },
    },
    { files: leadFiles },
    {
      newId: randomUUID,
      now: () => new Date(),
    }
  );
const leadFiles = ["AGENTS.md", "SOUL.md"].map((path) => ({
  path,
  content: `${path} 내용`,
  source: `roles/lead/${path}`,
  sourceDigest: "d",
}));

const leadOf = (creation: ReturnType<typeof plan>) =>
  only(creation.agents, "the Lead of the creation plan");

const agentOf = (
  creation: ReturnType<typeof plan>,
  overrides: {
    name?: string;
    appearance?: ReturnType<typeof defaultAgentAppearance>;
  } = {}
) => {
  const lead = leadOf(creation);
  return {
    id: lead.id,
    organizationId: lead.organizationId,
    role: lead.role,
    name: overrides.name ?? lead.name,
    appearance: overrides.appearance ?? defaultAgentAppearance(lead.id),
    provider: lead.provider,
    model: lead.model,
    createdAt: lead.createdAt,
  };
};

const organizationDetailOf = (
  creation: ReturnType<typeof plan>,
  overrides: {
    name?: string;
    appearance?: ReturnType<typeof defaultAgentAppearance>;
  } = {}
) => ({
  ...creation.organization,
  agents: [agentOf(creation, overrides)],
});

const agentDetailOf = (
  creation: ReturnType<typeof plan>,
  overrides: {
    name?: string;
    appearance?: ReturnType<typeof defaultAgentAppearance>;
  } = {}
) => {
  const lead = leadOf(creation);
  return {
    id: lead.id,
    organizationId: lead.organizationId,
    role: lead.role,
    name: overrides.name ?? lead.name,
    appearance: overrides.appearance ?? defaultAgentAppearance(lead.id),
    provider: lead.provider,
    model: lead.model,
    createdAt: lead.createdAt,
    status: "idle" as const,
    paused: false,
    instructionsBundleVersion: instructionsBundleVersion(
      creation.instructionCopies
    ),
    heartbeat: {
      enabled: false,
      intervalMinutes: defaultHeartbeatMinutes,
      roleDefaultMinutes: defaultHeartbeatMinutes,
      nextAt: null,
    },
    recentRuns: [],
    queuedMessageCount: 0,
    recovery: null,
  };
};

const instructionsOf = (creation: ReturnType<typeof plan>) => ({
  agentId: leadOf(creation).id,
  bundleVersion: instructionsBundleVersion(creation.instructionCopies),
  copies: [...creation.instructionCopies].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  ),
});

describe("organization records", () => {
  it("re-running migrations is a no-op", async () => {
    await expect(
      owner.step("DATABASE_QUERY", () => migrateDatabase(t.db))
    ).resolves.toBeUndefined();
  });

  it("stores the organization, its Lead and the Event together", async () => {
    const creation = plan("조직 A");
    const created = await owner.step("DATABASE_QUERY", () =>
      insertOrganizationCreation(t.db, creation)
    );
    const { value, after } = ofKind(created, "ok", "the creation");
    expect(value).toEqual(organizationDetailOf(creation));
    expect(after.woken).toEqual([creation.wake.agentId]);
    const event = only(after.events, "the Event of the creation");

    expect({
      organizationId: event.organizationId,
      type: event.type,
      payload: event.payload,
    }).toEqual({
      organizationId: creation.organization.id,
      type: "organization.created",
      payload: creation.event.payload,
    });
    expect(event.id).toBeGreaterThan(0);
    const detail = await owner.step("DATABASE_QUERY", () =>
      findOrganization(t.db, creation.organization.id)
    );
    expect(detail).toEqual(organizationDetailOf(creation));
    expect(detail?.agents.map((a) => a.role)).toEqual(["lead"]);
    expect(
      await owner.step("DATABASE_QUERY", () =>
        listOrganizationEvents(t.db, creation.organization.id)
      )
    ).toEqual([event]);
    expect(
      (await owner.step("DATABASE_QUERY", () => listOrganizations(t.db))).map(
        (o) => o.id
      )
    ).toEqual([creation.organization.id]);
  });

  it("stores the owner's criteria and queues one creation wake for the Lead", async () => {
    const creation = plan("조직 깨우기", "WER 10% 이하");
    await owner.step("DATABASE_QUERY", () =>
      insertOrganizationCreation(t.db, creation)
    );
    expect(
      await owner.step("DATABASE_QUERY", () =>
        findOrganization(t.db, creation.organization.id)
      )
    ).toEqual(organizationDetailOf(creation));
    const lead = leadOf(creation);
    expect(
      await owner.step("DATABASE_QUERY", () => listAgentsWithPendingWakes(t.db))
    ).toEqual([lead.id]);
    // 조직 생성은 깨우기 하나만 만든다.
    expect(
      await owner.step("DATABASE_QUERY", () =>
        databaseRefusal(
          t.db.insert(wakes).values({
            ...creation.wake,
            id: randomUUID(),
            createdAt: new Date(),
          })
        )
      )
    ).toEqual({
      code: "23505",
      constraint: "wakes_one_organization_created_per_organization",
      table: "wakes",
      column: undefined,
    });
  });

  it("rolls everything back when one write fails", async () => {
    const creation = plan("조직 B");
    // A second Lead in the same organization violates the one-Lead constraint.
    const lead = leadOf(creation);
    const broken = {
      ...creation,
      agents: [lead, { ...lead, id: randomUUID() }],
    };

    expect(
      await owner.step("DATABASE_QUERY", () =>
        databaseRefusal(insertOrganizationCreation(t.db, broken))
      )
    ).toEqual({
      code: "23505",
      constraint: "agents_one_lead_per_organization",
      table: "agents",
      column: undefined,
    });
    expect(
      await owner.step("DATABASE_QUERY", () =>
        findOrganization(t.db, creation.organization.id)
      )
    ).toBeUndefined();
    expect(
      await owner.step("DATABASE_QUERY", () =>
        listOrganizationEvents(t.db, creation.organization.id)
      )
    ).toEqual([]);
  });

  it("stores the Lead's own instruction copies with the organization or not at all", async () => {
    const creation = plan("조직 사본");
    const role = present(creation.instructionCopies[0], "an instruction copy");
    // 같은 에이전트의 같은 경로 사본은 둘일 수 없다.
    const broken = {
      ...creation,
      instructionCopies: [role, { ...role, id: randomUUID() }],
    };
    expect(
      await owner.step("DATABASE_QUERY", () =>
        databaseRefusal(insertOrganizationCreation(t.db, broken))
      )
    ).toEqual({
      code: "23505",
      constraint: "instruction_copies_agent_path_unique",
      table: "instruction_copies",
      column: undefined,
    });
    expect(
      await owner.step("DATABASE_QUERY", () =>
        findOrganization(t.db, creation.organization.id)
      )
    ).toBeUndefined();

    await owner.step("DATABASE_QUERY", () =>
      insertOrganizationCreation(t.db, creation)
    );
    const lead = leadOf(creation);
    expect(
      await owner.step("DATABASE_QUERY", () =>
        findAgentInstructions(t.db, creation.organization.id, lead.id)
      )
    ).toEqual(instructionsOf(creation));
  });

  it("refuses a second Lead for an existing organization", async () => {
    const creation = plan("조직 C");
    await owner.step("DATABASE_QUERY", () =>
      insertOrganizationCreation(t.db, creation)
    );
    const lead = leadOf(creation);
    expect(
      await owner.step("DATABASE_QUERY", () =>
        databaseRefusal(
          t.db.insert(agents).values({
            ...lead,
            id: randomUUID(),
            name: "두 번째 Lead",
            createdAt: new Date(),
          })
        )
      )
    ).toEqual({
      code: "23505",
      constraint: "agents_one_lead_per_organization",
      table: "agents",
      column: undefined,
    });
  });

  it("rejects a stage outside the lifecycle", async () => {
    const { organization } = plan("조직 D");
    expect(
      await owner.step("DATABASE_QUERY", () =>
        databaseRefusal(
          t.db.insert(organizations).values({
            ...organization,
            stage: sql`'unknown'`,
            createdAt: new Date(),
          })
        )
      )
    ).toEqual({
      code: "23514",
      constraint: "organizations_stage_check",
      table: "organizations",
      column: undefined,
    });
  });

  it("treats a malformed organization ID as not found", async () => {
    expect(
      await owner.step("DATABASE_QUERY", () =>
        findOrganization(t.db, "not-a-uuid")
      )
    ).toBeUndefined();
  });

  it("changes an agent's name and face inside its own organization only", async () => {
    const a = plan("이름 조직 A");
    const b = plan("이름 조직 B");
    await owner.step("DATABASE_QUERY", () =>
      insertOrganizationCreation(t.db, a)
    );
    await owner.step("DATABASE_QUERY", () =>
      insertOrganizationCreation(t.db, b)
    );
    const leadA = leadOf(a);
    const leadB = leadOf(b);
    const orgA = a.organization.id;
    // 바꿀 얼굴은 지금(ID에서 정한 기본) 얼굴과 반드시 다르다: 색을 지금과 다른 값으로 둔다. 고정 얼굴은 매번 새 ID의 기본
    // 얼굴과 우연히 같아 바뀐 것이 없게 될 수 있다.
    const current = defaultAgentAppearance(leadA.id);
    const face = {
      ...current,
      color: present(
        faceColors.find((color) => color !== current.color),
        "another color"
      ),
    };

    // 다른 조직의 에이전트는 없는 에이전트와 같다.
    expect(
      await owner.step("DATABASE_QUERY", () =>
        updateAgentProfile(t.db, orgA, leadB.id, { name: "가로채기" })
      )
    ).toEqual({ kind: "refused", reason: "not_found" });
    const changed = await owner.step("DATABASE_QUERY", () =>
      updateAgentProfile(t.db, orgA, leadA.id, {
        name: "총괄",
        appearance: face,
      })
    );
    const { kind, value, after } = ofKind(changed, "ok", "the profile change");
    expect({
      kind,
      value,
      events: after.events.map((event) => {
        switch (event.type) {
          case "agent.profile_changed":
            return {
              organizationId: event.organizationId,
              type: event.type,
              payload: event.payload,
            };
          default:
            return event;
        }
      }),
    }).toEqual({
      kind: "ok",
      value: agentDetailOf(a, { name: "총괄", appearance: face }),
      events: [
        {
          organizationId: orgA,
          type: "agent.profile_changed",
          payload: {
            by: "owner",
            agentId: leadA.id,
            name: { from: leadA.name, to: "총괄" },
            appearance: face,
          },
        },
      ],
    });
    const unchanged = await owner.step("DATABASE_QUERY", () =>
      updateAgentProfile(t.db, orgA, leadA.id, { appearance: face })
    );
    expect(unchanged).toEqual({
      kind: "ok",
      value: agentDetailOf(a, { name: "총괄", appearance: face }),
      after: { events: [] },
    });
    expect(
      (await owner.step("DATABASE_QUERY", () => findOrganization(t.db, orgA)))
        ?.agents
    ).toEqual([agentOf(a, { name: "총괄", appearance: face })]);
    expect(
      (
        await owner.step("DATABASE_QUERY", () =>
          findOrganization(t.db, b.organization.id)
        )
      )?.agents
    ).toEqual([agentOf(b)]);
  });

  it("shows the default face when the stored face is not a current preset", async () => {
    const creation = plan("옛 얼굴 조직");
    await owner.step("DATABASE_QUERY", () =>
      insertOrganizationCreation(t.db, creation)
    );
    const lead = leadOf(creation);
    // 옛 얼굴은 지금 타입으로는 만들 수 없으므로, 저장된 그대로 SQL로 넣는다.
    await owner.step("DATABASE_QUERY", () =>
      t.db.execute(
        sql`update agents set appearance = ${JSON.stringify({ color: "neon" })}::jsonb where id = ${lead.id}`
      )
    );
    expect(
      (
        await owner.step("DATABASE_QUERY", () =>
          findOrganization(t.db, creation.organization.id)
        )
      )?.agents[0]?.appearance
    ).toEqual(defaultAgentAppearance(lead.id));
  });
});

describe("agent names", () => {
  const withWorker = async (name: string, workerName: string) => {
    const creation = plan(name);
    await owner.step("DATABASE_QUERY", () =>
      insertOrganizationCreation(t.db, creation)
    );
    const worker = {
      id: randomUUID(),
      organizationId: creation.organization.id,
      role: "worker" as const,
      name: workerName,
      provider: "fake",
      createdAt: new Date(),
    };
    await owner.step("DATABASE_QUERY", () =>
      t.db.insert(agents).values(worker)
    );
    return {
      orgId: creation.organization.id,
      lead: leadOf(creation),
      worker,
    };
  };
  const namesOf = async (orgId: string) =>
    (
      await owner.step("DATABASE_QUERY", () => findOrganization(t.db, orgId))
    )?.agents.map((a) => a.name);

  it("refuses a second agent whose name differs only in case, but not in another organization", async () => {
    const { orgId } = await withWorker("이름 index 조직", "Analyst 1");
    expect(
      await owner.step("DATABASE_QUERY", () =>
        databaseRefusal(
          t.db.insert(agents).values({
            id: randomUUID(),
            organizationId: orgId,
            role: "worker",
            name: "analyst 1",
            provider: "fake",
            createdAt: new Date(),
          })
        )
      )
    ).toEqual({
      code: "23505",
      constraint: "agents_organization_name_unique",
      table: "agents",
      column: undefined,
    });
    const other = await withWorker("다른 이름 index 조직", "analyst 1");
    expect(await namesOf(other.orgId)).toEqual(["Research Lead", "analyst 1"]);
  });

  it("gives one of two concurrent renames to the same name and refuses the other", async () => {
    const { orgId, lead, worker } = await withWorker(
      "이름 경합 조직",
      "Analyst 1"
    );
    const renames = (agent: string, name: string) => () =>
      owner.step("DATABASE_QUERY", () =>
        updateAgentProfile(t.db, orgId, agent, { name })
      );
    const [first, second] = await queuedOn(
      owner,
      t.db,
      { organization: orgId },
      [renames(lead.id, "Analyst 2"), renames(worker.id, "analyst 2")]
    );
    expect(first.kind).toBe("ok");
    expect(second).toEqual({ kind: "refused", reason: "name_taken" });
    expect(await namesOf(orgId)).toEqual(["Analyst 2", "Analyst 1"]);
  });

  it("answers name_taken when a write outside the organization lock takes the name first", async () => {
    const { orgId, lead, worker } = await withWorker(
      "잠금 밖 조직",
      "Analyst 1"
    );
    // 조직 행을 잠그지 않는 쓰기가 같은 이름을 먼저 잡고 아직 commit하지 않았다. 이름 변경은 그 이름을 보지 못한 채
    // 저장하다 unique index에서 기다리고, 그 쓰기가 commit하면 index 위반을 같은 name_taken으로 돌려준다.
    const other = await owner.within(
      owner.acquire(
        async () => {
          const client = new pg.Client({ connectionString: t.url });
          await client.connect();
          return client;
        },
        (client, deadline) =>
          deadline.within(client.end(), "ORGANIZATIONS_CLIENT_CLOSE"),
        "the connection writing outside the organization lock"
      ),
      "ORGANIZATIONS_CLIENT_OPEN"
    );
    const { rows: backends } = await owner.step("DATABASE_QUERY", () =>
      other.query<{ pid: number }>("select pg_backend_pid() as pid")
    );
    const { pid: otherPid } = only(backends, "the backend of the connection");
    let commit = false;
    const release = owner.gate();
    const updated = owner.signal();
    const holding = awaitedLater(
      owner.step("DATABASE_QUERY", async () => {
        await other.query("begin");
        await other.query("update agents set name = $1 where id = $2", [
          "Statistician",
          worker.id,
        ]);
        updated.fire();
        await release.wait(neverAborted);
        await other.query(commit ? "commit" : "rollback");
      })
    );
    await owner.wait(updated.arrived, "ORGANIZATIONS_LOCK_HELD", {
      unless: owner.observe(holding, "the connection holding the lock"),
    });
    const renaming = awaitedLater(
      owner.step("DATABASE_QUERY", () =>
        updateAgentProfile(t.db, orgId, lead.id, {
          name: "statistician",
        })
      )
    );
    // 이름 변경이 unique index에서 기다리기 시작할 때까지. 상한은 느린 실행기에서 질의가 잠금에 닿기까지를 감당한다.
    const waiter = await lockWaiting(owner, "ORGANIZATIONS_LOCK_WAIT", t.db, {
      statement: 'update "agents"%',
      blockedBy: otherPid,
    });
    expect(waiter).toBe(1);
    commit = true;
    release.open();
    await holding;
    expect(await renaming).toEqual({
      kind: "refused",
      reason: "name_taken",
    });
    expect(await namesOf(orgId)).toEqual(["Research Lead", "Statistician"]);
  });

  it("migration 0017 renames existing case-insensitive duplicates, keeping the oldest name", async () => {
    // 0017 직전까지만 적용한 DB를 같은 cluster에 따로 만들어, 옛 모양의 행을 넣고 끝까지 올린다.
    const { pool, migrateAll } = await databaseBefore(
      owner,
      "0017_agent_name_unique"
    );
    const orgA = randomUUID();
    const orgB = randomUUID();
    await owner.step("DATABASE_QUERY", () =>
      pool.query(
        `insert into organizations (id, name, goal, stage, created_at) values
      ($1, 'A', '목표', 'researching', now()), ($2, 'B', '목표', 'researching', now())`,
        [orgA, orgB]
      )
    );
    // A: Lead를 "연구원 1"로 바꾼 뒤 팀을 승인해 겹친 이름, 대소문자만 다른 이름, 붙일 이름 " 2"를 이미 쓰는 이름.
    // B: 다른 조직의 같은 이름은 그대로다.
    const agentsOf = [
      [orgA, "lead", "연구원 1", "2026-01-01T00:00:00Z"],
      [orgA, "worker", "연구원 1", "2026-01-02T00:00:00Z"],
      [orgA, "worker", "연구원 2", "2026-01-02T00:00:00.001Z"],
      [orgA, "worker", "Analyst", "2026-01-03T00:00:00Z"],
      [orgA, "worker", "analyst", "2026-01-04T00:00:00Z"],
      [orgA, "worker", "ANALYST", "2026-01-05T00:00:00Z"],
      [orgA, "worker", "analyst 2", "2026-01-06T00:00:00Z"],
      [orgB, "lead", "연구원 1", "2026-01-01T00:00:00Z"],
    ] as const;
    for (const [org, role, agentName, at] of agentsOf)
      await owner.step("DATABASE_QUERY", () =>
        pool.query(
          `insert into agents (id, organization_id, role, name, created_at) values ($1, $2, $3, $4, $5)`,
          [randomUUID(), org, role, agentName, at]
        )
      );

    await migrateAll();

    const { rows } = await owner.step("DATABASE_QUERY", () =>
      pool.query<{
        organization_id: string;
        name: string;
      }>(
        `select organization_id, name from agents order by organization_id = $1 desc, created_at`,
        [orgA]
      )
    );
    expect(rows.map((r) => r.name)).toEqual([
      "연구원 1",
      "연구원 1 2",
      "연구원 2",
      "Analyst",
      "analyst 3",
      "ANALYST 4",
      "analyst 2",
      "연구원 1",
    ]);
    // migration 0021: 프로바이더 열 전에 생긴 에이전트는 가짜 프로바이더·기본 모델로 채워진다.
    const { rows: providers } = await owner.step("DATABASE_QUERY", () =>
      pool.query(`select distinct provider, model from agents`)
    );
    expect(providers).toEqual([{ provider: "fake", model: null }]);
    // index가 생겨 이제 겹치는 이름을 받지 않는다.
    expect(
      await owner.step("DATABASE_QUERY", () =>
        databaseRefusal(
          pool.query(
            `insert into agents (id, organization_id, role, name, provider, created_at) values ($1, $2, 'worker', 'ANALYST', 'fake', now())`,
            [randomUUID(), orgA]
          )
        )
      )
    ).toEqual({
      code: "23505",
      constraint: "agents_organization_name_unique",
      table: "agents",
      column: undefined,
    });
  });
});

describe("an allow list that cannot be read back", () => {
  /** 저장한 값이 계약 밖인 조직 하나(손으로 고친 행 등). */
  async function corrupted() {
    const creation = plan("깨진 허용 목록");
    const { id } = creation.organization;
    const stored = () =>
      owner.step("DATABASE_QUERY", async () => {
        const rows = await t.db
          .select({ destinations: organizations.networkDestinations })
          .from(organizations)
          .where(eq(organizations.id, id));
        return only(rows, "the organization's row").destinations;
      });
    await owner.step("DATABASE_QUERY", async () => {
      await insertOrganizationCreation(t.db, creation);
      await t.db
        .update(organizations)
        .set({ networkDestinations: sql`'[{"host":"*.com"}]'::jsonb` })
        .where(eq(organizations.id, id));
    });
    const warned = watchDiagnostics(owner, "warn");
    return { id, stored, warned };
  }

  it("allows nothing and leaves a line that names the trouble", async () => {
    const { id, warned } = await corrupted();
    expect(
      await owner.step("DATABASE_QUERY", () => readNetworkPolicy(t.db, id))
    ).toEqual({ destinations: [] });
    expect(warned.seen()).toEqual([
      {
        event: "organizations.allow-list-unreadable",
        fields: { organizationId: id },
        cause: "ZodError",
      },
    ]);
  });

  it("is replaced even when the owner saves an empty list", async () => {
    const { id, stored } = await corrupted();
    const saved = await owner.step("DATABASE_QUERY", () =>
      updateNetworkPolicy(t.db, id, { destinations: [] })
    );
    expect(saved).toMatchObject({ kind: "ok", value: { destinations: [] } });
    expect(await stored()).toEqual([]);
  });
});
