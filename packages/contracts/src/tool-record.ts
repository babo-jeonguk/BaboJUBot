import { z } from "zod";
import { addedLater } from "./added-later.ts";
import { addWorkerResultSchema, approvalSchema } from "./approval.ts";
import { conversationMessageSchema } from "./message.ts";
import {
  agentSchema,
  approvalPolicySchema,
  organizationSchema,
} from "./organization.ts";

// 호출 키로 다시 줄 결과는 지난 판이 저장했을 수 있다. 나중에 생긴 칸이 없는 결과도 저장한 그대로 다시 준다.

export const recordedMessageSchema = conversationMessageSchema.extend({
  deliveredAt: addedLater(conversationMessageSchema.shape.deliveredAt),
});

export const recordedOrganizationSchema = organizationSchema.extend({
  approvalPolicy: approvalPolicySchema.extend({
    publishToGitHub: addedLater(approvalPolicySchema.shape.publishToGitHub),
  }),
});

const [initialResearch, addWorker] = approvalSchema.options;
export const recordedApprovalSchema = z.discriminatedUnion("kind", [
  initialResearch.extend({
    decidedWorkers: addedLater(initialResearch.shape.decidedWorkers),
  }),
  addWorker.extend({
    decidedWorkers: addedLater(addWorker.shape.decidedWorkers),
  }),
]);

const [added, pendingApproval] = addWorkerResultSchema.options;
export const recordedAddWorkerResultSchema = z.discriminatedUnion("status", [
  added.extend({
    agent: agentSchema.extend({
      appearance: addedLater(agentSchema.shape.appearance),
      provider: addedLater(agentSchema.shape.provider),
      model: addedLater(agentSchema.shape.model),
    }),
  }),
  pendingApproval,
]);
