import { maxQueuedMessages } from "./message.ts";
import {
  isClosedStage,
  isPausedStage,
  type LifecycleStage,
} from "./organization.ts";

// 서버(받는가)와 웹 입력창(보이는가)이 같은 판정을 쓴다.
// 메시지 하나의 상태(없음·이미 전달됨)는 core가 잠금 아래 읽은 메시지로 정한다.

/**
 * 입력창의 `보내기`(`send`)·`줄 세우기`(`queue`)·`중단하고 보내기`(`interrupt_send`)·`실행 중 끼워 넣기`(`steer_send`)·`실행 중단`(`stop_run`)과
 * 줄 세운 메시지의 `고치기`(`edit`)·`취소`(`withdraw`)·`지금 보내기`(`send_now`).
 */
export type OwnerAction = NewMessageAction | "stop_run" | QueuedMessageAction;

export type NewMessageAction =
  "send" | "queue" | "interrupt_send" | "steer_send";
export type QueuedMessageAction = "edit" | "withdraw" | "send_now";

export type OwnerActionRefusal = "organization_closed" | "queue_full";

/** 끼워 넣기도 거절되면 줄 세운 메시지가 되므로 줄 상한을 함께 센다. */
export function newMessageRefusal(state: {
  stage: LifecycleStage;
  queuedCount: number;
}): "organization_closed" | "queue_full" | null {
  if (isClosedStage(state.stage)) return "organization_closed";
  if (state.queuedCount >= maxQueuedMessages) return "queue_full";
  return null;
}

/** 끝나기 전에 줄 세운 메시지가 남아 있을 수 있어 끝난 조직에서도 거두기는 된다. */
export function queuedMessageRefusal(
  action: QueuedMessageAction,
  state: { stage: LifecycleStage }
): "organization_closed" | null {
  switch (action) {
    case "withdraw":
      return null;
    case "edit":
    case "send_now":
      return isClosedStage(state.stage) ? "organization_closed" : null;
  }
}

export function messageHeldBy(state: {
  stage: LifecycleStage;
  leadPaused: boolean;
}): "organization_paused" | "lead_paused" | null {
  if (isPausedStage(state.stage)) return "organization_paused";
  if (state.leadPaused) return "lead_paused";
  return null;
}

export type LeadRunState = "idle" | "running" | "cancelling";

export type OwnerActionState = {
  stage: LifecycleStage;
  leadPaused: boolean;
  run: LeadRunState;
  queuedCount: number;
  runSteerable: boolean;
};

export type OwnerActionVerdict = {
  visible: boolean;
  refusal: OwnerActionRefusal | null;
};

export type OwnerActionsDecision = {
  heldBy: ReturnType<typeof messageHeldBy>;
  /** `stop_run`의 거부는 제어 명령 규칙(core `planAgentControl`)이 정한다. */
  actions: Record<Exclude<OwnerAction, "stop_run">, OwnerActionVerdict> & {
    stop_run: { visible: boolean };
  };
};

export function ownerActions(state: OwnerActionState): OwnerActionsDecision {
  const closed = isClosedStage(state.stage);
  const heldBy = messageHeldBy(state);
  // 일시정지는 진행 중 실행 시도를 같은 저장에서 취소하므로, 화면이 잠깐 이전 실행 상태를 봐도 실행 중으로 치지 않는다.
  const running = !closed && heldBy === null && state.run === "running";
  const newMessage = newMessageRefusal(state);
  const queued = (action: QueuedMessageAction) =>
    queuedMessageRefusal(action, state);
  return {
    heldBy,
    actions: {
      send: { visible: !closed && !running, refusal: newMessage },
      queue: { visible: running, refusal: newMessage },
      interrupt_send: { visible: running, refusal: newMessage },
      steer_send: {
        visible: running && state.runSteerable,
        refusal: newMessage,
      },
      stop_run: { visible: running },
      edit: { visible: !closed, refusal: queued("edit") },
      withdraw: { visible: true, refusal: queued("withdraw") },
      send_now: {
        visible: !closed && (running || heldBy !== null),
        refusal: queued("send_now"),
      },
    },
  };
}
