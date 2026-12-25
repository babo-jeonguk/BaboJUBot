import {
  approvalPolicyItems,
  defaultApprovalPolicy,
  defaultHeartbeatMinutes,
  type Agent,
  type ApprovalPolicy,
  type Conversation,
  type CreateOrganizationInput,
  type Destination,
  type UpdateNetworkPolicyInput,
  type InstructionCopy,
  type InstructionSourceFile,
  type LifecycleStage,
  type NewEvent,
  type Organization,
  type ProviderChoice,
  type UpdateApprovalPolicyInput,
} from "@babojubot/contracts";
import { copyInstructions } from "./harness.ts";
import { planDefaultConversation, type Wake } from "./run.ts";

export const initialStage: LifecycleStage = "planning";
export const leadAgentName = "Research Lead";

export type RecordSource = { newId: () => string; now: () => Date };

export type NewAgent = Omit<Agent, "appearance"> & { heartbeatMinutes: number };

export type AgentRoleSource = {
  files: InstructionSourceFile[];
  heartbeatMinutes?: number;
};

export type OrganizationCreation = {
  organization: Organization;
  agents: NewAgent[];
  instructionCopies: InstructionCopy[];
  defaultConversation: Conversation;
  wake: Wake;
  event: NewEvent;
};

export function planOrganizationCreation(
  input: CreateOrganizationInput & { lead: ProviderChoice },
  leadRole: AgentRoleSource,
  { newId, now }: RecordSource
): OrganizationCreation {
  const createdAt = now().toISOString();
  const organization: Organization = {
    id: newId(),
    name: input.name,
    stage: initialStage,
    goal: input.goal,
    completionCriteria: input.completionCriteria || null,
    approvalPolicy: defaultApprovalPolicy,
    pausedFrom: null,
    createdAt,
  };
  const lead: NewAgent = {
    id: newId(),
    organizationId: organization.id,
    role: "lead",
    name: leadAgentName,
    provider: input.lead.provider,
    model: input.lead.model,
    createdAt,
    heartbeatMinutes: leadRole.heartbeatMinutes ?? defaultHeartbeatMinutes,
  };
  return {
    organization,
    agents: [lead],
    instructionCopies: copyInstructions(lead, leadRole.files, {
      newId,
      createdAt,
    }),
    defaultConversation: planDefaultConversation(organization.id, {
      id: newId(),
      createdAt,
    }),
    wake: {
      id: newId(),
      organizationId: organization.id,
      agentId: lead.id,
      kind: "organization_created",
      createdAt,
    },
    event: {
      organizationId: organization.id,
      type: "organization.created",
      payload: {
        name: organization.name,
        stage: organization.stage,
        leadAgentId: lead.id,
        goal: input.goal,
        completionCriteria: organization.completionCriteria,
        wokenAgentId: lead.id,
      },
    },
  };
}

export function planApprovalPolicyChange(
  organization: { id: string; approvalPolicy: ApprovalPolicy },
  input: UpdateApprovalPolicyInput
): { policy: ApprovalPolicy; event: NewEvent } | undefined {
  const previous = organization.approvalPolicy;
  const policy: ApprovalPolicy = { ...previous, ...input };
  if (approvalPolicyItems.every((item) => policy[item] === previous[item]))
    return undefined;
  return {
    policy,
    event: {
      organizationId: organization.id,
      type: "organization.approval_policy_changed",
      payload: { by: "owner", previous, policy },
    },
  };
}

/** `unreadable`은 저장된 목록을 읽지 못해 빈 목록으로 본 경우다. 그때는 빈 목록도 바꾸는 값이다. */
export function planNetworkPolicyChange(
  organization: {
    id: string;
    destinations: readonly Destination[];
    unreadable: boolean;
  },
  input: UpdateNetworkPolicyInput
): { destinations: Destination[]; event: NewEvent } | undefined {
  const seen = new Set<string>();
  const destinations: Destination[] = [];
  for (const entry of input.destinations) {
    const normalized: Destination = {
      host: entry.host,
      port: entry.port,
      ...(entry.addresses?.length
        ? { addresses: [...new Set(entry.addresses)] }
        : {}),
    };
    const key = JSON.stringify(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    destinations.push(normalized);
  }
  const previous = [...organization.destinations];
  if (
    !organization.unreadable &&
    JSON.stringify(previous) === JSON.stringify(destinations)
  )
    return undefined;
  return {
    destinations,
    event: {
      organizationId: organization.id,
      type: "organization.network_policy_changed",
      payload: { by: "owner", previous, destinations },
    },
  };
}
