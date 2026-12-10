import {
  inboxOrganizationId,
  isClosedStage,
  isPausedStage,
  needsAttention,
  type InboxItem,
  type Overview,
  type OverviewAgent,
  type OverviewOrganization,
  type PendingDecisionKind,
  type WakeKind,
} from "@babojubot/contracts";
import type { FaceMood } from "./agent-face.tsx";
import { stageLabel } from "./ui.tsx";

export type RoomMode = "active" | "paused" | "closed";
export const roomModeOf = (org: Pick<OverviewOrganization, "stage">) =>
  isClosedStage(org.stage)
    ? "closed"
    : isPausedStage(org.stage)
      ? "paused"
      : "active";

export function roomClosed(mode: RoomMode): boolean {
  switch (mode) {
    case "closed":
      return true;
    case "active":
    case "paused":
      return false;
  }
}

export function roomActive(mode: RoomMode): boolean {
  switch (mode) {
    case "active":
      return true;
    case "paused":
    case "closed":
      return false;
  }
}

export function arrangeHome(overview: Overview, inbox: InboxItem[]) {
  const attentionOf = new Map<string, number>();
  for (const item of inbox)
    if (needsAttention(item)) {
      const id = inboxOrganizationId(item);
      attentionOf.set(id, (attentionOf.get(id) ?? 0) + 1);
    }
  const rooms = [...overview.organizations]
    .sort(
      (a, b) =>
        Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
        a.organizationId.localeCompare(b.organizationId)
    )
    .map((org) => ({
      org,
      attention: attentionOf.get(org.organizationId) ?? 0,
    }));
  return {
    open: rooms.filter((r) => !isClosedStage(r.org.stage)),
    closed: rooms.filter((r) => isClosedStage(r.org.stage)),
    totalAttention: [...attentionOf.values()].reduce((n, c) => n + c, 0),
  };
}
export type HomeRoom = ReturnType<typeof arrangeHome>["open"][number];

/** Lead를 포함한 인원이다. 1440px 화면의 반 폭 방에 Lead와 작업자 다섯이 한 줄로 들어가는지 홈 E2E가 확인한다. */
export const halfRoomMaxAgents = 6;
export const isWideRoom = (
  org: Pick<OverviewOrganization, "agents" | "stage">
) => !isClosedStage(org.stage) && org.agents.length > halfRoomMaxAgents;

export const columnsOf = (workers: number) =>
  workers <= 0 ? 0 : Math.ceil(workers / Math.ceil(workers / 6));

const decisionLabel: Record<PendingDecisionKind, string> = {
  initial_research: "계획 승인",
  add_worker: "작업자 추가 승인",
  result_submission: "결과 검토",
};
export function decisionBubble(
  org: Pick<OverviewOrganization, "pendingDecisions">
) {
  const [first, ...rest] = org.pendingDecisions;
  if (!first) return null;
  const label = decisionLabel[first.kind];
  return rest.length ? `${label} 외 ${rest.length}` : label;
}

const wakeDoing: Record<WakeKind, string> = {
  owner_message: "사용자 메시지 읽는 중",
  approval_decision: "결정 내용 반영 중",
  task_assigned: "맡은 작업 시작하는 중",
  task_completed: "작업 결과 확인 중",
  task_comment: "댓글 확인 중",
  agent_to_agent_message: "동료 메시지 읽는 중",
  research_map_edit: "연구 지도 변경 확인 중",
  instruction_edit: "지침 변경 확인 중",
  result_changes_requested: "결과 고치는 중",
  organization_created: "연구 계획 세우는 중",
  heartbeat: "정기 점검 중",
  intent_recovery: "멈춘 일 정리하는 중",
};

/** `away`는 자리에 없음이다(라운지에 있거나 끝난 조직). */
export type Pose = "seated" | "standing" | "doze" | "away";
export type Screen = "code" | "doc" | "error" | "off";

export type Place = {
  lounge: boolean;
  pose: Pose;
  screen: Screen;
  mood: FaceMood;
  state: string;
  saying: string;
  /** Lead가 사용자 결정을 기다릴 때만 있다. */
  asking: string | null;
};

export function placeOf(
  agent: OverviewAgent,
  org: Pick<OverviewOrganization, "stage" | "pendingDecisions">
): Place {
  const mode = roomModeOf(org);
  const at = (
    pose: Pose,
    screen: Screen,
    mood: FaceMood,
    state: string,
    rest: Partial<Place> = {}
  ): Place => ({
    lounge: false,
    pose,
    screen,
    mood,
    state,
    saying: state,
    asking: null,
    ...rest,
  });
  let roomPaused: boolean;
  switch (mode) {
    case "closed":
      return at("away", "off", "idle", stageLabel[org.stage]);
    case "active":
      roomPaused = false;
      break;
    case "paused":
      roomPaused = true;
      break;
  }
  const asking = agent.role === "lead" ? decisionBubble(org) : null;
  if (asking)
    return at("standing", "doc", "idle", `${asking} 기다림`, { asking });
  if (roomPaused || agent.paused)
    return at("doze", "off", "sleepy", "일시정지");
  if (agent.status === "running")
    return at("seated", "code", "working", "작업 중", {
      saying:
        agent.currentTask ??
        (agent.wakeKind ? wakeDoing[agent.wakeKind] : "작업 중"),
    });
  if (agent.lastRunFailed)
    return at("seated", "error", "worried", "마지막 실행 실패");
  return at("away", "off", "idle", "쉬는 중", { lounge: true });
}

export const workingCount = (org: Pick<OverviewOrganization, "agents">) =>
  org.agents.filter((a) => a.status === "running").length;

const relative = new Intl.RelativeTimeFormat("ko", { numeric: "auto" });
const dateOnly = new Intl.DateTimeFormat("ko-KR", {
  month: "short",
  day: "numeric",
});
export function relativeTime(iso: string, now: number) {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "방금";
  if (minutes < 60) return relative.format(-minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return relative.format(-hours, "hour");
  const days = Math.floor(hours / 24);
  if (days < 7) return relative.format(-days, "day");
  return dateOnly.format(new Date(iso));
}
