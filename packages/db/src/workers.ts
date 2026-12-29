import type { AddWorkerInput } from "@babojubot/contracts";
import {
  buildAddWorkerProposal,
  planAddWorker,
  type HarnessLibraryContents,
  providerChoiceProblems,
  type ProviderModels,
  type RecordSource,
} from "@babojubot/core";
import { approvalSummaryColumns, toApprovalSummary } from "./approvals.ts";
import type { Database } from "./client.ts";
import { exactlyOne } from "./exactly-one.ts";
import { insertInstructionCopies } from "./harness.ts";
import { readProviderDefaults } from "./providers.ts";
import {
  agentRow,
  agentNamesOf,
  insertEvent,
  toAgent,
  toOrganization,
} from "./rows.ts";
import { agents, approvals } from "./schema.ts";
import {
  toolWrite,
  type ActiveRunRef,
  type ToolCall,
  type ToolValue,
  type ToolWrite,
} from "./tool-calls.ts";

const addWorkerProblems = ["unknown_role", ...providerChoiceProblems] as const;
export type AddWorkerProblem = (typeof addWorkerProblems)[number];

/** `connections`는 호출한 쪽이 잠금 밖에서 받아 온 연결별 모델 목록이다. */
export function addWorker(
  db: Database,
  run: ActiveRunRef,
  input: AddWorkerInput,
  options: ToolCall & {
    library: HarnessLibraryContents;
    connections: ProviderModels;
    source: RecordSource;
  }
): Promise<ToolWrite<ToolValue<"add_worker">, AddWorkerProblem>> {
  return toolWrite(
    db,
    run,
    "add_worker",
    addWorkerProblems,
    options,
    async (tx, locked, org) => {
      const proposal = buildAddWorkerProposal(input, options.library, {
        workerDefault: (await readProviderDefaults(tx)).workerDefault,
        connections: options.connections,
      });
      if (typeof proposal === "string")
        return { kind: "invalid", problem: proposal };
      const { approvalPolicy: policy, stage } = toOrganization(org);
      const plan = planAddWorker(
        locked,
        proposal,
        {
          policy,
          stage,
          agentNames: await agentNamesOf(tx, locked.organizationId),
        },
        options.source
      );
      if (plan.kind === "added") {
        const worker = exactlyOne(
          await tx.insert(agents).values(agentRow(plan.worker)).returning(),
          { operation: "add_worker", entity: "agent", id: plan.worker.id }
        );
        await insertInstructionCopies(tx, plan.copies);
        return {
          kind: "ok",
          value: {
            status: "added",
            agent: { ...toAgent(worker), role: plan.worker.role },
          },
          events: [await insertEvent(tx, plan.event)],
        };
      }
      const requested = exactlyOne(
        await tx
          .insert(approvals)
          .values({
            ...plan.approval,
            createdAt: new Date(plan.approval.createdAt),
          })
          .returning(approvalSummaryColumns),
        { operation: "add_worker", entity: "approval", id: plan.approval.id }
      );
      const event = await insertEvent(tx, plan.event);
      return {
        kind: "ok",
        value: {
          status: "pending_approval",
          approval: {
            ...toApprovalSummary(requested),
            kind: plan.approval.kind,
            status: plan.approval.status,
          },
        },
        events: [event],
      };
    }
  );
}
