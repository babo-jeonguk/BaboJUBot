import {
  defaultAgentAppearance,
  isPausedStage,
  type Event,
  type Organization,
  type OrganizationDetail,
  type UpdateApprovalPolicyInput,
  type UpdateNetworkPolicyInput,
  type NetworkPolicy,
  type LifecycleStage,
  networkPolicySchema,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import {
  planApprovalPolicyChange,
  planNetworkPolicyChange,
  type OrganizationCreation,
} from "@babojubot/core";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Database } from "./client.ts";
import { exactlyOne } from "./exactly-one.ts";
import { insertInstructionCopies } from "./harness.ts";
import {
  agentRow,
  approvalPolicyColumns,
  insertEvent,
  isUuid,
  lockOrganization,
  organizationRow,
  toAgent,
  toEvent,
  toOrganization,
} from "./rows.ts";
import { conversationRow } from "./conversations.ts";
import {
  agents,
  conversations,
  events,
  organizations,
  wakes,
} from "./schema.ts";
import { refused, stored, type Stored } from "./stored.ts";

export async function insertOrganizationCreation(
  db: Database,
  records: OrganizationCreation
): Promise<Stored<OrganizationDetail, never>> {
  return db.transaction(async (tx) => {
    const { organization } = records;
    await tx.insert(organizations).values(organizationRow(organization));
    await tx.insert(agents).values(records.agents.map(agentRow));
    await insertInstructionCopies(tx, records.instructionCopies);
    await tx
      .insert(conversations)
      .values(conversationRow(records.defaultConversation));
    await tx.insert(wakes).values({
      ...records.wake,
      createdAt: new Date(records.wake.createdAt),
    });
    const event = await insertEvent(tx, records.event);
    const detail: OrganizationDetail = {
      ...organization,
      agents: records.agents.map(({ heartbeatMinutes: _h, ...agent }) => ({
        ...agent,
        appearance: defaultAgentAppearance(agent.id),
      })),
    };
    return stored(detail, { events: [event], woken: [records.wake.agentId] });
  });
}

export async function updateApprovalPolicy(
  db: Database,
  organizationId: string,
  input: UpdateApprovalPolicyInput
): Promise<Stored<Organization, "not_found">> {
  if (!isUuid(organizationId)) return refused("not_found");
  return db.transaction(async (tx) => {
    const row = await lockOrganization(tx, organizationId);
    if (!row) return refused("not_found");
    const organization = toOrganization(row);
    const change = planApprovalPolicyChange(organization, input);
    if (!change) return stored(organization);
    const updated = exactlyOne(
      await tx
        .update(organizations)
        .set(approvalPolicyColumns(change.policy))
        .where(eq(organizations.id, organizationId))
        .returning(),
      {
        operation: "update approval policy",
        entity: "organization",
        id: organizationId,
      }
    );
    const event = await insertEvent(tx, change.event);
    return stored(toOrganization(updated), { events: [event] });
  });
}

/** 저장한 허용 목록. 계약 밖의 값(손으로 고친 행 등)은 알리고 빈 목록으로 본다(연구 목적지 거부). */
function storedDestinations(
  organizationId: string,
  value: unknown
): NetworkPolicy & { unreadable: boolean } {
  const parsed = networkPolicySchema.safeParse({ destinations: value });
  if (parsed.success) return { ...parsed.data, unreadable: false };
  diagnostic(
    "warn",
    "organizations.allow-list-unreadable",
    "the stored allow list could not be read; research destinations are refused until it is saved again",
    { fields: { organizationId }, cause: parsed.error }
  );
  return { destinations: [], unreadable: true };
}

export async function readNetworkPolicy(
  db: Database,
  organizationId: string
): Promise<NetworkPolicy | undefined> {
  if (!isUuid(organizationId)) return undefined;
  const [row] = await db
    .select({ destinations: organizations.networkDestinations })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  if (!row) return undefined;
  const { destinations } = storedDestinations(organizationId, row.destinations);
  return { destinations };
}

export async function updateNetworkPolicy(
  db: Database,
  organizationId: string,
  input: UpdateNetworkPolicyInput
): Promise<Stored<NetworkPolicy, "not_found">> {
  if (!isUuid(organizationId)) return refused("not_found");
  return db.transaction(async (tx) => {
    const row = await lockOrganization(tx, organizationId);
    if (!row) return refused("not_found");
    const current = storedDestinations(organizationId, row.networkDestinations);
    const change = planNetworkPolicyChange(
      { id: organizationId, ...current },
      input
    );
    if (!change) return stored({ destinations: current.destinations });
    await tx
      .update(organizations)
      .set({ networkDestinations: change.destinations })
      .where(eq(organizations.id, organizationId));
    const event = await insertEvent(tx, change.event);
    return stored({ destinations: change.destinations }, { events: [event] });
  });
}

function relaysDestinations(stage: LifecycleStage): boolean {
  switch (stage) {
    case "researching":
    case "result_review":
      return true;
    case "goal_setting":
    case "planning":
    case "awaiting_approval":
    case "paused":
    case "completed":
    case "stopped":
      return false;
  }
}

export async function loadResearchDestinations(
  db: Database,
  organizationId: string
): Promise<NetworkPolicy["destinations"] | undefined> {
  if (!isUuid(organizationId)) return undefined;
  const [row] = await db
    .select({
      stage: organizations.stage,
      pausedFrom: organizations.pausedFrom,
      destinations: organizations.networkDestinations,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  if (!row) return undefined;
  const stage = isPausedStage(row.stage) ? row.pausedFrom : row.stage;
  return stage !== null && relaysDestinations(stage)
    ? storedDestinations(organizationId, row.destinations).destinations
    : [];
}

export async function listOrganizations(db: Database): Promise<Organization[]> {
  const rows = await db
    .select()
    .from(organizations)
    .orderBy(asc(organizations.createdAt), asc(organizations.id));
  return rows.map(toOrganization);
}

export async function findOrganization(
  db: Database,
  id: string
): Promise<OrganizationDetail | undefined> {
  if (!isUuid(id)) return undefined;
  const row = await db.query.organizations.findFirst({
    where: eq(organizations.id, id),
  });
  if (!row) return undefined;
  const members = await db
    .select()
    .from(agents)
    .where(eq(agents.organizationId, id))
    .orderBy(asc(agents.createdAt));
  return { ...toOrganization(row), agents: members.map(toAgent) };
}

export async function listOrganizationEvents(
  db: Database,
  organizationId: string,
  { agentId }: { agentId?: string } = {}
): Promise<Event[]> {
  if (!isUuid(organizationId)) return [];
  if (agentId !== undefined && !isUuid(agentId)) return [];
  const rows = await db
    .select()
    .from(events)
    .where(
      and(
        eq(events.organizationId, organizationId),
        agentId === undefined ? undefined : eq(events.agentId, agentId)
      )
    )
    .orderBy(asc(events.id));
  return rows.map(toEvent);
}

export async function hasWorkspaceIdentity(db: Database, id: string) {
  const [row] = await db
    .select({ at: organizations.workspaceIdentityAt })
    .from(organizations)
    .where(eq(organizations.id, id));
  return !!row?.at;
}

export async function recordWorkspaceIdentity(
  db: Database,
  id: string,
  at: Date
) {
  await db
    .update(organizations)
    .set({ workspaceIdentityAt: at })
    .where(
      and(eq(organizations.id, id), isNull(organizations.workspaceIdentityAt))
    );
}
