import {
  isDiscarded,
  workStatusOf,
  type FlowKind,
  type MapActor,
  type NewEvent,
  type ResearchLink,
  type ResearchMapEdit,
  type ResearchMapOperation,
  type ResearchNode,
  type ResearchNodeStatus,
  type ResearchNodeWorkStatus,
} from "@babojubot/contracts";
import type { RecordSource } from "./organization.ts";
import type { Wake } from "./run.ts";

export const mapRuleProblems = [
  "not_found",
  "unknown_kind",
  "self_link",
  "primary_cycle",
  "primary_parent_exists",
  "node_discarded",
  "task_already_linked",
] as const;
export type MapRuleProblem = (typeof mapRuleProblems)[number];

export type MapEditor =
  | { author: "owner"; leadAgentId: string }
  | { author: "agent"; agentId: string; runId: string };

export type MapSnapshot = {
  organizationId: string;
  nodeKinds: FlowKind[];
  linkKinds: FlowKind[];
  nodes: ReadonlyMap<string, ResearchNode>;
};

export type MapChange =
  | { type: "insert_node"; node: ResearchNode }
  | { type: "update_node"; node: ResearchNode }
  | { type: "insert_link"; link: ResearchLink }
  | { type: "set_task_node"; taskId: string; researchNodeId: string | null };

export type MapEditPlan<T> =
  | {
      kind: "edit";
      value: T;
      change: MapChange;
      edit: ResearchMapEdit;
      wake: Wake | undefined;
      event: NewEvent;
    }
  | { kind: "unchanged"; value: T };

export type MapPlan<T> = MapRuleProblem | MapEditPlan<T>;

export const researchNodeStatusLabel: Record<ResearchNodeStatus, string> = {
  proposed: "제안됨",
  in_progress: "진행 중",
  done: "완료",
  rejected: "기각됨",
  discarded: "폐기",
};

export function planNodeCreation(
  map: MapSnapshot,
  editor: MapEditor,
  input: { kind: string; title: string; body: string; parentNodeId?: string },
  source: RecordSource
): MapPlan<ResearchNode> {
  if (!map.nodeKinds.some((k) => k.name === input.kind)) return "unknown_kind";
  const parent = input.parentNodeId
    ? map.nodes.get(input.parentNodeId)
    : undefined;
  if (input.parentNodeId && !parent) return "not_found";
  if (parent !== undefined && isDiscarded(parent.status))
    return "node_discarded";
  const at = source.now().toISOString();
  const node: ResearchNode = {
    id: source.newId(),
    organizationId: map.organizationId,
    kind: input.kind,
    title: input.title,
    body: input.body,
    status: "proposed",
    statusBeforeDiscard: null,
    parentNodeId: parent?.id ?? null,
    createdBy: actorOf(editor),
    createdAt: at,
    updatedAt: at,
  };
  return edited(map, editor, source, at, {
    operation: "create_node",
    refs: { nodeId: node.id },
    summary: `노드 추가: ${kindLabel(map.nodeKinds, node.kind)} ${quote(node.title)} (주 부모 ${parent ? quote(parent.title) : "없음"})`,
    value: node,
    change: { type: "insert_node", node },
  });
}

export function planNodeUpdate(
  map: MapSnapshot,
  editor: MapEditor,
  nodeId: string,
  input: { title?: string; body?: string; status?: ResearchNodeWorkStatus },
  source: RecordSource
): MapPlan<ResearchNode> {
  const node = map.nodes.get(nodeId);
  if (!node) return "not_found";
  if (isDiscarded(node.status)) return "node_discarded";
  const parts: string[] = [];
  if (input.title !== undefined && input.title !== node.title)
    parts.push(`제목 ${quote(node.title)} → ${quote(input.title)}`);
  if (input.body !== undefined && input.body !== node.body)
    parts.push("본문 수정");
  if (input.status !== undefined && input.status !== node.status)
    parts.push(
      `상태 ${researchNodeStatusLabel[node.status]} → ${researchNodeStatusLabel[input.status]}`
    );
  if (!parts.length) return { kind: "unchanged", value: node };
  const at = source.now().toISOString();
  const updated: ResearchNode = {
    ...node,
    title: input.title ?? node.title,
    body: input.body ?? node.body,
    status: input.status ?? node.status,
    updatedAt: at,
  };
  return edited(map, editor, source, at, {
    operation: "update_node",
    refs: { nodeId },
    summary: `노드 ${quote(node.title)} 수정: ${parts.join(", ")}`,
    value: updated,
    change: { type: "update_node", node: updated },
  });
}

export function planParentChange(
  map: MapSnapshot,
  editor: MapEditor,
  nodeId: string,
  parentNodeId: string | null,
  operation: "assign_parent" | "change_parent",
  source: RecordSource
): MapPlan<ResearchNode> {
  const node = map.nodes.get(nodeId);
  const parent = parentNodeId ? map.nodes.get(parentNodeId) : undefined;
  if (!node || (parentNodeId && !parent)) return "not_found";
  if (
    isDiscarded(node.status) ||
    (parent !== undefined && isDiscarded(parent.status))
  )
    return "node_discarded";
  if (node.parentNodeId === parentNodeId)
    return { kind: "unchanged", value: node };
  if (operation === "assign_parent" && node.parentNodeId !== null)
    return "primary_parent_exists";
  if (parent && isSelfOrDescendant(map.nodes, node.id, parent.id))
    return "primary_cycle";
  const before = node.parentNodeId ? map.nodes.get(node.parentNodeId) : null;
  const at = source.now().toISOString();
  const updated: ResearchNode = {
    ...node,
    parentNodeId,
    updatedAt: at,
  };
  return edited(map, editor, source, at, {
    operation,
    refs: { nodeId },
    summary: `노드 ${quote(node.title)} 주 부모: ${before ? quote(before.title) : "없음"} → ${parent ? quote(parent.title) : "없음"}`,
    value: updated,
    change: { type: "update_node", node: updated },
  });
}

export function planLinkAddition(
  map: MapSnapshot,
  editor: MapEditor,
  input: { sourceNodeId: string; targetNodeId: string; kind: string },
  source: RecordSource
): MapPlan<ResearchLink> {
  if (!map.linkKinds.some((k) => k.name === input.kind)) return "unknown_kind";
  const from = map.nodes.get(input.sourceNodeId);
  const to = map.nodes.get(input.targetNodeId);
  if (!from || !to) return "not_found";
  if (from.id === to.id) return "self_link";
  if (isDiscarded(from.status) || isDiscarded(to.status))
    return "node_discarded";
  const at = source.now().toISOString();
  const link: ResearchLink = {
    id: source.newId(),
    organizationId: map.organizationId,
    sourceNodeId: from.id,
    targetNodeId: to.id,
    kind: input.kind,
    createdBy: actorOf(editor),
    createdAt: at,
  };
  return edited(map, editor, source, at, {
    operation: "add_link",
    refs: { nodeId: from.id, linkId: link.id },
    summary: `보조 연결 추가: ${quote(from.title)} ─${kindLabel(map.linkKinds, link.kind)}→ ${quote(to.title)}`,
    value: link,
    change: { type: "insert_link", link },
  });
}

export function planDiscard(
  map: MapSnapshot,
  editor: MapEditor,
  nodeId: string,
  source: RecordSource
): MapPlan<ResearchNode> {
  const node = map.nodes.get(nodeId);
  if (!node) return "not_found";
  const before = workStatusOf(node.status);
  if (before === null) return { kind: "unchanged", value: node };
  const at = source.now().toISOString();
  const updated: ResearchNode = {
    ...node,
    status: "discarded",
    statusBeforeDiscard: before,
    updatedAt: at,
  };
  return edited(map, editor, source, at, {
    operation: "discard_node",
    refs: { nodeId },
    summary: `노드 ${quote(node.title)} 폐기 (하위 노드·연결·작업은 그대로)`,
    value: updated,
    change: { type: "update_node", node: updated },
  });
}

export class RestoreWithoutStatus extends Error {
  override readonly name = "RestoreWithoutStatus";
  readonly nodeId: string;
  constructor(nodeId: string) {
    super(`discarded research node ${nodeId} has no status before discard`);
    this.nodeId = nodeId;
  }
}

export function planRestore(
  map: MapSnapshot,
  editor: MapEditor,
  nodeId: string,
  source: RecordSource
): MapPlan<ResearchNode> {
  const node = map.nodes.get(nodeId);
  if (!node) return "not_found";
  if (!isDiscarded(node.status)) return { kind: "unchanged", value: node };
  const status = node.statusBeforeDiscard;
  if (status === null) throw new RestoreWithoutStatus(node.id);
  const at = source.now().toISOString();
  const updated: ResearchNode = {
    ...node,
    status,
    statusBeforeDiscard: null,
    updatedAt: at,
  };
  return edited(map, editor, source, at, {
    operation: "restore_node",
    refs: { nodeId },
    summary: `노드 ${quote(node.title)} 폐기 취소 (상태 ${researchNodeStatusLabel[status]})`,
    value: updated,
    change: { type: "update_node", node: updated },
  });
}

export function taskNodeProblem(
  node: Pick<ResearchNode, "status"> | undefined
): "not_found" | "node_discarded" | undefined {
  if (!node) return "not_found";
  if (isDiscarded(node.status)) return "node_discarded";
  return undefined;
}

export function planTaskNodeLink(
  map: MapSnapshot,
  editor: MapEditor,
  task: { id: string; title: string; researchNodeId: string | null },
  researchNodeId: string | null,
  operation: "link_task" | "relink_task" | "unlink_task",
  source: RecordSource
): MapPlan<{ taskId: string; researchNodeId: string | null }> {
  const value = { taskId: task.id, researchNodeId };
  const current = task.researchNodeId
    ? map.nodes.get(task.researchNodeId)
    : undefined;
  const next = researchNodeId ? map.nodes.get(researchNodeId) : undefined;
  if (researchNodeId) {
    const problem = taskNodeProblem(next);
    if (problem === "not_found") return problem;
    if (task.researchNodeId === researchNodeId)
      return { kind: "unchanged", value };
    if (problem) return problem;
    switch (operation) {
      case "link_task":
        if (task.researchNodeId !== null) return "task_already_linked";
        break;
      case "relink_task":
      case "unlink_task":
        break;
    }
  } else if (task.researchNodeId === null) return { kind: "unchanged", value };
  const describe = (n: ResearchNode | undefined) =>
    n ? quote(n.title) : "없음";
  const at = source.now().toISOString();
  return edited(map, editor, source, at, {
    operation,
    refs: { nodeId: next?.id ?? current?.id ?? null, taskId: task.id },
    summary: `작업 ${quote(task.title)}의 연구 노드: ${describe(current)} → ${describe(next)}`,
    value,
    change: { type: "set_task_node", taskId: task.id, researchNodeId },
  });
}

function isSelfOrDescendant(
  nodes: ReadonlyMap<string, ResearchNode>,
  nodeId: string,
  candidate: string
) {
  const seen = new Set<string>();
  for (
    let id: string | null = candidate;
    id !== null && !seen.has(id);
    id = nodes.get(id)?.parentNodeId ?? null
  ) {
    if (id === nodeId) return true;
    seen.add(id);
  }
  return false;
}

const actorOf = (editor: MapEditor): MapActor =>
  editor.author === "owner"
    ? { author: "owner" }
    : { author: "agent", agentId: editor.agentId, runId: editor.runId };

const kindLabel = (kinds: FlowKind[], name: string) =>
  kinds.find((k) => k.name === name)?.label ?? name;

const quote = (text: string) =>
  `“${[...text].length > 60 ? `${[...text].slice(0, 60).join("")}…` : text}”`;

function edited<T>(
  map: MapSnapshot,
  editor: MapEditor,
  { newId }: RecordSource,
  at: string,
  {
    operation,
    refs,
    summary,
    value,
    change,
  }: {
    operation: ResearchMapOperation;
    refs: { nodeId: string | null; linkId?: string; taskId?: string };
    summary: string;
    value: T;
    change: MapChange;
  }
): MapEditPlan<T> {
  const organizationId = map.organizationId;
  const edit: ResearchMapEdit = {
    id: newId(),
    organizationId,
    editor: actorOf(editor),
    operation,
    nodeId: refs.nodeId,
    linkId: refs.linkId ?? null,
    taskId: refs.taskId ?? null,
    summary,
    createdAt: at,
  };
  const wake: Wake | undefined =
    editor.author === "owner"
      ? {
          id: newId(),
          organizationId,
          agentId: editor.leadAgentId,
          kind: "research_map_edit",
          mapEditId: edit.id,
          createdAt: at,
        }
      : undefined;
  return {
    kind: "edit",
    value,
    change,
    edit,
    wake,
    event: {
      organizationId,
      type: "research_map.edited",
      payload: {
        editId: edit.id,
        operation,
        author: editor.author,
        agentId: editor.author === "agent" ? editor.agentId : null,
        runId: editor.author === "agent" ? editor.runId : null,
        nodeId: edit.nodeId,
        linkId: edit.linkId,
        taskId: edit.taskId,
        wokenAgentId: wake?.agentId ?? null,
      },
    },
  };
}
