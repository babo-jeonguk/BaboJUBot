import {
  approvalPolicyItems,
  type Agent,
  type ApprovalDecision,
  type Event,
  type ProviderChoice,
  type RunEndReason,
} from "@babojubot/contracts";
import { Link, useSearchParams } from "react-router";
import { useEvents } from "./api.ts";
import { defaultModelLabel, useChoiceLabel } from "./provider-choice.tsx";
import {
  approvalPolicyItemLabel,
  decisionLabel,
  formatTime,
  inboxKindLabel,
  Loading,
  LoadError,
  mapOperationLabel,
  runLabel,
  runStatusLabel,
  recoveryBlockLabel,
  resultDecisionLabel,
  stageLabel,
} from "./ui.tsx";

type Described = { icon: string; title: string; detail?: string };

const cancelledRuns = (count: number) =>
  count ? `, 실행 시도 ${count}개 취소 요청` : "";

/** 실행 시도 종료 사유마다 여기서 아이콘을 정한다. 완료만 ■, 나머지는 ⚠. */
function runEndIcon(stopReason: RunEndReason): string {
  switch (stopReason) {
    case "completed":
      return "■";
    case "cancelled":
    case "failed":
    case "server_restart":
      return "⚠";
  }
}

/** 승인 결정마다 여기서 아이콘을 정한다. 승인만 ✅, 나머지는 ↺. */
function decisionIcon(decision: ApprovalDecision): string {
  switch (decision) {
    case "approve":
      return "✅";
    case "reject":
    case "request_changes":
      return "↺";
  }
}

/** Event 하나를 화면 문장으로. 공개 기록에 있는 값만 보이며 내용을 추측하지 않는다. `choiceLabel`은 `프로바이더 · 모델` 이름이다. */
export function describeEvent(
  event: Event,
  agentName: string,
  choiceLabel: (choice: ProviderChoice) => string = ({ provider, model }) =>
    `${provider} · ${model ?? defaultModelLabel}`
): Described {
  switch (event.type) {
    case "organization.created":
      return event.payload.goal === undefined
        ? { icon: "🧭", title: `조직 “${event.payload.name}”을 만들었습니다` }
        : {
            icon: "🧭",
            title: `사용자가 조직 “${event.payload.name}”을 만들고 연구 목표를 정했습니다 → ${stageLabel[event.payload.stage]}`,
            detail: `목표: ${event.payload.goal}\n완료 기준: ${event.payload.completionCriteria ?? "비워 둠(Lead가 제안)"}`,
          };
    case "message.created":
      return event.payload.author === "owner"
        ? { icon: "💬", title: `사용자가 ${agentName}에게 메시지를 보냈습니다` }
        : { icon: "↩", title: `${agentName}가 Lead 대화에 답장했습니다` };
    case "message.edited":
      return { icon: "✎", title: "사용자가 줄 세운 메시지를 고쳤습니다" };
    case "message.withdrawn":
      return { icon: "↶", title: "사용자가 줄 세운 메시지를 취소했습니다" };
    case "message.sent_now":
      return { icon: "⚡", title: "사용자가 줄 세운 메시지를 지금 보냈습니다" };
    case "message.steered":
      return event.payload.outcome === "accepted"
        ? {
            icon: "↪",
            title: `${agentName}가 실행 중 끼워 넣은 메시지를 받았습니다`,
          }
        : { icon: "☰", title: "실행 중 끼워 넣은 메시지를 줄 세웠습니다" };
    case "run.started":
      return {
        icon: "▶",
        title: `${agentName} 실행 시도 시작`,
      };
    case "run.activity": {
      const { activity } = event.payload;
      if (activity.source === "control_plane")
        return {
          icon: "🛠",
          title: `조직 도구 ${activity.activity.tool}`,
          detail: activity.activity.summary,
        };
      return activity.activity.type === "progress"
        ? { icon: "·", title: activity.activity.text }
        : {
            icon: "⚙",
            title: `도구 ${activity.activity.tool}`,
            detail: activity.activity.summary,
          };
    }
    case "run.finished":
      return {
        icon: runEndIcon(event.payload.stopReason),
        title: `${agentName} 실행 시도 ${runStatusLabel[event.payload.stopReason]}`,
        detail: event.payload.error ?? event.payload.summary ?? undefined,
      };
    case "organization.goal_recorded":
      return {
        icon: "🎯",
        title: `${agentName}가 연구 목표와 완료 기준을 기록했습니다 → ${stageLabel[event.payload.stage]}`,
        detail: `목표: ${event.payload.goal}\n완료 기준: ${event.payload.completionCriteria}`,
      };
    case "organization.approval_policy_changed": {
      // 이 항목이 생기기 전의 Event에는 `GitHub에 올리기`가 없다(꺼짐).
      const { previous, policy } = event.payload;
      const changed = approvalPolicyItems.filter(
        (item) => !!previous[item] !== !!policy[item]
      );
      return {
        icon: "⚙",
        title: `사용자가 승인 정책 ${changed
          .map(
            (item) =>
              `“${approvalPolicyItemLabel[item]}”를 ${policy[item] ? "켰습니다" : "껐습니다"}`
          )
          .join(", ")}`,
      };
    }
    case "organization.network_policy_changed": {
      const label = (entry: { host: string; port: number }) =>
        `${entry.host}:${entry.port}`;
      const before = new Set(event.payload.previous.map(label));
      const after = new Set(event.payload.destinations.map(label));
      const added = [...after].filter((value) => !before.has(value));
      const removed = [...before].filter((value) => !after.has(value));
      return {
        icon: "⚙",
        title: "사용자가 외부 연결 허용 목록을 바꿨습니다",
        detail:
          [
            added.length ? `추가: ${added.join(", ")}` : "",
            removed.length ? `삭제: ${removed.join(", ")}` : "",
          ]
            .filter(Boolean)
            .join("\n") || "내부 주소 허용을 바꿨습니다",
      };
    }
    case "organization.paused":
      return {
        icon: "⏸",
        title: "사용자가 조직을 일시정지했습니다",
        detail: `${stageLabel[event.payload.from]}에서 멈춤${cancelledRuns(event.payload.cancelledRunIds.length)}`,
      };
    case "organization.resumed":
      return {
        icon: "▶",
        title: "조직을 재개했습니다",
        detail: `${stageLabel[event.payload.stage]}로 돌아감`,
      };
    case "organization.stopped":
      return {
        icon: "⏹",
        title: "사용자가 조직을 중단했습니다",
        detail: `${stageLabel[event.payload.from]}에서 중단${cancelledRuns(event.payload.cancelledRunIds.length)}`,
      };
    case "agent.paused":
      return {
        icon: "⏸",
        title: `사용자가 ${agentName}를 일시정지했습니다`,
        detail: event.payload.runId ? "실행 시도 취소 요청" : undefined,
      };
    case "agent.resumed":
      return { icon: "▶", title: `사용자가 ${agentName}를 재개했습니다` };
    case "agent.recovery_blocked":
      return {
        icon: "⛔",
        title: `${agentName}의 실행 복구가 멈췄습니다`,
        detail: recoveryBlockLabel[event.payload.reason],
      };
    case "agent.recovery_retried":
      return {
        icon: "↻",
        title: `사용자가 ${agentName}의 실행 복구를 다시 시도했습니다`,
      };
    case "agent.recovery_resolved":
      return { icon: "✓", title: `${agentName}의 실행 복구가 끝났습니다` };
    case "agent.interrupted":
      if (!event.payload.messageId)
        return {
          icon: "■",
          title: `사용자가 ${agentName}의 현재 실행 시도를 중단했습니다`,
        };
      return event.payload.runId
        ? {
            icon: "⚡",
            title: `사용자가 ${agentName}의 현재 실행 시도를 중단하고 메시지를 보냈습니다`,
          }
        : {
            icon: "⚡",
            title: `사용자가 ${agentName}에게 중단하고 보내기를 요청했습니다`,
            detail: "실행 중이 아님",
          };
    case "agent.heartbeat_changed":
      return {
        icon: "⏱",
        title: event.payload.enabled
          ? `사용자가 ${agentName}의 heartbeat를 ${event.payload.intervalMinutes}분 간격으로 켰습니다`
          : `사용자가 ${agentName}의 heartbeat를 껐습니다`,
        detail: event.payload.nextAt
          ? `다음 heartbeat ${formatTime(event.payload.nextAt)}`
          : undefined,
      };
    case "agent.profile_changed": {
      const { name, appearance } = event.payload;
      return {
        icon: "✎",
        title: name
          ? `사용자가 에이전트 이름을 바꿨습니다${appearance ? ". 얼굴도 바꿨습니다" : ""}`
          : `사용자가 ${agentName}의 얼굴을 바꿨습니다`,
        detail: name ? `${name.from} → ${name.to}` : undefined,
      };
    }
    case "agent.provider_changed":
      return {
        icon: "⇄",
        title: `사용자가 ${agentName}의 프로바이더·모델을 바꿨습니다`,
        detail: `${choiceLabel(event.payload.from)} → ${choiceLabel(event.payload.to)}`,
      };
    case "agent.heartbeat":
      return {
        icon: "⏱",
        title: `${agentName} heartbeat`,
        detail: `다음 heartbeat ${formatTime(event.payload.nextAt)}`,
      };
    case "memory.written":
      return {
        icon: "🧠",
        title: `${agentName}가 ${event.payload.scope === "organization" ? "조직 기억" : "에이전트 기억"}을 썼습니다`,
      };
    case "worker.added":
      return {
        icon: "➕",
        title: `${agentName}가 작업자를 추가했습니다`,
        detail: `Role: ${event.payload.role}`,
      };
    case "approval.requested":
      return {
        icon: "📝",
        title:
          event.payload.kind === "add_worker"
            ? `${agentName}가 작업자 추가 승인을 요청했습니다`
            : `${agentName}가 초기 연구 승인을 요청했습니다 → ${stageLabel[event.payload.stage]}`,
      };
    case "approval.decided":
      return {
        icon: decisionIcon(event.payload.decision),
        title:
          event.payload.kind === "add_worker"
            ? `사용자가 작업자 추가 승인 요청을 ${decisionLabel[event.payload.decision]}했습니다`
            : `사용자가 초기 연구 승인 요청을 ${decisionLabel[event.payload.decision]}했습니다 → ${stageLabel[event.payload.stage]}`,
        detail:
          [
            event.payload.note && `사유: ${event.payload.note}`,
            event.payload.completionCriteria &&
              `Lead가 제안한 완료 기준을 정함: ${event.payload.completionCriteria}`,
            event.payload.createdAgentIds.length &&
              `작업자 ${event.payload.createdAgentIds.length}명 생성`,
          ]
            .filter(Boolean)
            .join("\n") || undefined,
      };
    case "result.submitted":
      return {
        icon: "📦",
        title: `${agentName}가 결과를 제출했습니다 → ${stageLabel[event.payload.stage]}`,
        detail: `근거 산출물 ${event.payload.artifactIds.length}개`,
      };
    case "result.decided":
      return {
        icon: event.payload.decision === "complete" ? "🏁" : "↺",
        title: `사용자가 제출된 결과를 ${resultDecisionLabel[event.payload.decision]}했습니다 → ${stageLabel[event.payload.stage]}`,
        detail:
          [
            event.payload.note && `의견: ${event.payload.note}`,
            event.payload.wokenAgentId && "Lead를 깨웠습니다",
          ]
            .filter(Boolean)
            .join("\n") || undefined,
      };
    case "task.created":
      return {
        icon: "📌",
        title: `${agentName}가 작업을 만들었습니다`,
        detail: event.payload.parentTaskId ? "하위 작업" : undefined,
      };
    case "task.started":
      return { icon: "▶", title: `${agentName}가 작업에 착수했습니다` };
    case "task.completed":
      return {
        icon: "☑",
        title: `${agentName}가 작업을 완료했습니다`,
      };
    case "task.commented":
      return event.payload.author === "owner"
        ? { icon: "💬", title: "사용자가 작업에 댓글을 남겼습니다" }
        : { icon: "↩", title: `${agentName}가 작업에 댓글을 남겼습니다` };
    case "artifact.recorded":
      return { icon: "📄", title: `${agentName}가 산출물을 기록했습니다` };
    case "agent_to_agent_message.created":
      return {
        icon: "✉",
        title: `${agentName}가 같은 조직 에이전트에게 메시지를 보냈습니다`,
      };
    case "research_map.edited":
      return {
        icon: "🗺",
        title:
          event.payload.author === "owner"
            ? "사용자가 연구 지도를 편집했습니다"
            : `${agentName}가 연구 지도를 편집했습니다`,
        detail: `${mapOperationLabel[event.payload.operation]}${event.payload.wokenAgentId ? " · Lead를 깨웠습니다" : ""}`,
      };
    case "instruction_copy.edited":
      return {
        icon: "📝",
        title: `사용자가 ${agentName}의 사본 ${event.payload.path}을 저장했습니다`,
        detail: `revision ${event.payload.revision} · Lead를 깨웠습니다`,
      };
    case "inbox_item.updated":
      return {
        icon: "🗂",
        title: `사용자가 Inbox ${inboxKindLabel[event.payload.kind]} 항목을 정리했습니다`,
        detail: `${event.payload.read ? "읽음" : "읽지 않음"} · ${event.payload.archived ? "보관됨" : "보관 안 함"}`,
      };
    case "tool.refused":
      return {
        icon: "⛔",
        title: `조직 도구 ${event.payload.tool} 거부`,
        detail:
          event.payload.reason === "stage"
            ? `${stageLabel[event.payload.stage]} 단계에서는 쓸 수 없습니다`
            : `${agentName}의 역할로는 쓸 수 없습니다`,
      };
  }
}

const runIdOf = (event: Event) =>
  "runId" in event.payload ? (event.payload.runId ?? undefined) : undefined;
const agentIdOf = (event: Event) =>
  "agentId" in event.payload ? event.payload.agentId : undefined;

export function EventRow({
  event,
  orgId,
  agents,
  showRunLink = true,
}: {
  event: Event;
  orgId: string;
  agents: Agent[];
  showRunLink?: boolean;
}) {
  const agentId = agentIdOf(event);
  const agentName = agents.find((a) => a.id === agentId)?.name ?? "에이전트";
  const choiceLabel = useChoiceLabel();
  const { icon, title, detail } = describeEvent(event, agentName, choiceLabel);
  const runId = runIdOf(event);
  return (
    <li className="flex gap-3 px-4 py-2.5 text-sm" data-event-type={event.type}>
      <span className="mt-0.5 w-5 shrink-0 text-center text-slate-500">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-slate-800">{title}</div>
        {detail && (
          <div className="mt-0.5 text-xs break-words whitespace-pre-wrap text-slate-500">
            {detail}
          </div>
        )}
        {"artifactId" in event.payload ? (
          <Link
            to={`/orgs/${orgId}/artifacts/${event.payload.artifactId}`}
            className="mt-0.5 mr-3 inline-block text-xs text-brand-600 hover:underline"
          >
            산출물 보기
          </Link>
        ) : (
          "taskId" in event.payload && (
            <Link
              to={`/orgs/${orgId}/tasks/${event.payload.taskId}`}
              className="mt-0.5 mr-3 inline-block text-xs text-brand-600 hover:underline"
            >
              작업 보기
            </Link>
          )
        )}
        {"approvalId" in event.payload && (
          <Link
            to={`/orgs/${orgId}/approvals/${event.payload.approvalId}`}
            className="mt-0.5 mr-3 inline-block text-xs text-brand-600 hover:underline"
          >
            승인 요청 보기
          </Link>
        )}
        {showRunLink && runId && (
          <Link
            to={`/orgs/${orgId}/runs/${runId}`}
            title={runLabel(runId)}
            className="mt-0.5 inline-block text-xs text-brand-600 hover:underline"
          >
            실행 시도 보기
          </Link>
        )}
      </div>
      <time
        dateTime={event.createdAt}
        className="shrink-0 text-xs text-slate-500 tabular-nums"
      >
        {formatTime(event.createdAt)}
      </time>
    </li>
  );
}

/**
 * 조직 › 활동: 실행 시도·도구 호출 요약·메시지·상태 변화 stream. 최근 것이 위.
 * 에이전트 필터는 주소(`?agent=`)에 두어 대시보드에서 그 에이전트의 활동으로 바로 올 수 있다. 서버가 조직과 함께 거른다.
 */
export function ActivityScreen({
  orgId,
  agents,
}: {
  orgId: string;
  agents: Agent[];
}) {
  const [params, setParams] = useSearchParams();
  const agentId = params.get("agent") ?? "";
  const setAgentId = (id: string) =>
    setParams(id ? { agent: id } : {}, { replace: true });
  const events = useEvents(orgId, agentId || undefined);
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-semibold">활동</h1>
        <label className="ml-auto flex items-center gap-2 text-sm text-slate-500">
          에이전트
          <select
            value={agentId}
            onChange={(e) => setAgentId(e.target.value)}
            className="rounded-xl bg-white px-2 py-1.5 text-sm ring-1 ring-slate-200"
          >
            <option value="">전체</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {events.isPending ? (
        <Loading />
      ) : events.isError ? (
        <LoadError what="활동" onRetry={() => void events.refetch()} />
      ) : !events.data.length ? (
        <div className="card p-6 text-sm text-slate-500">
          {agentId ? (
            <>
              이 에이전트의 활동이 없습니다.{" "}
              <button
                className="text-brand-600 hover:underline"
                onClick={() => setAgentId("")}
              >
                전체 보기
              </button>
            </>
          ) : (
            "아직 활동이 없습니다."
          )}
        </div>
      ) : (
        <ol className="card divide-y divide-slate-100" aria-label="활동 stream">
          {[...events.data].reverse().map((e) => (
            <EventRow key={e.id} event={e} orgId={orgId} agents={agents} />
          ))}
        </ol>
      )}
    </>
  );
}
