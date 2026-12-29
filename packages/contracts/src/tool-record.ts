import { z } from "zod";
import { addedLater } from "./added-later.ts";
import {
  addWorkerResultSchema,
  requestedInitialApprovalSchema,
} from "./approval.ts";
import { agentMessageSchema } from "./message.ts";
import { approvalPolicySchema, organizationSchema } from "./organization.ts";
import {
  mapActorSchema,
  researchLinkSchema,
  researchNodeSchema,
} from "./research-map.ts";

// 호출 키로 다시 줄 결과는 지난 판이 저장했을 수 있다. 나중에 생긴 칸이 없는 결과도 저장한 그대로 다시 준다.

export const recordedMessageSchema = agentMessageSchema.extend({
  deliveredAt: addedLater(agentMessageSchema.shape.deliveredAt),
});

export const recordedOrganizationSchema = organizationSchema.extend({
  approvalPolicy: approvalPolicySchema.extend({
    publishToGitHub: addedLater(approvalPolicySchema.shape.publishToGitHub),
  }),
});

export const recordedInitialApprovalSchema =
  requestedInitialApprovalSchema.extend({
    decidedWorkers: addedLater(
      requestedInitialApprovalSchema.shape.decidedWorkers
    ),
  });

const [added, pendingApproval] = addWorkerResultSchema.options;
const worker = added.shape.agent;
export const recordedAddWorkerResultSchema = z.discriminatedUnion("status", [
  added.extend({
    agent: worker.extend({
      appearance: addedLater(worker.shape.appearance),
      provider: addedLater(worker.shape.provider),
      model: addedLater(worker.shape.model),
    }),
  }),
  pendingApproval,
]);

// 지도의 결과 계약은 사용자의 편집도 함께 쓴다. 도구가 만든 것은 다시 줄 때 만든 이로 가른다.
const [, agentActor] = mapActorSchema.options;
export const recordedNodeCreationSchema = researchNodeSchema.extend({
  createdBy: agentActor,
});
export const recordedLinkAdditionSchema = researchLinkSchema.extend({
  createdBy: agentActor,
});
