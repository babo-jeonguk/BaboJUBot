// 렌더러의 삭제·재연결·parentId는 연구 기록에 쓰지 않는다. 편집은 모두 패널의 명시 폼으로 한다.
import "@xyflow/react/dist/style.css";
import "./research-map.css";
import dagre from "@dagrejs/dagre";
import {
  acceptsOwnerMapEdit,
  cyclic,
  isDiscarded,
  isRecord,
  researchNodeWorkStatuses,
  researchNodeWorkStatusSchema,
  settled,
  type Agent,
  type FlowKind,
  type LifecycleStage,
  type MapActor,
  type OrgToolErrorCode,
  type ResearchLink,
  type ResearchMap,
  type ResearchNode,
  type ResearchNodeStatus,
  type Task,
} from "@babojubot/contracts";
import {
  BaseEdge,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useNodesInitialized,
  useReactFlow,
  useStore,
  ViewportPortal,
  getSmoothStepPath,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeChange,
  type NodeProps,
} from "@xyflow/react";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Link, useSearchParams } from "react-router";
import { z } from "zod";
import {
  ApiError,
  useEditResearchMap,
  useFlowTemplate,
  useResearchMap,
  useResearchNode,
  useTasks,
  type MapEdit,
} from "./api.ts";
import { elementsOf } from "./elements.ts";
import { Markdown } from "./markdown.tsx";
import { useToast } from "./toast.tsx";
import {
  formatTime,
  Loading,
  LoadError,
  mapOperationLabel,
  researchNodeStatusLabel,
  runLabel,
} from "./ui.tsx";

const NODE_W = 232;
const NODE_H = 76;
type XY = { x: number; y: number };

const statusTone: Record<ResearchNodeStatus, string> = {
  proposed: "text-slate-500",
  in_progress: "text-brand-600",
  done: "text-emerald-600",
  rejected: "text-rose-600",
  discarded: "text-slate-500 line-through",
};
/** 노드 종류는 템플릿 선언 순서대로 색을 받고, 색과 함께 늘 종류 글자로 보인다. */
const kindTones = [
  "bg-rose-50 text-rose-700 ring-rose-200",
  "bg-amber-50 text-amber-800 ring-amber-200",
  "bg-sky-50 text-sky-700 ring-sky-200",
  "bg-brand-50 text-brand-700 ring-brand-200",
  "bg-emerald-50 text-emerald-700 ring-emerald-200",
  "bg-slate-100 text-slate-700 ring-slate-200",
] as const;
/** 화살표 marker는 색마다 하나라 색과 함께 둔다. */
const linkColors = [
  { stroke: "#059669", marker: "rm-link-arrow-0" },
  { stroke: "#e11d48", marker: "rm-link-arrow-1" },
  { stroke: "#64748b", marker: "rm-link-arrow-2" },
  { stroke: "#d97706", marker: "rm-link-arrow-3" },
  { stroke: "#0284c7", marker: "rm-link-arrow-4" },
] as const;
type LinkColor = (typeof linkColors)[number];
const shortId = (id: string) => id.slice(0, 8);
const discarded = (n: ResearchNode) => isDiscarded(n.status);

const problemText: ReadonlyMap<string, string> = new Map<
  OrgToolErrorCode | "stage_closed",
  string
>([
  [
    "primary_cycle",
    "자기 자신이나 후손은 주 부모가 될 수 없습니다. 주 연결은 순환할 수 없습니다.",
  ],
  ["primary_parent_exists", "이미 주 부모가 있습니다."],
  [
    "node_discarded",
    "폐기된 노드는 폐기 취소만 할 수 있고 새 연결의 대상이 될 수 없습니다.",
  ],
  ["unknown_kind", "조직의 연구 흐름 템플릿에 없는 종류입니다."],
  ["stage_closed", "지금 조직 단계에서는 연구 지도를 편집할 수 없습니다."],
  ["not_found", "노드를 찾을 수 없습니다. 지도를 다시 불러왔습니다."],
  [
    "invalid_input",
    "입력을 확인하세요. 자기 자신과는 보조 연결을 맺을 수 없습니다.",
  ],
]);
const editFailure = (error: unknown) =>
  (error instanceof ApiError && error.code && problemText.get(error.code)) ||
  "저장했는지 확인하지 못했습니다. 다시 시도하세요.";

type MapIndex = {
  map: ResearchMap;
  byId: Map<string, ResearchNode>;
  children: Map<string, ResearchNode[]>;
  nodeKinds: FlowKind[];
  linkKinds: FlowKind[];
  tasksByNode: Map<string, Task[]>;
};
function indexMap(
  map: ResearchMap,
  template: { nodeKinds: FlowKind[]; linkKinds: FlowKind[] },
  tasks: Task[]
): MapIndex {
  const children = new Map<string, ResearchNode[]>();
  for (const n of map.nodes)
    if (n.parentNodeId)
      children.set(n.parentNodeId, [
        ...(children.get(n.parentNodeId) ?? []),
        n,
      ]);
  const tasksByNode = new Map<string, Task[]>();
  for (const t of tasks)
    if (t.researchNodeId)
      tasksByNode.set(t.researchNodeId, [
        ...(tasksByNode.get(t.researchNodeId) ?? []),
        t,
      ]);
  return {
    map,
    byId: new Map(map.nodes.map((n) => [n.id, n])),
    children,
    nodeKinds: template.nodeKinds,
    linkKinds: template.linkKinds,
    tasksByNode,
  };
}

/** 폐기된 노드도 포함한다. */
function descendantsOf(index: MapIndex, id: string) {
  const out = new Set<string>();
  const stack = [id];
  for (let at = stack.pop(); at !== undefined; at = stack.pop())
    for (const c of index.children.get(at) ?? [])
      if (!out.has(c.id)) {
        out.add(c.id);
        stack.push(c.id);
      }
  return out;
}

/** 숫자·문자열·배열·평범한 객체로 된 두 값의 내용이 같은가. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a))
    return (
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => same(item, b[i]))
    );
  if (!isRecord(a) || !isRecord(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => same(a[key], b[key]))
  );
}
/** 내용이 같은 항목은 이전 객체로 바꾸고, cache는 다음 비교를 위해 갱신한다. */
function reuse<T extends { id: string }>(cache: Map<string, T>, items: T[]) {
  const out = items.map((item) => {
    const prev = cache.get(item.id);
    return prev && same(prev, item) ? prev : item;
  });
  cache.clear();
  for (const item of out) cache.set(item.id, item);
  return out;
}

const kindLabel = (kinds: FlowKind[], name: string) =>
  kinds.find((k) => k.name === name)?.label ?? name;
const kindTone = (kinds: FlowKind[], name: string) => {
  const i = kinds.findIndex((k) => k.name === name);
  return i < 0 ? kindTones[5] : cyclic(kindTones, i);
};
const linkColor = (kinds: FlowKind[], name: string): LinkColor => {
  const i = kinds.findIndex((k) => k.name === name);
  return i < 0 ? linkColors[2] : cyclic(linkColors, i);
};

/** 제목·상태·보조 연결은 넣지 않아 그것이 바뀌어도 다시 배치하지 않는다. */
function layoutKey(nodes: ResearchNode[]) {
  return JSON.stringify(nodes.map((n) => [n.id, n.parentNodeId]));
}
const layoutPointSchema = z.object({ x: z.number(), y: z.number() });
const layoutItemsSchema = z.array(z.tuple([z.string(), z.string().nullable()]));
/** 좌표는 카드 왼쪽 위다. */
function layoutOf(key: string): Map<string, XY> {
  const items = layoutItemsSchema.parse(JSON.parse(key));
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: 14, ranksep: 72 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const [id] of items) g.setNode(id, { width: NODE_W, height: NODE_H });
  for (const [id, parent] of items) if (parent) g.setEdge(parent, id);
  dagre.layout(g);
  return new Map(
    items.map(([id]) => {
      const p = layoutPointSchema.parse(g.node(id));
      return [id, { x: p.x - NODE_W / 2, y: p.y - NODE_H / 2 }];
    })
  );
}

/** 초기 연구 승인 전에는 템플릿이 없어 지도도 없다. */
export function ResearchMapScreen({
  orgId,
  stage,
  agents,
}: {
  orgId: string;
  stage: LifecycleStage;
  agents: Agent[];
}) {
  const map = useResearchMap(orgId);
  const template = useFlowTemplate(orgId);
  const tasks = useTasks(orgId);
  // 조회 결과가 그대로면 같은 index를 쓴다. 지도는 index가 바뀔 때만 노드·연결을 다시 만든다.
  const index = useMemo(
    () =>
      map.data &&
      template.data &&
      indexMap(map.data, template.data, tasks.data ?? []),
    [map.data, template.data, tasks.data]
  );
  if (map.isPending || template.isPending) return <Loading />;
  if (map.isError)
    return <LoadError what="연구 지도" onRetry={() => void map.refetch()} />;
  if (template.isError)
    return (
      <LoadError
        what="연구 흐름 템플릿"
        onRetry={() => void template.refetch()}
      />
    );
  if (!index)
    return (
      <>
        <h1 className="mb-4 text-xl font-semibold">연구 지도</h1>
        <div className="card p-6 text-sm text-slate-500">
          아직 연구 지도가 없습니다.
        </div>
      </>
    );
  return (
    <ReactFlowProvider>
      <MapWorkspace
        orgId={orgId}
        canEdit={acceptsOwnerMapEdit(stage)}
        agents={agents}
        index={index}
      />
    </ReactFlowProvider>
  );
}

type CardData = {
  node: ResearchNode;
  kind: string;
  tone: string;
  tasks: number;
};
type CardNode = Node<CardData, "research">;

function ResearchCard({ data, selected }: NodeProps<CardNode>) {
  const { node, kind, tone, tasks } = data;
  const gone = discarded(node);
  const handle = "!h-1.5 !w-1.5 !min-w-0 !border-0 !opacity-0";
  return (
    <div
      style={{ width: NODE_W, height: NODE_H }}
      data-testid="map-node"
      data-node-id={node.id}
      data-status={node.status}
      className={`flex flex-col rounded-xl px-2.5 py-2 text-left transition-[opacity,box-shadow] duration-150 ${gone ? "border border-dashed border-slate-400 bg-slate-50" : "bg-white shadow-card ring-1 ring-slate-900/[0.07]"} ${selected ? "!ring-2 !ring-brand-500 shadow-lift" : ""}`}
    >
      <Handle
        type="target"
        position={Position.Left}
        isConnectable={false}
        className={handle}
      />
      <div className="flex items-center gap-1.5">
        <span
          className={`rounded-md px-1.5 py-0.5 text-[11px] font-semibold ring-1 ${tone}`}
        >
          {kind}
        </span>
        <span className={`text-[11px] font-medium ${statusTone[node.status]}`}>
          {researchNodeStatusLabel[node.status]}
        </span>
        <span className="ml-auto rounded bg-slate-100 px-1 text-[10px] text-slate-500">
          작업 {tasks}
        </span>
      </div>
      <div
        className={`mt-1 line-clamp-2 text-[12.5px] leading-snug break-words ${gone ? "text-slate-500 line-through" : "text-slate-800"}`}
        title={node.title}
      >
        {node.title}
      </div>
      <Handle
        type="source"
        position={Position.Right}
        isConnectable={false}
        className={handle}
      />
    </div>
  );
}
const nodeTypes = { research: memo(ResearchCard) };

const mapKeyboardHelp =
  "Tab으로 노드 사이를 옮겨 다닙니다. Enter나 Space로 노드를 고르면 상세 패널 제목으로 갑니다. 고른 노드에 포커스가 있으면 화살표 키로 카드 위치를 옮기고(Shift와 함께 크게), Escape로 선택을 풉니다. 아래 ‘노드·연결을 글로 보기’에 모든 노드와 연결이 표로 있습니다.";
const moveDirection: Record<string, string> = {
  up: "위",
  down: "아래",
  left: "왼쪽",
  right: "오른쪽",
};
const mapAriaLabels = {
  // 이름과 달리 keyboardDisabled는 키보드 조작을 켰을 때 노드에 연결되는 글이다(@xyflow/react 12.12 A11yDescriptions).
  "node.a11yDescription.default": mapKeyboardHelp,
  "node.a11yDescription.keyboardDisabled": mapKeyboardHelp,
  "node.a11yDescription.ariaLiveMessage": ({
    direction,
  }: {
    direction: string;
    x: number;
    y: number;
  }) => `고른 노드를 ${moveDirection[direction] ?? direction}로 옮겼습니다`,
  "edge.a11yDescription.default": "",
  "controls.ariaLabel": "지도 보기 조절",
  "controls.zoomIn.ariaLabel": "확대",
  "controls.zoomOut.ariaLabel": "축소",
  "controls.fitView.ariaLabel": "한눈에 보기",
};
// 배경 점·덮개를 깔 노드 바깥 여백(지도 좌표).
const AROUND = 20_000;
// 지도 안의 쌓는 순서: 배경 점(-2) < 정적 연결(-1) < 노드(0) < 덮개(1) < 강조 노드·주 연결(2) < 선택 노드에 닿은 보조 연결(5).
const FOCUS_Z = 2;
const TOUCH_Z = 5;

// 같은 두 노드 사이 차선의 간격. 종류 이름표가 겹치지 않도록 이름표 높이만큼 위아래로 벌린다.
const LANE_GAP = 24;
// 연결 핸들에서 나가는 쪽으로 둔 bezier 제어점의 거리. React Flow 기본 bezier(curvature 0.25)와 같은 식이다.
const reach = (distance: number) =>
  distance >= 0 ? distance / 2 : 0.25 * 25 * Math.sqrt(-distance);

function lanePath(
  sx: number,
  sy: number,
  tx: number,
  ty: number,
  lane: number
) {
  const a = reach(tx - sx);
  // 두 제어점을 같이 옮기면 곡선 가운데가 3/4만큼 움직인다.
  const shift = (lane * LANE_GAP) / 0.75;
  const c1 = { x: sx + a, y: sy + shift };
  const c2 = { x: tx - a, y: ty + shift };
  return {
    path: `M${sx},${sy} C${c1.x},${c1.y} ${c2.x},${c2.y} ${tx},${ty}`,
    labelX: (sx + 3 * c1.x + 3 * c2.x + tx) / 8,
    labelY: (sy + 3 * c1.y + 3 * c2.y + ty) / 8,
  };
}

type LinkEdgeType = Edge<{ lane: number }, "link">;
function LinkEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  data,
  style,
  markerEnd,
  label,
  labelStyle,
  labelBgStyle,
}: EdgeProps<LinkEdgeType>) {
  return (
    <BaseEdge
      id={id}
      {...lanePath(sourceX, sourceY, targetX, targetY, data?.lane ?? 0)}
      label={label}
      labelStyle={labelStyle}
      labelBgStyle={labelBgStyle}
      style={style}
      markerEnd={markerEnd}
    />
  );
}
const edgeTypes = { link: memo(LinkEdge) };

// React Flow는 카드 핸들(6px) 바깥 끝을 연결 끝점으로 쓴다. 카드 크기가 고정이라 정적 레이어도 같은 끝점을 계산한다.
const HANDLE_HALF = 3;
function ends(source: XY, target: XY) {
  return {
    sourceX: source.x + NODE_W + HANDLE_HALF,
    sourceY: source.y + NODE_H / 2,
    targetX: target.x - HANDLE_HALF,
    targetY: target.y + NODE_H / 2,
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
  };
}

/** React Flow 화살표 marker와 같은 모양(viewBox -10..10, 선 굵기 단위). */
function ArrowMarker({
  id,
  color,
  closed,
  size,
}: {
  id: string;
  color: string;
  closed: boolean;
  size: number;
}) {
  return (
    <marker
      id={id}
      markerWidth={size}
      markerHeight={size}
      viewBox="-10 -10 20 20"
      markerUnits="strokeWidth"
      orient="auto-start-reverse"
      refX="0"
      refY="0"
    >
      <polyline
        style={{ stroke: color, fill: closed ? color : "none", strokeWidth: 1 }}
        strokeLinecap="round"
        strokeLinejoin="round"
        points={closed ? "-5,-4 0,0 -5,4 -5,-4" : "-5,-4 0,0 -5,4"}
      />
    </marker>
  );
}

type StaticLink = {
  id: string;
  source: string;
  target: string;
  color: LinkColor;
  lane: number;
};
const MISSING: XY = { x: 0, y: 0 };
const positionIn = (positions: ReadonlyMap<string, XY>, id: string) =>
  positions.get(id) ?? MISSING;
function PrimaryPath({ id, from, to }: { id: string; from: XY; to: XY }) {
  return (
    <path
      data-id={id}
      d={getSmoothStepPath(ends(from, to))[0]}
      fill="none"
      stroke="#94a3b8"
      strokeWidth={1.5}
      markerEnd="url(#rm-primary-arrow)"
    />
  );
}
const MemoPrimaryPath = memo(PrimaryPath);
function LinkPath({
  id,
  from,
  to,
  lane,
  color,
}: {
  id: string;
  from: XY;
  to: XY;
  lane: number;
  color: LinkColor;
}) {
  const e = ends(from, to);
  return (
    <path
      data-id={id}
      d={lanePath(e.sourceX, e.sourceY, e.targetX, e.targetY, lane).path}
      fill="none"
      stroke={color.stroke}
      strokeWidth={1.2}
      markerEnd={`url(#${color.marker})`}
    />
  );
}
const MemoLinkPath = memo(LinkPath);
type EdgeSet = { primary: [string, string][]; links: StaticLink[] };
/** 선택해도 바뀌지 않아 다시 그리지 않는다. 노드를 끄는 동안 움직이는 노드의 연결은 moving 레이어(합성 레이어 한 장)로 옮겨 나머지 연결을 매 프레임 다시 그리지 않는다. */
function EdgeLayer({
  moving = false,
  positions,
  edges,
}: {
  moving?: boolean;
  positions: Map<string, XY>;
  edges: EdgeSet;
}) {
  const at = (id: string) => positionIn(positions, id);
  const primary = edges.primary.map(([parent, child]) => (
    <MemoPrimaryPath
      key={child}
      id={`primary:${child}`}
      from={at(parent)}
      to={at(child)}
    />
  ));
  const links = edges.links.map((l) => (
    <MemoLinkPath
      key={l.id}
      id={l.id}
      from={at(l.source)}
      to={at(l.target)}
      lane={l.lane}
      color={l.color}
    />
  ));
  // 화살표 marker는 정적 레이어에만 정의하고 moving 레이어도 같은 ID로 쓴다.
  if (moving)
    return (
      <svg className="rm-layer rm-moving-layer" aria-hidden="true">
        {primary}
        <g className="rm-links">{links}</g>
      </svg>
    );
  return (
    <>
      <svg className="rm-layer" aria-hidden="true">
        <defs>
          <ArrowMarker id="rm-primary-arrow" color="#94a3b8" closed size={14} />
          {linkColors.map(({ stroke, marker }) => (
            <ArrowMarker
              key={marker}
              id={marker}
              color={stroke}
              closed={false}
              size={12}
            />
          ))}
        </defs>
        {primary}
      </svg>
      <svg className="rm-layer rm-links" aria-hidden="true">
        {links}
      </svg>
    </>
  );
}
const MemoEdgeLayer = memo(EdgeLayer);

type Panel = { mode: "add_root" } | { mode: "node"; id: string } | null;

function MapWorkspace({
  orgId,
  canEdit,
  agents,
  index,
}: {
  orgId: string;
  canEdit: boolean;
  agents: Agent[];
  index: MapIndex;
}) {
  const helpId = useId();
  // 직접 옮긴 위치(카드 왼쪽 위)이며 자동 재배치에도 유지한다.
  const [pinned, setPinned] = useState<Map<string, XY>>(new Map());
  const [live, setLive] = useState<Map<string, XY> | null>(null);
  const drag = useRef<{
    id: string;
    /** 잡은 노드의 처음 위치. */
    from: XY;
    start: Map<string, XY>;
    moved?: Map<string, XY>;
  } | null>(null);
  const [addingRoot, setAddingRoot] = useState(false);
  const [params, setParams] = useSearchParams();
  const rf = useReactFlow();
  const initialized = useNodesInitialized();

  const requested = params.get("node") ?? undefined;
  const selected =
    requested && index.byId.has(requested) ? requested : undefined;
  // 사용자가 고른 때만 상세 패널 제목으로 포커스를 옮기고, 주소로 연 선택은 옮기지 않는다.
  const heading = useRef<HTMLHeadingElement>(null);
  const focusDetail = useRef(false);
  // 지도에 넘기는 처리 함수는 선택이 바뀔 때만 바뀐다. React Flow는 이것이 바뀌면 모든 노드를 다시 그린다.
  const select = useCallback(
    (id?: string) => {
      if (id === selected) {
        if (id) heading.current?.focus();
        return;
      }
      const next = new URLSearchParams(params);
      if (id) next.set("node", id);
      else next.delete("node");
      setParams(next, { replace: true });
      if (id) {
        setAddingRoot(false);
        focusDetail.current = true;
      }
    },
    [selected, params, setParams]
  );
  useEffect(() => {
    if (!focusDetail.current || !selected) return;
    focusDetail.current = false;
    heading.current?.focus();
  }, [selected]);
  const onNodeClick = useCallback(
    (_: unknown, n: CardNode) => select(n.id),
    [select]
  );
  const onPaneClick = useCallback(() => select(undefined), [select]);
  const panel: Panel = selected
    ? { mode: "node", id: selected }
    : addingRoot && canEdit
      ? { mode: "add_root" }
      : null;

  const mapNodes = index.map.nodes;
  const key = useMemo(() => layoutKey(mapNodes), [mapNodes]);
  const laidOut = useMemo(() => layoutOf(key), [key]);

  const focus = useMemo(() => {
    if (!selected) return undefined;
    const set = new Set<string>();
    for (
      let n = index.byId.get(selected);
      n && !set.has(n.id);
      n = n.parentNodeId ? index.byId.get(n.parentNodeId) : undefined
    )
      set.add(n.id);
    for (const id of descendantsOf(index, selected)) set.add(id);
    for (const l of index.map.links)
      if (l.sourceNodeId === selected || l.targetNodeId === selected) {
        set.add(l.sourceNodeId);
        set.add(l.targetNodeId);
      }
    return set;
  }, [index, selected]);
  // 흐리게 하기는 지도 위 덮개(rm-veil) 한 장으로 하고, 강조할 노드만 덮개 위로 올린다. 덮개 아래 지도는 다시 그리지 않는다.
  const focusCss = useMemo(
    () =>
      focus &&
      `.rm-focus :is(${[...focus].map((id) => `.react-flow__node[data-id="${id}"]`).join()}){z-index:${FOCUS_Z}!important}`,
    [focus]
  );

  /** 끄는 중이 아닐 때의 위치. */
  const placedNodes = useMemo(
    () =>
      mapNodes.map((n): [ResearchNode, XY] => [
        n,
        pinned.get(n.id) ?? positionIn(laidOut, n.id),
      ]),
    [mapNodes, pinned, laidOut]
  );
  const restingPositions = useMemo(
    () => new Map(placedNodes.map(([n, resting]) => [n.id, resting])),
    [placedNodes]
  );
  const positions = useMemo(
    () => (live ? new Map([...restingPositions, ...live]) : restingPositions),
    [restingPositions, live]
  );
  // React Flow는 객체가 바뀐 노드·연결만 다시 그린다. 내용이 같으면 이전 객체를 다시 쓴다.
  const [cardCache] = useState(() => new Map<string, CardNode>());
  const nodes = useMemo(
    () =>
      reuse(
        cardCache,
        placedNodes.map(([n, resting]): CardNode => ({
          id: n.id,
          type: "research",
          position: live?.get(n.id) ?? resting,
          // 카드 크기는 고정이다. 다시 그려도 측정값과 연결 핸들 위치를 잃지 않게 함께 넘긴다.
          measured: { width: NODE_W, height: NODE_H },
          selected: n.id === selected,
          ariaLabel: `${n.title} · ${kindLabel(index.nodeKinds, n.kind)} · ${researchNodeStatusLabel[n.status]} · 작업 ${index.tasksByNode.get(n.id)?.length ?? 0}`,
          domAttributes:
            n.id === selected ? { "aria-current": "true" } : undefined,
          data: {
            node: n,
            kind: kindLabel(index.nodeKinds, n.kind),
            tone: kindTone(index.nodeKinds, n.kind),
            tasks: index.tasksByNode.get(n.id)?.length ?? 0,
          },
        }))
      ),
    [cardCache, placedNodes, live, selected, index]
  );

  const structure = useMemo(() => {
    const primary: [string, string][] = [];
    for (const n of mapNodes)
      if (n.parentNodeId) primary.push([n.parentNodeId, n.id]);
    const shown = index.map.links;
    const pair = (l: ResearchLink) => `${l.sourceNodeId}>${l.targetNodeId}`;
    // 같은 두 노드를 잇는 연결은 나란한 차선에 놓는다. 차선은 묶음을 다 센 뒤에 정해진다.
    const bundles = new Map<string, { size: number }>();
    const placed = shown.map((link) => {
      const bundle = bundles.get(pair(link)) ?? { size: 0 };
      bundles.set(pair(link), bundle);
      return { link, bundle, order: bundle.size++ };
    });
    const links = placed.map(
      ({ link, bundle, order }): StaticLink & { link: ResearchLink } => ({
        id: link.id,
        source: link.sourceNodeId,
        target: link.targetNodeId,
        color: linkColor(index.linkKinds, link.kind),
        lane: order - (bundle.size - 1) / 2,
        link,
      })
    );
    return { primary, links };
  }, [mapNodes, index]);

  const [edgeCache] = useState(() => new Map<string, Edge>());
  const edges = useMemo(() => {
    const fresh: Edge[] = [];
    if (!focus) return reuse(edgeCache, fresh);
    for (const [parent, child] of structure.primary)
      if (focus.has(child) && focus.has(parent))
        fresh.push({
          id: `primary:${child}`,
          source: parent,
          target: child,
          type: "smoothstep",
          selectable: false,
          zIndex: FOCUS_Z,
          style: { stroke: "#4338ca", strokeWidth: 2.2 },
          markerEnd: {
            type: MarkerType.ArrowClosed,
            color: "#4338ca",
            width: 14,
            height: 14,
          },
        });
    for (const l of structure.links) {
      if (l.source !== selected && l.target !== selected) continue;
      const color = l.color.stroke;
      fresh.push({
        // 관계 ID를 그대로 쓴다. 같은 두 노드 사이의 여러 연결이 합쳐지지 않는다.
        id: l.id,
        source: l.source,
        target: l.target,
        type: "link",
        data: { lane: l.lane },
        selectable: false,
        zIndex: TOUCH_Z,
        className: "rm-link",
        label: kindLabel(index.linkKinds, l.link.kind),
        labelStyle: { fill: color, fontWeight: 600, fontSize: 11 },
        labelBgStyle: { fill: "white" },
        style: { stroke: color, strokeWidth: 2, strokeOpacity: 0.95 },
        markerEnd: { type: MarkerType.Arrow, color, width: 12, height: 12 },
      });
    }
    return reuse(edgeCache, fresh);
  }, [edgeCache, structure, focus, index, selected]);
  // 움직이는 노드 집합은 끄는 동안 그대로다.
  const movingIds = live ? [...live.keys()].join() : "";
  const split = useMemo(() => {
    if (!movingIds) return { fixed: structure, moving: undefined };
    const ids = new Set(movingIds.split(","));
    const moves = (a: string, b: string) => ids.has(a) || ids.has(b);
    return {
      fixed: {
        primary: structure.primary.filter(([p, c]) => !moves(p, c)),
        links: structure.links.filter((l) => !moves(l.source, l.target)),
      },
      moving: {
        primary: structure.primary.filter(([p, c]) => moves(p, c)),
        links: structure.links.filter((l) => moves(l.source, l.target)),
      },
    };
  }, [structure, movingIds]);
  const staticEdges = useMemo(
    () => <MemoEdgeLayer positions={restingPositions} edges={split.fixed} />,
    [restingPositions, split.fixed]
  );

  // 점선 간격은 화면에서 일정하게 둔다. 축소해도 점선 조각이 촘촘해지지 않아 그리는 비용이 늘지 않는다.
  const dashScale = useStore((s) =>
    Math.min(8, 2 ** Math.max(0, Math.round(Math.log2(1 / s.transform[2]))))
  );
  // 배경 점과 덮개가 덮을 범위: 자동 배치 위치 바깥으로 넉넉히. 노드를 끄는 동안 바뀌지 않아 이 큰 요소를 다시 그리지 않는다.
  const around = useMemo(() => {
    const at = [...laidOut.values()];
    const xs = at.map((p) => p.x);
    const ys = at.map((p) => p.y);
    const left = Math.min(0, ...xs) - AROUND;
    const top = Math.min(0, ...ys) - AROUND;
    return {
      left,
      top,
      width: Math.max(0, ...xs) + NODE_W + AROUND - left,
      height: Math.max(0, ...ys) + NODE_H + AROUND - top,
    };
  }, [laidOut]);

  // 화면 맞춤은 처음 열 때만 한다. 이후 재배치는 사용자의 viewport를 유지한다.
  const fitted = useRef(false);
  useEffect(() => {
    if (!initialized || fitted.current) return;
    fitted.current = true;
    requestAnimationFrame(
      () => void rf.fitView({ padding: 0.12, maxZoom: 1, minZoom: 0.45 })
    );
  }, [initialized, rf]);

  // 끄는 동안 처리 함수가 바뀌지 않게 한다. 바뀌면 React Flow가 store를 갱신해 모든 노드의 구독을 다시 계산한다.
  const pin = useCallback(
    (moved: Map<string, XY>) =>
      setPinned((current) => new Map([...current, ...moved])),
    []
  );
  const onNodesChange = useCallback(
    (changes: NodeChange<CardNode>[]) => {
      for (const c of changes) {
        if (c.type === "select" && c.selected) select(c.id);
        if (c.type !== "position" || !c.position) continue;
        const session = drag.current;
        if (session?.id === c.id) {
          const dx = c.position.x - session.from.x;
          const dy = c.position.y - session.from.y;
          session.moved = new Map(
            [...session.start].map(([id, p]) => [
              id,
              { x: p.x + dx, y: p.y + dy },
            ])
          );
          setLive(session.moved);
        } else if (!c.dragging) pin(new Map([[c.id, c.position]])); // 키보드로 옮긴 위치
      }
    },
    [select, pin]
  );
  const onNodeDragStart = useCallback(
    (_: unknown, n: CardNode) => {
      const from = restingPositions.get(n.id);
      // 끌기 시작할 때 이미 지도에서 빠진 노드는 옮길 것이 없다.
      if (!from) return;
      const start = new Map([[n.id, from]]);
      for (const id of descendantsOf(index, n.id)) {
        const at = restingPositions.get(id);
        if (at) start.set(id, at);
      }
      drag.current = { id: n.id, from, start };
    },
    [index, restingPositions]
  );
  const onNodeDragStop = useCallback(() => {
    const moved = drag.current?.moved;
    drag.current = null;
    if (moved) pin(moved);
    setLive(null);
  }, [pin]);

  const node = selected ? index.byId.get(selected) : undefined;

  // 패널이 닫힐 때 포커스는 패널 안에 있었을 때만 돌려보낸다. 포인터로 지도 바탕을 눌러 닫으면 포커스가 이미 패널 밖이다.
  const canvas = useRef<HTMLDivElement>(null);
  const addRoot = useRef<HTMLButtonElement>(null);
  const focusInPanel = useRef(false);
  const openedFrom = useRef<string | null>(null);
  const open = panel !== null;
  const openedNode = panel?.mode === "node" ? panel.id : null;
  useEffect(() => {
    if (open) openedFrom.current = openedNode;
  }, [open, openedNode]);
  const wasOpen = useRef(open);
  useLayoutEffect(() => {
    if (wasOpen.current && !open && focusInPanel.current) {
      focusInPanel.current = false;
      const id = openedFrom.current;
      const firstInMap = (selector: string) =>
        canvas.current
          ? elementsOf(HTMLElement, canvas.current, selector)[0]
          : undefined;
      // 노드가 남았는지는 조회 결과로 본다. React Flow는 사라진 노드의 DOM을 한 박자 뒤에 지운다.
      const target =
        (id &&
          index.byId.has(id) &&
          firstInMap(`.react-flow__node[data-id="${CSS.escape(id)}"]`)) ||
        (!id && addRoot.current) ||
        firstInMap(".react-flow__controls-fitview");
      target?.focus();
    }
    wasOpen.current = open;
  }, [open, index]);
  // React Flow는 고른 노드를 다시 고르지 않으므로, 이미 고른 노드의 Enter·Space는 여기서 상세 패널 제목으로 보낸다.
  const onCanvasKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!(e.target instanceof Element)) return;
    const card = e.target.closest(".react-flow__node");
    if (!(card instanceof HTMLElement)) return;
    const id = card.getAttribute("data-id");
    if (!id || id !== selected) return;
    if (e.key === "Escape") {
      select(undefined);
      // React Flow는 Escape로 선택을 풀며 다음 프레임에 노드에서 포커스를 뺀다(handleNodeClick). 그 뒤에 그 노드로 되돌려
      // 키보드 자리를 잃지 않는다. 이 처리기는 노드의 처리기 뒤에 불려 같은 프레임에서 그보다 늦게 돈다.
      requestAnimationFrame(() => card.focus());
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      heading.current?.focus();
    }
  };

  return (
    <div className="flex flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="mr-2 text-xl font-semibold">연구 지도</h1>
        {canEdit && (
          <button
            ref={addRoot}
            className="btn-primary py-1 text-xs"
            onClick={() => {
              select(undefined);
              setAddingRoot(true);
            }}
          >
            ＋ 최상위 노드
          </button>
        )}
        {pinned.size > 0 && (
          <button
            className="btn-soft py-1 text-xs"
            onClick={() => setPinned(new Map())}
            title="직접 옮긴 위치를 지우고 자동 배치로 돌아갑니다"
          >
            ↺ 자동 정렬로 되돌리기 ({pinned.size})
          </button>
        )}
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 lg:flex-row">
        <div
          ref={canvas}
          className={`rm-canvas card relative h-[60vh] min-h-[420px] flex-1 overflow-hidden lg:h-auto ${focus ? "rm-focus" : ""}`}
          style={{ "--rm-dash-scale": dashScale }}
          data-testid="map-canvas"
          onKeyDown={onCanvasKeyDown}
        >
          {focusCss && <style>{focusCss}</style>}
          {!index.map.nodes.length ? (
            <div className="absolute inset-0 z-10 flex items-center justify-center p-6 text-center text-sm text-slate-500">
              <div>
                아직 연구 노드가 없습니다.
                {canEdit && (
                  <div className="mt-3">
                    <button
                      className="btn-soft"
                      onClick={() => setAddingRoot(true)}
                    >
                      직접 최상위 노드 추가
                    </button>
                  </div>
                )}
              </div>
            </div>
          ) : null}
          <p id={helpId} className="sr-only">
            {mapKeyboardHelp}
          </p>
          <ReactFlow<CardNode>
            aria-label="연구 지도 그래프"
            aria-describedby={helpId}
            ariaLabelConfig={mapAriaLabels}
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            onNodesChange={onNodesChange}
            onNodeClick={onNodeClick}
            onPaneClick={onPaneClick}
            onNodeDragStart={onNodeDragStart}
            onNodeDragStop={onNodeDragStop}
            selectNodesOnDrag={false}
            nodesConnectable={false}
            edgesFocusable={false}
            deleteKeyCode={null}
            // 노드는 모두 그린다. 보이는 노드만 그리면 화면을 끌 때마다 카드가 생기고 사라지며 그 아래 연결까지 다시 그려,
            // 보조 연결이 많은 지도에서 더 느렸다(500노드·보조 500개 1280px: 끌기 28fps, 모두 그리기 53fps).
            onlyRenderVisibleElements={false}
            minZoom={0.08}
            proOptions={{ hideAttribution: true }}
          >
            {/* 배경 점·연결·덮개도 지도와 함께 옮겨지는 레이어에 둔다. 화면을 끌 때 다시 그리지 않는다. */}
            <ViewportPortal>
              {staticEdges}
              {split.moving && (
                <MemoEdgeLayer
                  moving
                  positions={positions}
                  edges={split.moving}
                />
              )}
              <div className="rm-dots" style={around} />
              <div className="rm-veil" style={around} />
            </ViewportPortal>
            <Controls showInteractive={false} position="bottom-left" />
          </ReactFlow>
        </div>

        {panel && (
          <aside
            className="card scrollbar-thin animate-fade-up w-full shrink-0 overflow-auto p-4 lg:max-h-[calc(100vh-9rem)] lg:w-[340px]"
            aria-label="노드 상세"
            onFocus={() => (focusInPanel.current = true)}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget))
                focusInPanel.current = false;
            }}
          >
            {panel.mode === "add_root" ? (
              <Section
                title="최상위 노드 추가"
                onClose={() => setAddingRoot(false)}
              >
                <AddNodeForm
                  orgId={orgId}
                  index={index}
                  onDone={(id) => select(id)}
                />
              </Section>
            ) : (
              node && (
                <NodeDetail
                  key={node.id}
                  orgId={orgId}
                  node={node}
                  index={index}
                  agents={agents}
                  canEdit={canEdit}
                  select={select}
                  heading={heading}
                  onCenter={() =>
                    void rf.fitView({
                      nodes: [{ id: node.id }],
                      maxZoom: 1.1,
                      duration: 300,
                    })
                  }
                />
              )
            )}
          </aside>
        )}
      </div>
      <MapTextView index={index} select={select} />
    </div>
  );
}

/** 부모가 지도에 없는 노드는 최상위로 본다. */
function treeOrder(index: MapIndex) {
  const out: { node: ResearchNode; depth: number }[] = [];
  const seen = new Set<string>();
  const visit = (n: ResearchNode, depth: number) => {
    if (seen.has(n.id)) return;
    seen.add(n.id);
    out.push({ node: n, depth });
    for (const c of index.children.get(n.id) ?? []) visit(c, depth + 1);
  };
  for (const n of index.map.nodes)
    if (!n.parentNodeId || !index.byId.has(n.parentNodeId)) visit(n, 0);
  for (const n of index.map.nodes) visit(n, 0);
  return out;
}

function MapTextView({
  index,
  select,
}: {
  index: MapIndex;
  select: (id?: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const linksTitle = useId();
  const { nodes, links } = index.map;
  const title = (id: string) => index.byId.get(id)?.title ?? shortId(id);
  return (
    <details
      className="card p-3 text-sm"
      data-testid="map-text-view"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="cursor-pointer rounded font-medium text-slate-700 focus-visible:outline-2 focus-visible:outline-brand-500">
        노드·연결을 글로 보기 (노드 {nodes.length}개 · 보조 연결 {links.length}
        개)
      </summary>
      {open && (
        <div className="mt-3 space-y-4">
          {nodes.length ? (
            <div className="scrollbar-thin overflow-x-auto">
              <table className="w-full text-left text-xs">
                <caption className="pb-1 text-left text-slate-600">
                  연구 노드 {nodes.length}개 · 주 부모 아래로 들여 씀
                </caption>
                <thead className="text-slate-600">
                  <tr>
                    <th className="py-1 pr-3 font-medium">노드</th>
                    <th className="py-1 pr-3 font-medium">종류</th>
                    <th className="py-1 pr-3 font-medium">상태</th>
                    <th className="py-1 font-medium">주 부모</th>
                  </tr>
                </thead>
                <tbody>
                  {treeOrder(index).map(({ node: n, depth }) => (
                    <tr
                      key={n.id}
                      data-node-id={n.id}
                      className="border-t border-slate-100 align-top"
                    >
                      <th
                        scope="row"
                        className="py-1 pr-3 font-normal"
                        style={{ paddingLeft: `${depth * 0.75}rem` }}
                      >
                        <button
                          type="button"
                          onClick={() => select(n.id)}
                          className={`text-left break-words text-brand-700 hover:underline ${discarded(n) ? "line-through" : ""}`}
                        >
                          {n.title}
                        </button>
                      </th>
                      <td className="py-1 pr-3 whitespace-nowrap">
                        {kindLabel(index.nodeKinds, n.kind)}
                      </td>
                      <td className="py-1 pr-3 whitespace-nowrap">
                        {researchNodeStatusLabel[n.status]}
                      </td>
                      <td className="py-1 break-words text-slate-700">
                        {n.parentNodeId
                          ? title(n.parentNodeId)
                          : "없음 (최상위)"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-slate-600">연구 노드가 없습니다.</p>
          )}
          <section aria-labelledby={linksTitle}>
            <h3
              id={linksTitle}
              className="mb-1 text-xs font-semibold text-slate-700"
            >
              보조 연결 {links.length}개
            </h3>
            {links.length ? (
              <ul className="space-y-0.5 text-xs text-slate-700">
                {links.map((l) => (
                  <li key={l.id} data-link-id={l.id}>
                    “{title(l.sourceNodeId)}” → “{title(l.targetNodeId)}”:{" "}
                    {kindLabel(index.linkKinds, l.kind)}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-slate-600">보조 연결이 없습니다.</p>
            )}
          </section>
        </div>
      )}
    </details>
  );
}

type Form = "child" | "parent" | "link" | null;

function NodeDetail({
  orgId,
  node,
  index,
  agents,
  canEdit,
  select,
  heading,
  onCenter,
}: {
  orgId: string;
  node: ResearchNode;
  index: MapIndex;
  agents: Agent[];
  canEdit: boolean;
  select: (id?: string) => void;
  heading: RefObject<HTMLHeadingElement | null>;
  onCenter: () => void;
}) {
  const [form, setForm] = useState<Form>(null);
  const detail = useResearchNode(orgId, node.id);
  const status = useEditResearchMap(orgId);
  const editable = canEdit && !discarded(node);
  const parent = node.parentNodeId
    ? index.byId.get(node.parentNodeId)
    : undefined;
  const kids = index.children.get(node.id) ?? [];
  const out = index.map.links.filter((l) => l.sourceNodeId === node.id);
  const inn = index.map.links.filter((l) => l.targetNodeId === node.id);
  const agentName = (id: string) =>
    agents.find((a) => a.id === id)?.name ?? "에이전트";
  const ref = (id: string) => {
    const x = index.byId.get(id);
    return (
      <button
        key={id}
        onClick={() => select(id)}
        className="block max-w-full truncate text-left text-brand-600 hover:underline"
        title={x?.title}
      >
        <span
          className={
            x && discarded(x) ? "text-slate-500 line-through" : "text-slate-600"
          }
        >
          {x?.title}
        </span>
      </button>
    );
  };
  const linkRow = (l: ResearchLink, outgoing: boolean) => {
    const color = linkColor(index.linkKinds, l.kind).stroke;
    const label = kindLabel(index.linkKinds, l.kind);
    return (
      <div
        key={l.id}
        className="flex min-w-0 items-center gap-1"
        data-link-id={l.id}
      >
        <span className="shrink-0 font-medium" style={{ color }}>
          {outgoing ? `─${label}→` : `←${label}─`}
        </span>
        <span className="min-w-0 flex-1">
          {ref(outgoing ? l.targetNodeId : l.sourceNodeId)}
        </span>
      </div>
    );
  };
  const row = "grid grid-cols-[4.5rem_1fr] gap-2 text-xs";
  const by = (actor: MapActor) =>
    actor.author === "owner" ? "사용자" : agentName(actor.agentId);

  return (
    <div className="space-y-4" data-testid="node-detail" data-node-id={node.id}>
      <div>
        <div className="flex items-center gap-1.5">
          {/* 제목은 아래 칸에 보이므로 여기서는 화면 읽기 프로그램에만 읽힌다. */}
          <h2
            ref={heading}
            tabIndex={-1}
            data-testid="node-heading"
            className="flex min-w-0 items-center gap-1.5 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-2"
          >
            <span className="sr-only">{node.title} · </span>
            <span
              className={`rounded-md px-1.5 py-0.5 text-[11px] font-semibold ring-1 ${kindTone(index.nodeKinds, node.kind)}`}
            >
              {kindLabel(index.nodeKinds, node.kind)}
            </span>
            <span
              className={`text-[11px] font-medium ${statusTone[node.status]}`}
              data-testid="node-status"
            >
              {researchNodeStatusLabel[node.status]}
            </span>
          </h2>
          <button
            onClick={onCenter}
            className="btn-ghost ml-auto px-1.5 py-0.5 text-xs"
            title="지도에서 이 노드로 이동"
            aria-label="지도에서 이 노드로 이동"
          >
            ◎
          </button>
          <button
            onClick={() => select(undefined)}
            className="btn-ghost px-1.5 py-0.5 text-xs"
            aria-label="상세 닫기"
          >
            ✕
          </button>
        </div>
        {editable ? (
          <TitleForm orgId={orgId} node={node} />
        ) : (
          <p
            className={`mt-2 text-sm font-semibold break-words ${discarded(node) ? "text-slate-600 line-through" : ""}`}
            data-testid="node-title"
          >
            {node.title}
          </p>
        )}
        {editable && (
          <div className="mt-2 flex items-center gap-2 text-xs text-slate-500">
            상태
            <select
              aria-label="상태"
              value={node.status}
              disabled={status.isPending}
              onChange={(e) =>
                void settled(
                  status.mutateAsync({
                    op: "update_node",
                    nodeId: node.id,
                    input: {
                      status: researchNodeWorkStatusSchema.parse(
                        e.target.value
                      ),
                    },
                  })
                )
              }
              className="rounded-lg bg-white px-2 py-1 text-xs text-slate-700 ring-1 ring-slate-200"
            >
              {researchNodeWorkStatuses.map((s) => (
                <option key={s} value={s}>
                  {researchNodeStatusLabel[s]}
                </option>
              ))}
            </select>
          </div>
        )}
        {status.isError && <Problem error={status.error} />}
        {node.body && (
          <Markdown text={node.body} className="mt-2 text-xs text-slate-600" />
        )}
      </div>

      <div className="space-y-2.5 text-sm">
        <div className={row}>
          <span className="text-slate-500">주 부모</span>
          {parent ? (
            ref(parent.id)
          ) : (
            <span className="text-slate-500">없음 (최상위)</span>
          )}
        </div>
        <div className={row}>
          <span className="text-slate-500">하위 {kids.length}</span>
          <div className="min-w-0 space-y-0.5">
            {kids.length ? (
              kids.map((k) => ref(k.id))
            ) : (
              <span className="text-slate-500">없음</span>
            )}
          </div>
        </div>
        <div className={row}>
          <span className="text-slate-500">보조 {out.length + inn.length}</span>
          <div className="min-w-0 space-y-0.5">
            {!out.length && !inn.length && (
              <span className="text-slate-500">없음</span>
            )}
            {out.map((l) => linkRow(l, true))}
            {inn.map((l) => linkRow(l, false))}
          </div>
        </div>
        <section className={row} aria-label="연결 작업">
          <span className="text-slate-500">연결 작업</span>
          <div className="min-w-0 space-y-1">
            {detail.isPending ? (
              <span className="text-slate-500">불러오는 중…</span>
            ) : detail.isError ? (
              <button
                className="text-rose-700 underline"
                onClick={() => void detail.refetch()}
              >
                불러오지 못했습니다. 다시 시도
              </button>
            ) : !detail.data.tasks.length ? (
              <span className="text-slate-500">없음</span>
            ) : (
              detail.data.tasks.map((t) => (
                <div key={t.id}>
                  <Link
                    to={`/orgs/${orgId}/tasks/${t.id}`}
                    className="font-medium break-words text-brand-600 hover:underline"
                  >
                    {t.title} →
                  </Link>
                  {detail.data.artifacts
                    .filter((a) => a.taskId === t.id)
                    .map((a) => (
                      <Link
                        key={a.id}
                        to={`/orgs/${orgId}/artifacts/${a.id}`}
                        className="block break-words text-brand-600 hover:underline"
                      >
                        📄 {a.title}
                      </Link>
                    ))}
                </div>
              ))
            )}
          </div>
        </section>
        <div className={row}>
          <span className="text-slate-500">만든 이</span>
          <span className="text-slate-600">
            {by(node.createdBy)}
            {node.createdBy.author === "agent" && (
              <>
                {" · "}
                <Link
                  to={`/orgs/${orgId}/runs/${node.createdBy.runId}`}
                  title={runLabel(node.createdBy.runId)}
                  className="text-brand-600 hover:underline"
                >
                  실행 시도
                </Link>
              </>
            )}
          </span>
        </div>
      </div>

      {editable && (
        <div className="grid grid-cols-3 gap-1.5">
          {(
            [
              ["child", "＋ 하위 노드"],
              ["parent", "주 부모 변경"],
              ["link", "보조 연결"],
            ] as const
          ).map(([f, label]) => (
            <button
              key={f}
              aria-expanded={form === f}
              className={`btn-soft px-1 text-xs ${form === f ? "!bg-brand-50 !ring-brand-300" : ""}`}
              onClick={() => setForm(form === f ? null : f)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {editable && form === "child" && (
        <Section title="하위 노드 추가" onClose={() => setForm(null)}>
          <AddNodeForm
            orgId={orgId}
            index={index}
            parent={node}
            onDone={(id) => select(id)}
          />
        </Section>
      )}
      {editable && form === "parent" && (
        <Section title="주 부모 변경" onClose={() => setForm(null)}>
          <ParentForm
            orgId={orgId}
            index={index}
            node={node}
            onDone={() => setForm(null)}
          />
        </Section>
      )}
      {editable && form === "link" && (
        <Section title="보조 연결 추가" onClose={() => setForm(null)}>
          <LinkForm
            orgId={orgId}
            index={index}
            node={node}
            onDone={() => setForm(null)}
          />
        </Section>
      )}
      {canEdit && <DiscardControl orgId={orgId} node={node} />}

      <section aria-label="편집 기록" className="text-xs">
        <h3 className="mb-1 font-semibold text-slate-600">편집 기록</h3>
        {detail.data && !detail.data.edits.length && (
          <p className="text-slate-500">없음</p>
        )}
        <ol className="space-y-1.5">
          {detail.data?.edits
            .slice()
            .reverse()
            .map((e) => (
              <li key={e.id} data-editor={e.editor.author}>
                <div className="text-[11px] text-slate-500">
                  {by(e.editor)} · {mapOperationLabel[e.operation]} ·{" "}
                  {formatTime(e.createdAt)}
                </div>
                <div className="break-words text-slate-600">{e.summary}</div>
              </li>
            ))}
        </ol>
      </section>
    </div>
  );
}

function TitleForm({ orgId, node }: { orgId: string; node: ResearchNode }) {
  const [draft, setDraft] = useState<{ text: string; base: string } | null>(
    null
  );
  const save = useEditResearchMap(orgId);
  const text = draft?.text ?? node.title;
  const changedElsewhere = draft !== null && draft.base !== node.title;
  const submit = () => {
    const title = text.trim();
    if (!title || title === node.title) return;
    save.mutate(
      {
        op: "update_node",
        nodeId: node.id,
        input: { title },
      },
      { onSuccess: () => setDraft(null) }
    );
  };
  return (
    <form
      className="mt-2 space-y-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <label htmlFor="node-title" className="sr-only">
        제목
      </label>
      <textarea
        id="node-title"
        value={text}
        rows={2}
        onChange={(e) =>
          setDraft({ text: e.target.value, base: draft?.base ?? node.title })
        }
        className="w-full resize-y rounded-xl px-2.5 py-1.5 text-sm ring-1 ring-slate-200 outline-none focus:ring-brand-400"
      />
      {changedElsewhere && (
        <p className="text-[11px] text-amber-700" role="status">
          입력하는 사이 제목이 “{node.title}”(으)로 바뀌었습니다.{" "}
          <button
            type="button"
            className="underline"
            onClick={() => setDraft(null)}
          >
            새 제목 보기
          </button>
        </p>
      )}
      <div className="flex items-center justify-end gap-2">
        {save.isPending && (
          <span className="text-xs text-slate-500" role="status">
            저장 중…
          </span>
        )}
        <button
          className="btn-soft py-1 text-xs"
          disabled={
            !text.trim() || text.trim() === node.title || save.isPending
          }
        >
          제목 저장
        </button>
      </div>
      {save.isError && <Problem error={save.error} />}
    </form>
  );
}

function AddNodeForm({
  orgId,
  index,
  parent,
  onDone,
}: {
  orgId: string;
  index: MapIndex;
  parent?: ResearchNode;
  onDone: (id: string) => void;
}) {
  const kinds = index.nodeKinds;
  const next = parent
    ? kinds[
        Math.min(
          kinds.findIndex((k) => k.name === parent.kind) + 1,
          kinds.length - 1
        )
      ]
    : kinds[0];
  const [kind, setKind] = useState(next?.name ?? "");
  const [title, setTitle] = useState("");
  const add = useEditResearchMap(orgId, (created) => onDone(created.id));
  const submit = () => {
    if (!title.trim() || add.isPending) return;
    add.mutate(
      {
        op: "create_node",
        input: { kind, title: title.trim(), parentNodeId: parent?.id },
      } satisfies MapEdit,
      { onSuccess: () => setTitle("") }
    );
  };
  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="text-xs text-slate-500">
        {parent
          ? `“${parent.title}” 아래에 추가`
          : "최상위(주 부모 없음)에 추가"}
      </div>
      <ChipRadios
        label="종류"
        options={kinds.map((k) => ({ name: k.name, label: k.label }))}
        value={kind}
        onChange={setKind}
      />
      <label className="sr-only" htmlFor="new-node-title">
        새 노드 제목
      </label>
      <input
        id="new-node-title"
        autoFocus
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        placeholder="제목"
        className="w-full rounded-xl px-2.5 py-1.5 text-sm ring-1 ring-slate-200 outline-none focus:ring-brand-400"
      />
      <button
        className="btn-primary w-full"
        disabled={!title.trim() || add.isPending}
      >
        노드 추가
      </button>
      {add.isError && <Problem error={add.error} />}
    </form>
  );
}

/** native radio라 Tab 한 번으로 들어오고 화살표로 옮기며 고른다. 입력은 칩 전체를 덮는 투명한 칸이다. */
function ChipRadios({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { name: string; label: string; color?: string }[];
  value: string;
  onChange: (name: string) => void;
}) {
  const group = useId();
  return (
    <fieldset className="flex flex-wrap gap-1">
      <legend className="sr-only">{label}</legend>
      {options.map((o) => (
        <label
          key={o.name}
          className={`chip relative ${value === o.name ? "bg-slate-900 text-white" : "bg-white ring-1 ring-slate-200"}`}
        >
          <input
            type="radio"
            name={group}
            value={o.name}
            checked={value === o.name}
            onChange={() => onChange(o.name)}
            className="absolute inset-0 m-0 cursor-pointer appearance-none rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500"
          />
          {o.color && (
            <span
              aria-hidden
              className="h-2 w-2 rounded-full"
              style={{ background: o.color }}
            />
          )}
          {o.label}
        </label>
      ))}
    </fieldset>
  );
}

const pickerLimit = 40;

function NodePicker({
  nodes,
  kinds,
  value,
  onChange,
  placeholder,
  none,
}: {
  nodes: ResearchNode[];
  kinds: FlowKind[];
  value: string | null | undefined;
  onChange: (id: string | null) => void;
  placeholder: string;
  none?: string;
}) {
  const [q, setQ] = useState("");
  const listId = useId();
  const list = useRef<HTMLUListElement>(null);
  const query = q.trim().toLowerCase();
  const matched = query
    ? nodes.filter(
        (n) =>
          n.id.toLowerCase().includes(query) ||
          n.title.toLowerCase().includes(query)
      )
    : nodes;
  const found = matched.slice(0, pickerLimit);
  // 목록 순서의 값: `none`(주 부모 없음)이 있으면 맨 앞의 null이다.
  const items: (string | null)[] = [
    ...(none ? [null] : []),
    ...found.map((n) => n.id),
  ];
  const optionId = (id: string | null) => `${listId}-${id ?? "none"}`;
  const at = value === undefined ? -1 : items.indexOf(value);
  const pick = (to: number) => {
    const next = items[Math.max(0, Math.min(items.length - 1, to))];
    if (next === undefined) return;
    onChange(next);
    document
      .getElementById(optionId(next))
      ?.scrollIntoView({ block: "nearest" });
  };
  const onListKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    const to =
      e.key === "ArrowDown"
        ? at + 1
        : e.key === "ArrowUp"
          ? Math.max(0, at - 1)
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? items.length - 1
              : null;
    if (to === null) return;
    e.preventDefault();
    pick(to);
  };
  const option = (id: string | null, children: ReactNode) => (
    <li
      key={id ?? "none"}
      id={optionId(id)}
      role="option"
      aria-selected={value === id}
      onClick={() => onChange(id)}
      className={`flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-left ${value === id ? "bg-brand-50 font-medium" : "hover:bg-slate-50"}`}
    >
      {children}
    </li>
  );
  return (
    <div className="rounded-xl ring-1 ring-slate-200">
      <input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "ArrowDown" || !items.length) return;
          e.preventDefault();
          list.current?.focus();
          if (at < 0) pick(0);
        }}
        placeholder={placeholder}
        aria-label={placeholder}
        aria-controls={listId}
        className="w-full rounded-t-xl border-b border-slate-100 px-2.5 py-1.5 text-sm outline-none focus:bg-brand-50/40"
      />
      <ul
        ref={list}
        id={listId}
        className="scrollbar-thin max-h-44 overflow-auto p-1 text-xs outline-none focus-visible:ring-2 focus-visible:ring-brand-400 focus-visible:ring-inset"
        role="listbox"
        aria-label="찾은 노드"
        tabIndex={items.length ? 0 : -1}
        aria-activedescendant={
          value !== undefined && at >= 0 ? optionId(value) : undefined
        }
        onKeyDown={onListKeyDown}
      >
        {none && option(null, none)}
        {found.map((n) =>
          option(
            n.id,
            <>
              <span
                className={`shrink-0 rounded px-1 text-[10px] font-semibold ring-1 ${kindTone(kinds, n.kind)}`}
              >
                {kindLabel(kinds, n.kind)}
              </span>
              <span className="truncate">{n.title}</span>
            </>
          )
        )}
      </ul>
      <p
        role="status"
        className="px-3 text-xs text-slate-600 [&:not(:empty)]:py-1"
      >
        {!found.length
          ? "일치하는 노드 없음"
          : matched.length > pickerLimit
            ? `… ${matched.length}개 가운데 ${pickerLimit}개만 보입니다. 검색어로 좁히세요`
            : ""}
      </p>
    </div>
  );
}

function ParentForm({
  orgId,
  index,
  node,
  onDone,
}: {
  orgId: string;
  index: MapIndex;
  node: ResearchNode;
  onDone: () => void;
}) {
  const blocked = useMemo(
    () => descendantsOf(index, node.id),
    [index, node.id]
  );
  const candidates = index.map.nodes.filter(
    (n) => n.id !== node.id && !blocked.has(n.id) && !discarded(n)
  );
  const [value, setValue] = useState<string | null>(node.parentNodeId);
  const change = useEditResearchMap(orgId);
  const target = value ? index.byId.get(value) : undefined;
  return (
    <div className="space-y-2">
      <NodePicker
        nodes={candidates}
        kinds={index.nodeKinds}
        value={value}
        onChange={setValue}
        placeholder="새 주 부모 검색"
        none="주 부모 없음 (최상위로)"
      />
      <button
        className="btn-primary w-full"
        disabled={value === node.parentNodeId || change.isPending}
        onClick={() =>
          change.mutate(
            {
              op: "change_parent",
              nodeId: node.id,
              parentNodeId: value,
            },
            { onSuccess: () => onDone() }
          )
        }
      >
        주 부모를 {target ? `“${target.title}”` : "없음"}(으)로 변경
      </button>
      {change.isError && <Problem error={change.error} />}
    </div>
  );
}

function LinkForm({
  orgId,
  index,
  node,
  onDone,
}: {
  orgId: string;
  index: MapIndex;
  node: ResearchNode;
  onDone: () => void;
}) {
  const others = index.map.nodes.filter(
    (n) => n.id !== node.id && !discarded(n)
  );
  const [target, setTarget] = useState<string | null>(null);
  const [kind, setKind] = useState(index.linkKinds[0]?.name ?? "");
  const [reversed, setReversed] = useState(false);
  const add = useEditResearchMap(orgId);
  const [from, to] = reversed ? [target, node.id] : [node.id, target];
  const link = from && to ? { sourceNodeId: from, targetNodeId: to } : null;
  const title = (id: string | null) =>
    id ? `“${index.byId.get(id)?.title ?? shortId(id)}”` : "?";
  if (!index.linkKinds.length)
    return (
      <p className="text-xs text-slate-500">
        조직의 연구 흐름 템플릿에 보조 연결 종류가 없습니다.
      </p>
    );
  return (
    <div className="space-y-2">
      <NodePicker
        nodes={others}
        kinds={index.nodeKinds}
        value={target}
        onChange={setTarget}
        placeholder="연결할 노드 검색"
      />
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <ChipRadios
          label="연결 종류"
          options={index.linkKinds.map((k) => ({
            name: k.name,
            label: k.label,
            color: linkColor(index.linkKinds, k.name).stroke,
          }))}
          value={kind}
          onChange={setKind}
        />
        <button
          type="button"
          onClick={() => setReversed(!reversed)}
          className="chip ml-auto bg-white ring-1 ring-slate-200"
          aria-pressed={reversed}
        >
          ⇄ 방향
        </button>
      </div>
      <div className="rounded-lg bg-slate-50 px-2 py-1.5 text-xs break-words text-slate-600">
        {title(from)} ─{kindLabel(index.linkKinds, kind)}→ {title(to)}
      </div>
      <button
        className="btn-primary w-full"
        disabled={!link || add.isPending}
        onClick={() =>
          link &&
          add.mutate(
            {
              op: "add_link",
              input: { ...link, kind },
            },
            { onSuccess: () => onDone() }
          )
        }
      >
        보조 연결 추가
      </button>
      {add.isError && <Problem error={add.error} />}
    </div>
  );
}

/** 보내는 동안에도 `disabled`로 바꾸지 않는다. disabled가 되면 눌렀던 버튼에서 키보드 포커스가 빠진다. */
function DiscardControl({
  orgId,
  node,
}: {
  orgId: string;
  node: ResearchNode;
}) {
  const toast = useToast();
  const edit = useEditResearchMap(orgId, afterEdit);
  const hintId = useId();
  const restore = () =>
    settled(edit.mutateAsync({ op: "restore_node", nodeId: node.id }));
  const discard = () => edit.mutate({ op: "discard_node", nodeId: node.id });

  function afterEdit(_result: { id: string }, change: MapEdit) {
    if (change.op === "discard_node")
      toast({
        message: `'${node.title}' 노드를 폐기했습니다. 노드 상세의 ‘폐기 취소’로도 되돌릴 수 있습니다`,
        action: {
          label: "폐기 취소",
          onAction: () =>
            void edit
              .mutateAsync({ op: "restore_node", nodeId: node.id })
              .catch((error: unknown) =>
                toast({
                  message: `폐기를 취소하지 못했습니다. ${editFailure(error)}`,
                })
              ),
        },
      });
  }
  const gone = discarded(node);
  return (
    <div>
      <button
        className={`${gone ? "btn-soft" : "btn-danger"} w-full aria-disabled:opacity-60`}
        aria-disabled={edit.isPending || undefined}
        aria-describedby={gone ? hintId : undefined}
        onClick={() => {
          if (edit.isPending) return;
          if (gone) void restore();
          else discard();
        }}
      >
        {gone ? "폐기 취소" : "폐기"}
        {gone &&
          node.statusBeforeDiscard &&
          ` (이전 상태: ${researchNodeStatusLabel[node.statusBeforeDiscard]})`}
      </button>
      {gone && (
        <p id={hintId} className="mt-1.5 text-xs text-slate-600">
          폐기한 노드는 지도에 점선으로 남습니다. 이 버튼으로 언제든 되돌릴 수
          있습니다.
        </p>
      )}
      {edit.isError && <Problem error={edit.error} />}
    </div>
  );
}

function Problem({ error }: { error: unknown }) {
  return (
    <p role="alert" className="mt-1.5 text-xs text-rose-600">
      {editFailure(error)}
    </p>
  );
}

function Section({
  title,
  children,
  onClose,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
}) {
  return (
    <div className="rounded-xl bg-slate-50 p-3 ring-1 ring-slate-200">
      <div className="mb-2 flex items-center text-xs font-semibold text-slate-700">
        {title}
        <button
          onClick={onClose}
          className="ml-auto text-slate-500 hover:text-slate-700"
          aria-label="닫기"
        >
          ✕
        </button>
      </div>
      {children}
    </div>
  );
}
