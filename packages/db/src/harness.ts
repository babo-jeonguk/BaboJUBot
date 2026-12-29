import type {
  AgentInstructions,
  EditInstructionCopyInput,
  FlowKinds,
  FlowTemplateCopy,
  InstructionCopy,
  InstructionEditor,
  InstructionRevision,
  InstructionRevisionSummary,
} from "@babojubot/contracts";
import {
  flowKindsSchema,
  flowTemplateCopySchema,
  instructionRevisionNumberSchema,
  invariantBroken,
} from "@babojubot/contracts";
import {
  findLead,
  instructionsBundleVersion,
  planInstructionEdit,
  type InstructionEditProblem,
  type RecordSource,
} from "@babojubot/core";
import { and, asc, desc, eq } from "drizzle-orm";
import type { Database } from "./client.ts";
import { refused, stored, type Stored } from "./stored.ts";
import {
  insertEvent,
  instructionCopyRow,
  isUuid,
  lockOrganization,
  toInstructionCopy,
  withIsoTime,
  type Executor,
} from "./rows.ts";
import {
  agents,
  flowTemplates,
  instructionCopies,
  instructionRevisions,
  wakes,
} from "./schema.ts";
import { readStored } from "./stored-contract.ts";

export type InstructionCopyRef = {
  organizationId: string;
  agentId: string;
  copyId: string;
};

const isCopyRef = (ref: InstructionCopyRef) =>
  [ref.organizationId, ref.agentId, ref.copyId].every(isUuid);

export async function insertInstructionCopies(
  tx: Executor,
  copies: InstructionCopy[]
): Promise<void> {
  if (!copies.length) return;
  await tx.insert(instructionCopies).values(copies.map(instructionCopyRow));
  await tx.insert(instructionRevisions).values(
    copies.map((copy) => ({
      organizationId: copy.organizationId,
      agentId: copy.agentId,
      copyId: copy.id,
      number: copy.revision,
      editorAuthor: "copy" as const,
      content: copy.content,
      createdAt: new Date(copy.createdAt),
    }))
  );
}

export async function findAgentInstructions(
  db: Database,
  organizationId: string,
  agentId: string
): Promise<AgentInstructions | undefined> {
  if (!isUuid(organizationId) || !isUuid(agentId)) return undefined;
  const [agent] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(eq(agents.organizationId, organizationId), eq(agents.id, agentId))
    );
  if (!agent) return undefined;
  const rows = await db
    .select()
    .from(instructionCopies)
    .where(
      and(
        eq(instructionCopies.organizationId, organizationId),
        eq(instructionCopies.agentId, agentId)
      )
    )
    .orderBy(asc(instructionCopies.path));
  const copies = rows.map(toInstructionCopy);
  return {
    agentId,
    bundleVersion: instructionsBundleVersion(copies),
    copies,
  };
}

/** 실행 시도 admission도 조직 행을 잠근 뒤 사본을 읽으므로 실행 시도는 편집 전이나 뒤의 사본 하나를 받는다. */
export async function editInstructionCopy(
  db: Database,
  ref: InstructionCopyRef,
  input: EditInstructionCopyInput,
  source: RecordSource
): Promise<Stored<InstructionCopy, "not_found" | InstructionEditProblem>> {
  const { organizationId, agentId, copyId } = ref;
  if (!isCopyRef(ref)) return refused("not_found");
  return db.transaction(async (tx) => {
    const org = await lockOrganization(tx, organizationId);
    if (!org) return refused("not_found");
    const [row] = await tx
      .select()
      .from(instructionCopies)
      .where(copyWhere(ref));
    if (!row) return refused("not_found");
    const lead = findLead(
      await tx
        .select({ id: agents.id, role: agents.role })
        .from(agents)
        .where(eq(agents.organizationId, organizationId))
    );
    if (!lead) invariantBroken(`organization ${organizationId} has no Lead`);
    const plan = planInstructionEdit(
      { copy: toInstructionCopy(row), stage: org.stage, leadAgentId: lead.id },
      input,
      source
    );
    if (typeof plan === "string") return refused(plan);
    const [updated] = await tx
      .update(instructionCopies)
      .set({ content: plan.copy.content, revision: plan.copy.revision })
      .where(
        and(
          copyWhere(ref),
          eq(instructionCopies.revision, input.expectedRevision)
        )
      )
      .returning({ id: instructionCopies.id });
    if (!updated)
      invariantBroken(`instruction copy ${copyId} changed under the lock`);
    const { revision } = plan;
    await tx.insert(instructionRevisions).values({
      id: revision.id,
      organizationId,
      agentId,
      copyId,
      number: revision.number,
      ...editorRow(revision.editor),
      content: revision.content,
      createdAt: new Date(revision.createdAt),
    });
    await tx
      .insert(wakes)
      .values({ ...plan.wake, createdAt: new Date(plan.wake.createdAt) });
    return stored(plan.copy, {
      events: [await insertEvent(tx, plan.event)],
      woken: [plan.wake.agentId],
    });
  });
}

export async function listInstructionRevisions(
  db: Executor,
  ref: InstructionCopyRef
): Promise<InstructionRevisionSummary[] | undefined> {
  if (!isCopyRef(ref)) return undefined;
  const [copy] = await db
    .select({ id: instructionCopies.id })
    .from(instructionCopies)
    .where(copyWhere(ref));
  if (!copy) return undefined;
  const rows = await db
    .select(revisionSummaryColumns)
    .from(instructionRevisions)
    .where(revisionWhere(ref))
    .orderBy(desc(instructionRevisions.number));
  return rows.map(toRevisionSummary);
}

export async function findInstructionRevision(
  db: Executor,
  ref: InstructionCopyRef,
  number: number
): Promise<InstructionRevision | undefined> {
  if (!isCopyRef(ref)) return undefined;
  if (!instructionRevisionNumberSchema.safeParse(number).success)
    return undefined;
  const [row] = await db
    .select({
      ...revisionSummaryColumns,
      path: instructionCopies.path,
      content: instructionRevisions.content,
    })
    .from(instructionRevisions)
    .innerJoin(
      instructionCopies,
      eq(instructionCopies.id, instructionRevisions.copyId)
    )
    .where(and(revisionWhere(ref), eq(instructionRevisions.number, number)));
  if (!row) return undefined;
  const { path, content, ...summary } = row;
  return { ...toRevisionSummary(summary), path, content };
}

export async function findFlowTemplate(
  db: Database,
  organizationId: string
): Promise<FlowTemplateCopy | undefined> {
  if (!isUuid(organizationId)) return undefined;
  const [row] = await db
    .select()
    .from(flowTemplates)
    .where(eq(flowTemplates.organizationId, organizationId));
  return (
    row &&
    readStored(
      { table: "flow_templates", id: row.id, reading: "copy" },
      flowTemplateCopySchema,
      withIsoTime(row)
    )
  );
}

export async function selectFlowKinds(
  db: Executor,
  organizationId: string
): Promise<FlowKinds | undefined> {
  const [row] = await db
    .select({
      id: flowTemplates.id,
      nodeKinds: flowTemplates.nodeKinds,
      linkKinds: flowTemplates.linkKinds,
    })
    .from(flowTemplates)
    .where(eq(flowTemplates.organizationId, organizationId));
  if (!row) return undefined;
  const { id, ...kinds } = row;
  return readStored(
    { table: "flow_templates", id, reading: "kinds" },
    flowKindsSchema,
    kinds
  );
}

const copyWhere = (ref: InstructionCopyRef) =>
  and(
    eq(instructionCopies.organizationId, ref.organizationId),
    eq(instructionCopies.agentId, ref.agentId),
    eq(instructionCopies.id, ref.copyId)
  );

const revisionWhere = (ref: InstructionCopyRef) =>
  and(
    eq(instructionRevisions.organizationId, ref.organizationId),
    eq(instructionRevisions.agentId, ref.agentId),
    eq(instructionRevisions.copyId, ref.copyId)
  );

const revisionSummaryColumns = {
  id: instructionRevisions.id,
  organizationId: instructionRevisions.organizationId,
  agentId: instructionRevisions.agentId,
  copyId: instructionRevisions.copyId,
  number: instructionRevisions.number,
  editorAuthor: instructionRevisions.editorAuthor,
  editorAgentId: instructionRevisions.editorAgentId,
  editorRunId: instructionRevisions.editorRunId,
  createdAt: instructionRevisions.createdAt,
};

const editorRow = (editor: InstructionEditor) => ({
  editorAuthor: editor.author,
  editorAgentId: editor.author === "agent" ? editor.agentId : null,
  editorRunId: editor.author === "agent" ? editor.runId : null,
});

function editorOf(
  editorAuthor: InstructionEditor["author"],
  editorAgentId: string | null,
  editorRunId: string | null
): InstructionEditor {
  switch (editorAuthor) {
    case "agent":
      return {
        author: editorAuthor,
        agentId: editorAgentId!,
        runId: editorRunId!,
      };
    case "owner":
      return { author: "owner" };
    case "copy":
      return { author: "copy" };
  }
}

const toRevisionSummary = ({
  editorAuthor,
  editorAgentId,
  editorRunId,
  createdAt,
  ...row
}: Omit<
  typeof instructionRevisions.$inferSelect,
  "content"
>): InstructionRevisionSummary => ({
  ...row,
  editor: editorOf(editorAuthor, editorAgentId, editorRunId),
  createdAt: createdAt.toISOString(),
});
