import {
  acceptsOwnerMapEdit,
  type CreateResearchNodeInput,
  type Event,
  type MapActor,
  type OrgToolName,
  type ResearchLink,
  type ResearchMap,
  type ResearchMapEdit,
  type ResearchNode,
  type ResearchNodeDetail,
  type Task,
  type UpdateResearchNodeInput,
  invariantBroken,
} from "@babojubot/contracts";
import {
  findLead,
  planDiscard,
  planLinkAddition,
  planNodeCreation,
  planNodeUpdate,
  planParentChange,
  planRestore,
  planTaskNodeLink,
  type MapEditor,
  type MapEditPlan,
  type MapPlan,
  type MapRuleProblem,
  type MapSnapshot,
  type RecordSource,
  type Wake,
} from "@babojubot/core";
import { and, asc, eq, inArray, or } from "drizzle-orm";
import type { Database } from "./client.ts";
import { refused, stored, type Stored } from "./stored.ts";
import {
  artifactSummaryColumns,
  insertEvent,
  isUuid,
  lockOrganization,
  toTask,
  type Executor,
} from "./rows.ts";
import {
  agents,
  artifacts,
  flowTemplates,
  researchLinks,
  researchMapEdits,
  researchNodes,
  tasks,
  wakes,
} from "./schema.ts";
import {
  toolWrite,
  type ActiveRunRef,
  type ToolCall,
  type ToolWrite,
} from "./tool-calls.ts";

// 조직 행 잠금 아래에서 최신 지도를 따로 읽어 core 규칙을 적용하므로, 같은 조직의 동시 구조 편집이 순환을 남기지 않는다.

export type MapCommand =
  | {
      op: "create_node";
      input: Required<Omit<CreateResearchNodeInput, "parentNodeId">> &
        Pick<CreateResearchNodeInput, "parentNodeId">;
    }
  | { op: "update_node"; nodeId: string; input: UpdateResearchNodeInput }
  | { op: "assign_parent"; nodeId: string; parentNodeId: string }
  | { op: "change_parent"; nodeId: string; parentNodeId: string | null }
  | {
      op: "add_link";
      input: { sourceNodeId: string; targetNodeId: string; kind: string };
    }
  | { op: "discard_node" | "restore_node"; nodeId: string }
  | { op: "link_task" | "relink_task"; taskId: string; researchNodeId: string }
  | { op: "unlink_task"; taskId: string };

export type MapCommandValue<C extends MapCommand> = C extends { op: "add_link" }
  ? ResearchLink
  : C extends { op: "link_task" | "relink_task" | "unlink_task" }
    ? Task
    : ResearchNode;

function linkedResearchNodeId(
  command: Extract<
    MapCommand,
    { op: "link_task" | "relink_task" | "unlink_task" }
  >
): string | null {
  switch (command.op) {
    case "link_task":
    case "relink_task":
      return command.researchNodeId;
    case "unlink_task":
      return null;
  }
}

export const mapCommandTools = {
  create_node: "create_research_node",
  update_node: "update_research_node",
  assign_parent: "assign_research_node_parent",
  change_parent: "change_research_node_parent",
  add_link: "add_research_link",
  discard_node: "discard_research_node",
  restore_node: "restore_research_node",
  link_task: "link_task_research_node",
  relink_task: "relink_task_research_node",
  unlink_task: "unlink_task_research_node",
} as const satisfies Record<MapCommand["op"], OrgToolName>;

export function writeResearchMap<C extends MapCommand>(
  db: Database,
  run: ActiveRunRef,
  command: C,
  { source, ...call }: ToolCall & { source: RecordSource }
): Promise<ToolWrite<MapCommandValue<C>, MapRuleProblem>> {
  return toolWrite(
    db,
    run,
    mapCommandTools[command.op],
    call,
    async (tx, locked) => {
      const map = await loadMap(tx, locked.organizationId);
      // 연구 진행 단계의 조직은 초기 연구 승인으로 템플릿 사본을 갖는다.
      if (!map)
        invariantBroken(
          `organization ${locked.organizationId} has no template`
        );
      const result = await apply(
        tx,
        map,
        { author: "agent", agentId: locked.agentId, runId: locked.id },
        command,
        source
      );
      if (result.kind !== "ok") return result;
      return {
        kind: "ok",
        value: result.value,
        events: result.event ? [result.event] : [],
      };
    }
  );
}

export type OwnerMapEditRefusal = MapRuleProblem | "stage_closed";

export async function editResearchMap<C extends MapCommand>(
  db: Database,
  organizationId: string,
  command: C,
  source: RecordSource
): Promise<Stored<MapCommandValue<C>, OwnerMapEditRefusal>> {
  if (!isUuid(organizationId)) return refused("not_found");
  return db.transaction(async (tx) => {
    const org = await lockOrganization(tx, organizationId);
    if (!org) return refused("not_found");
    const map = await loadMap(tx, organizationId);
    if (!acceptsOwnerMapEdit(org.stage) || !map) return refused("stage_closed");
    const lead = findLead(
      await tx
        .select({ id: agents.id, role: agents.role })
        .from(agents)
        .where(eq(agents.organizationId, organizationId))
    );
    if (!lead) invariantBroken(`organization ${organizationId} has no Lead`);
    const applied = await apply(
      tx,
      map,
      { author: "owner", leadAgentId: lead.id },
      command,
      source
    );
    if (applied.kind === "invalid") return refused(applied.problem);
    return stored(applied.value, {
      events: applied.event ? [applied.event] : [],
      woken: applied.wake ? [applied.wake.agentId] : [],
    });
  });
}

export async function getResearchMap(
  db: Executor,
  organizationId: string
): Promise<ResearchMap> {
  if (!isUuid(organizationId)) return { nodes: [], links: [] };
  const nodes = await db
    .select()
    .from(researchNodes)
    .where(eq(researchNodes.organizationId, organizationId))
    .orderBy(asc(researchNodes.seq));
  const links = await db
    .select()
    .from(researchLinks)
    .where(eq(researchLinks.organizationId, organizationId))
    .orderBy(asc(researchLinks.seq));
  return { nodes: nodes.map(toNode), links: links.map(toLink) };
}

export async function findResearchNodeDetail(
  db: Executor,
  organizationId: string,
  nodeId: string
): Promise<ResearchNodeDetail | undefined> {
  if (!isUuid(organizationId) || !isUuid(nodeId)) return undefined;
  const [row] = await db
    .select()
    .from(researchNodes)
    .where(
      and(
        eq(researchNodes.organizationId, organizationId),
        eq(researchNodes.id, nodeId)
      )
    );
  if (!row) return undefined;
  const linked = (
    await db
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.organizationId, organizationId),
          eq(tasks.researchNodeId, nodeId)
        )
      )
      .orderBy(asc(tasks.seq))
  ).map(toTask);
  const taskArtifacts = linked.length
    ? await db
        .select(artifactSummaryColumns)
        .from(artifacts)
        .where(
          and(
            eq(artifacts.organizationId, organizationId),
            inArray(
              artifacts.taskId,
              linked.map((t) => t.id)
            )
          )
        )
        .orderBy(asc(artifacts.seq))
    : [];
  // 이 노드가 대상인 편집과, 이 노드로 들어오는 보조 연결의 추가.
  const incoming = db
    .select({ id: researchLinks.id })
    .from(researchLinks)
    .where(
      and(
        eq(researchLinks.organizationId, organizationId),
        eq(researchLinks.targetNodeId, nodeId)
      )
    );
  const edits = await db
    .select()
    .from(researchMapEdits)
    .where(
      and(
        eq(researchMapEdits.organizationId, organizationId),
        or(
          eq(researchMapEdits.nodeId, nodeId),
          inArray(researchMapEdits.linkId, incoming)
        )
      )
    )
    .orderBy(asc(researchMapEdits.seq));
  return {
    ...toNode(row),
    tasks: linked,
    artifacts: taskArtifacts.map(({ createdAt, ...a }) => ({
      ...a,
      createdAt: createdAt.toISOString(),
    })),
    edits: edits.map(toEdit),
  };
}

/** 조직 행 잠금 뒤 별도 statement로 읽어 최신 지도를 본다. */
async function loadMap(
  tx: Executor,
  organizationId: string
): Promise<MapSnapshot | undefined> {
  const [template] = await tx
    .select({
      nodeKinds: flowTemplates.nodeKinds,
      linkKinds: flowTemplates.linkKinds,
    })
    .from(flowTemplates)
    .where(eq(flowTemplates.organizationId, organizationId));
  if (!template) return undefined;
  const rows = await tx
    .select()
    .from(researchNodes)
    .where(eq(researchNodes.organizationId, organizationId));
  return {
    organizationId,
    ...template,
    nodes: new Map(rows.map((r) => [r.id, toNode(r)])),
  };
}

type Applied<T> =
  | { kind: "ok"; value: T; event: Event | undefined; wake: Wake | undefined }
  | { kind: "invalid"; problem: MapRuleProblem };

async function apply<C extends MapCommand>(
  tx: Executor,
  map: MapSnapshot,
  editor: MapEditor,
  command: C,
  source: RecordSource
): Promise<Applied<MapCommandValue<C>>> {
  const c = command as MapCommand;
  let plan: MapPlan<unknown>;
  switch (c.op) {
    case "create_node":
      plan = planNodeCreation(map, editor, c.input, source);
      break;
    case "update_node":
      plan = planNodeUpdate(map, editor, c.nodeId, c.input, source);
      break;
    case "assign_parent":
    case "change_parent":
      plan = planParentChange(
        map,
        editor,
        c.nodeId,
        c.parentNodeId,
        c.op,
        source
      );
      break;
    case "add_link":
      plan = planLinkAddition(map, editor, c.input, source);
      break;
    case "discard_node":
      plan = planDiscard(map, editor, c.nodeId, source);
      break;
    case "restore_node":
      plan = planRestore(map, editor, c.nodeId, source);
      break;
    case "link_task":
    case "relink_task":
    case "unlink_task": {
      const task = await selectTaskRow(tx, map.organizationId, c.taskId);
      if (!task) return { kind: "invalid", problem: "not_found" };
      plan = planTaskNodeLink(
        map,
        editor,
        task,
        linkedResearchNodeId(c),
        c.op,
        source
      );
      break;
    }
  }
  if (typeof plan === "string") return { kind: "invalid", problem: plan };
  const edited = plan.kind === "edit" ? plan : undefined;
  const event = edited && (await store(tx, edited));
  // 작업 연결 명령은 저장 뒤의 작업 전체를 돌려준다.
  const value =
    "taskId" in c
      ? toTask((await selectTaskRow(tx, map.organizationId, c.taskId))!)
      : plan.value;
  return {
    kind: "ok",
    value: value as MapCommandValue<C>,
    event,
    wake: edited?.wake,
  };
}

/** 노드가 같은 조직의 폐기되지 않은 노드인지는 작업을 쓰기 전에 확인해야 한다(여기서 거부되면 오류다). */
export async function linkCreatedTask(
  tx: Executor,
  run: { id: string; organizationId: string; agentId: string },
  taskId: string,
  researchNodeId: string,
  source: RecordSource
): Promise<Event | undefined> {
  const map = await loadMap(tx, run.organizationId);
  const result =
    map &&
    (await apply(
      tx,
      map,
      { author: "agent", agentId: run.agentId, runId: run.id },
      { op: "link_task", taskId, researchNodeId },
      source
    ));
  if (result?.kind !== "ok")
    invariantBroken(`task ${taskId} could not be linked to ${researchNodeId}`);
  return result.event;
}

async function store(
  tx: Executor,
  plan: Extract<MapEditPlan<unknown>, { kind: "edit" }>
) {
  const { change } = plan;
  switch (change.type) {
    case "insert_node":
      await tx.insert(researchNodes).values(nodeRow(change.node));
      break;
    case "update_node": {
      const n = change.node;
      const [row] = await tx
        .update(researchNodes)
        .set({
          title: n.title,
          body: n.body,
          status: n.status,
          statusBeforeDiscard: n.statusBeforeDiscard,
          parentNodeId: n.parentNodeId,
          updatedAt: new Date(n.updatedAt),
        })
        .where(
          and(
            eq(researchNodes.organizationId, n.organizationId),
            eq(researchNodes.id, n.id)
          )
        )
        .returning({ id: researchNodes.id });
      if (!row)
        invariantBroken(`research node ${n.id} vanished under the lock`);
      break;
    }
    case "insert_link":
      await tx.insert(researchLinks).values({
        ...change.link,
        ...createdByRow(change.link.createdBy),
        createdAt: new Date(change.link.createdAt),
      });
      break;
    case "set_task_node":
      await tx
        .update(tasks)
        .set({ researchNodeId: change.researchNodeId })
        .where(
          and(
            eq(tasks.organizationId, plan.edit.organizationId),
            eq(tasks.id, change.taskId)
          )
        );
      break;
  }
  const { editor, ...edit } = plan.edit;
  await tx.insert(researchMapEdits).values({
    ...edit,
    ...editorRow(editor),
    createdAt: new Date(edit.createdAt),
  });
  if (plan.wake)
    await tx
      .insert(wakes)
      .values({ ...plan.wake, createdAt: new Date(plan.wake.createdAt) });
  return insertEvent(tx, plan.event);
}

async function selectTaskRow(
  tx: Executor,
  organizationId: string,
  taskId: string
) {
  if (!isUuid(taskId)) return undefined;
  const [row] = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.organizationId, organizationId), eq(tasks.id, taskId)));
  return row;
}

const createdByRow = (actor: MapActor) => ({
  createdByAuthor: actor.author,
  createdByAgentId: actor.author === "agent" ? actor.agentId : null,
  createdByRunId: actor.author === "agent" ? actor.runId : null,
});

const editorRow = (actor: MapActor) => ({
  editorAuthor: actor.author,
  editorAgentId: actor.author === "agent" ? actor.agentId : null,
  editorRunId: actor.author === "agent" ? actor.runId : null,
});

const actorOf = (
  author: MapActor["author"],
  agentId: string | null,
  runId: string | null
): MapActor =>
  author === "owner"
    ? { author }
    : { author, agentId: agentId!, runId: runId! };

const nodeRow = ({ createdBy, ...node }: ResearchNode) => ({
  ...node,
  ...createdByRow(createdBy),
  createdAt: new Date(node.createdAt),
  updatedAt: new Date(node.updatedAt),
});

const toNode = ({
  seq: _seq,
  createdByAuthor,
  createdByAgentId,
  createdByRunId,
  createdAt,
  updatedAt,
  ...row
}: typeof researchNodes.$inferSelect): ResearchNode => ({
  ...row,
  createdBy: actorOf(createdByAuthor, createdByAgentId, createdByRunId),
  createdAt: createdAt.toISOString(),
  updatedAt: updatedAt.toISOString(),
});

const toLink = ({
  seq: _seq,
  createdByAuthor,
  createdByAgentId,
  createdByRunId,
  createdAt,
  ...row
}: typeof researchLinks.$inferSelect): ResearchLink => ({
  ...row,
  createdBy: actorOf(createdByAuthor, createdByAgentId, createdByRunId),
  createdAt: createdAt.toISOString(),
});

const toEdit = ({
  seq: _seq,
  editorAuthor,
  editorAgentId,
  editorRunId,
  createdAt,
  ...row
}: typeof researchMapEdits.$inferSelect): ResearchMapEdit => ({
  ...row,
  editor: actorOf(editorAuthor, editorAgentId, editorRunId),
  createdAt: createdAt.toISOString(),
});
