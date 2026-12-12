import type {
  AgentDetail,
  UpdateAgentProfileInput,
} from "@babojubot/contracts";
import { planAgentProfileChange } from "@babojubot/core";
import { and, eq, ne } from "drizzle-orm";
import type { Database } from "./client.ts";
import {
  insertEvent,
  isUuid,
  lockAgent,
  lockOrganization,
  toAgent,
  violatesUnique,
} from "./rows.ts";
import { findAgentDetail } from "./run-views.ts";
import { agents } from "./schema.ts";
import { refused, stored, type Stored } from "./stored.ts";

export type AgentProfileChangeResult = Stored<
  AgentDetail,
  "name_taken" | "not_found"
>;

/** 작업자 추가·승인 결정도 조직 행을 잠근 뒤 이름을 읽으므로, 조직 행 잠금이 바꾼 이름과 새 작업자 이름의 겹침을 막는다. */
export async function updateAgentProfile(
  db: Database,
  organizationId: string,
  agentId: string,
  input: UpdateAgentProfileInput
): Promise<AgentProfileChangeResult> {
  if (!isUuid(organizationId) || !isUuid(agentId)) return refused("not_found");
  try {
    return await changeAgentProfile(db, organizationId, agentId, input);
  } catch (error) {
    if (violatesUnique(error, "agents_organization_name_unique"))
      return refused("name_taken");
    throw error;
  }
}

function changeAgentProfile(
  db: Database,
  organizationId: string,
  agentId: string,
  input: UpdateAgentProfileInput
): Promise<AgentProfileChangeResult> {
  return db.transaction(async (tx) => {
    if (!(await lockOrganization(tx, organizationId)))
      return refused("not_found");
    const row = await lockAgent(tx, organizationId, agentId);
    if (!row) return refused("not_found");
    const others = await tx
      .select({ name: agents.name })
      .from(agents)
      .where(
        and(eq(agents.organizationId, organizationId), ne(agents.id, agentId))
      );
    const plan = planAgentProfileChange(
      toAgent(row),
      input,
      others.map((o) => o.name)
    );
    const detail = async () =>
      (await findAgentDetail(tx, organizationId, agentId))!;
    if (plan === "name_taken") return refused(plan);
    if (plan === "unchanged") return stored(await detail());
    await tx.update(agents).set(plan.update).where(eq(agents.id, agentId));
    const event = await insertEvent(tx, plan.event);
    return stored(await detail(), { events: [event] });
  });
}
