import type {
  ArtifactFileRefusal,
  OrgToolErrorCode,
} from "@babojubot/contracts";
import type {
  MapRuleProblem,
  ProposalProblem,
  QueuedMessageRefusal,
  TaskRuleProblem,
} from "@babojubot/core";
import type {
  ControlRefusal,
  DecisionRefusal,
  OwnerMapEditRefusal,
  ResultDecisionRefusal,
} from "@babojubot/db";
import type { ProviderChoiceProblem } from "./providers.ts";

/** 사용자 지도 편집의 지도 규칙 거부도 이 표를 쓴다. */
export type ToolProblem =
  | ProposalProblem
  | TaskRuleProblem
  | MapRuleProblem
  | "self_message"
  | "conversation_required"
  | "idempotency_conflict"
  | "intent_cancelled"
  | ArtifactFileRefusal;
export const problemResponses: Record<ToolProblem, [OrgToolErrorCode, number]> =
  {
    goal_missing: ["invalid_input", 422],
    completion_criteria_required: ["completion_criteria_required", 422],
    completion_criteria_set: ["completion_criteria_set", 409],
    unknown_role: ["invalid_input", 422],
    unknown_template: ["invalid_input", 422],
    unknown_provider: ["unknown_provider", 422],
    unknown_model: ["unknown_model", 422],
    self_message: ["invalid_input", 422],
    conversation_required: ["invalid_input", 422],
    not_found: ["not_found", 404],
    not_assignee: ["not_assignee", 403],
    already_completed: ["already_completed", 409],
    invalid_transition: ["invalid_transition", 409],
    unknown_kind: ["unknown_kind", 422],
    self_link: ["invalid_input", 422],
    primary_cycle: ["primary_cycle", 409],
    primary_parent_exists: ["primary_parent_exists", 409],
    node_discarded: ["node_discarded", 409],
    task_already_linked: ["task_already_linked", 409],
    idempotency_conflict: ["idempotency_conflict", 409],
    intent_cancelled: ["intent_cancelled", 409],
    file_not_found: ["file_not_found", 422],
    path_outside_folder: ["path_outside_folder", 422],
    link_loop: ["link_loop", 422],
    not_regular_file: ["not_regular_file", 422],
    file_too_large: ["file_too_large", 422],
    hard_link_refused: ["hard_link_refused", 422],
    file_changed: ["file_changed", 422],
    file_unreadable: ["file_unreadable", 422],
  };

export type OwnerRefusal =
  | DecisionRefusal
  | ResultDecisionRefusal
  | ControlRefusal
  | OwnerMapEditRefusal
  | QueuedMessageRefusal
  | "queue_full"
  | "name_taken"
  | "revision_conflict"
  | "invalid_skill"
  | "archive_not_allowed"
  | "reply_not_allowed"
  | ProviderChoiceProblem;
export const ownerRefusalResponses: Record<OwnerRefusal, [string, number]> = {
  not_found: ["not_found", 404],
  organization_closed: ["organization_closed", 409],
  already_decided: ["already_decided", 409],
  decision_not_allowed: ["decision_not_allowed", 422],
  choices_mismatch: ["invalid_input", 422],
  stage_closed: ["stage_closed", 409],
  queue_full: ["queue_full", 409],
  message_delivered: ["message_delivered", 409],
  name_taken: ["name_taken", 409],
  revision_conflict: ["revision_conflict", 409],
  invalid_skill: ["invalid_skill", 422],
  archive_not_allowed: ["archive_not_allowed", 422],
  reply_not_allowed: ["reply_not_allowed", 422],
  unknown_provider: ["unknown_provider", 422],
  unknown_model: ["unknown_model", 422],
  unknown_kind: problemResponses.unknown_kind,
  self_link: problemResponses.self_link,
  primary_cycle: problemResponses.primary_cycle,
  primary_parent_exists: problemResponses.primary_parent_exists,
  node_discarded: problemResponses.node_discarded,
  task_already_linked: problemResponses.task_already_linked,
};
const responsesByReason = new Map(Object.entries(ownerRefusalResponses));
/** 채널 계약은 거부 이유를 글로만 나른다. 표에 없는 이유면 `undefined`다. */
export const responseOfRefusal = (reason: string) =>
  responsesByReason.get(reason);
