import type { Event } from "@babojubot/contracts";
import type { RunCancellation } from "@babojubot/core";

/** 순서는 적용하는 쪽(server `applyAfterCommit`)이 정한다. 영속 outbox가 아니라 commit 직후 서버가 멈추면 사라지므로 영속 상태를 정하는 판단은 저장 transaction 안에서 한다. */
export type AfterCommit = {
  events: Event[];
  cancellation?: RunCancellation | null;
  resumedOrganizationId?: string;
  woken?: string[];
  settingsChanged?: boolean;
  providersFreed?: string[];
};

/** 거부면 아무것도 남지 않았다. 바뀐 것이 없으면 `after`가 빈 성공이다. */
export type Stored<T, R extends string> =
  { kind: "ok"; value: T; after: AfterCommit } | { kind: "refused"; reason: R };

export const stored = <T>(
  value: T,
  after: AfterCommit = { events: [] }
): { kind: "ok"; value: T; after: AfterCommit } => ({
  kind: "ok",
  value,
  after,
});

export const refused = <R extends string>(
  reason: R
): { kind: "refused"; reason: R } => ({ kind: "refused", reason });
