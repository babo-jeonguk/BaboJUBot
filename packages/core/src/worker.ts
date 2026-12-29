import {
  defaultHeartbeatMinutes,
  explicitProposedChoice,
  resolveProposedChoice,
  type AddWorkerInput,
  type AddWorkerProposal,
  type ApprovalPolicy,
  type InstructionCopy,
  type LifecycleStage,
  type NewEvent,
  type ProviderChoice,
} from "@babojubot/contracts";
import { agentNameKey, isAgentNameTaken } from "./agent-profile.ts";
import type { NewApproval, RunRef } from "./approval.ts";
import { copyInstructions, type HarnessLibraryContents } from "./harness.ts";
import type { NewAgent, RecordSource } from "./organization.ts";
import {
  checkProviderChoices,
  type ProviderChoiceProblem,
  type ProviderModels,
} from "./provider.ts";

export type AddWorkerProposalWithChoice = AddWorkerProposal & {
  choice: ProviderChoice;
};

export function buildAddWorkerProposal(
  input: AddWorkerInput,
  library: HarnessLibraryContents,
  {
    workerDefault,
    connections,
  }: { workerDefault: ProviderChoice; connections: ProviderModels }
): AddWorkerProposalWithChoice | "unknown_role" | ProviderChoiceProblem {
  const role = library.roles.get(input.role);
  if (!role || role.agent !== "worker") return "unknown_role";
  const explicit = explicitProposedChoice(input);
  const choiceProblem =
    explicit && checkProviderChoices(connections, [explicit]);
  if (choiceProblem) return choiceProblem;
  return {
    role: input.role,
    label: role.label,
    files: role.files,
    heartbeatMinutes: role.heartbeatMinutes,
    choice: resolveProposedChoice(input, workerDefault),
  };
}

export function nextWorkerName(label: string, agentNames: string[]) {
  const prefix = `${agentNameKey(label)} `;
  const numbers = agentNames.flatMap((name) => {
    const key = agentNameKey(name);
    const rest = key.startsWith(prefix) ? key.slice(prefix.length) : "";
    return /^[1-9]\d*$/.test(rest) ? [Number(rest)] : [];
  });
  let n = Math.max(0, ...numbers) + 1;
  while (isAgentNameTaken(`${label.trim()} ${n}`, agentNames)) n++;
  return `${label.trim()} ${n}`;
}

type NewWorker = NewAgent & { role: "worker" };

export function planWorker(
  organizationId: string,
  proposal: Pick<AddWorkerProposal, "label" | "files" | "heartbeatMinutes">,
  agentNames: string[],
  {
    newId,
    createdAt,
    choice,
  }: { newId: () => string; createdAt: string; choice: ProviderChoice }
): { worker: NewWorker; copies: InstructionCopy[] } {
  const worker: NewWorker = {
    id: newId(),
    organizationId,
    role: "worker",
    name: nextWorkerName(proposal.label, agentNames),
    provider: choice.provider,
    model: choice.model,
    createdAt,
    heartbeatMinutes: proposal.heartbeatMinutes ?? defaultHeartbeatMinutes,
  };
  return {
    worker,
    copies: copyInstructions(worker, proposal.files, { newId, createdAt }),
  };
}

export type AddWorkerPlan =
  | {
      kind: "added";
      worker: NewWorker;
      copies: InstructionCopy[];
      event: NewEvent;
    }
  | {
      kind: "pending_approval";
      approval: NewApproval<"add_worker">;
      event: NewEvent;
    };

export function planAddWorker(
  run: RunRef,
  proposal: AddWorkerProposalWithChoice,
  {
    policy,
    stage,
    agentNames,
  }: {
    policy: ApprovalPolicy;
    stage: LifecycleStage;
    agentNames: string[];
  },
  { newId, now }: RecordSource
): AddWorkerPlan {
  const createdAt = now().toISOString();
  if (!policy.addWorker) {
    const { worker, copies } = planWorker(
      run.organizationId,
      proposal,
      agentNames,
      { newId, createdAt, choice: proposal.choice }
    );
    return {
      kind: "added",
      worker,
      copies,
      event: {
        organizationId: run.organizationId,
        type: "worker.added",
        payload: {
          runId: run.id,
          agentId: run.agentId,
          workerAgentId: worker.id,
          role: proposal.role,
        },
      },
    };
  }
  const approval: NewApproval<"add_worker"> = {
    id: newId(),
    status: "pending",
    organizationId: run.organizationId,
    kind: "add_worker",
    requestedByAgentId: run.agentId,
    requestedByRunId: run.id,
    previousApprovalId: null,
    proposal,
    createdAt,
  };
  return {
    kind: "pending_approval",
    approval,
    event: {
      organizationId: run.organizationId,
      type: "approval.requested",
      payload: {
        approvalId: approval.id,
        kind: approval.kind,
        runId: run.id,
        agentId: run.agentId,
        stage,
      },
    },
  };
}
