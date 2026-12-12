import type {
  Approval,
  Conversation,
  ConversationMessage,
  DecideApprovalInput,
  DecideResultInput,
  OrganizationDetail,
  ResultSubmission,
  SendOwnerMessageInput,
} from "@babojubot/contracts";
import { planOwnerMessage, type RecordSource } from "@babojubot/core";
import {
  decideApproval,
  decideResult,
  insertOwnerMessage,
  settleSteer,
  type Database,
  type DecisionRefusal,
  type ResultDecisionRefusal,
  type Stored,
} from "@babojubot/db";
import {
  completeStored,
  type AfterCommitDeps,
  type Outcome,
} from "./after-commit.ts";
import type { RunDispatcher } from "./dispatcher.ts";
import type { ProviderRegistry } from "./providers.ts";

type SentOwnerMessage = Outcome<
  { conversation: Conversation | null; message: ConversationMessage },
  "organization_closed" | "queue_full"
>;

/** 받는 쪽(HTTP 경로·채널 입구)은 입력 해석·대상 찾기·응답 변환만 하고 받은 결과에 commit 뒤 처리를 다시 하지 않는다. */
export type UserActions = {
  /**
   * 새 대화는 메시지와 같은 transaction에 남아, 메시지를 받지 않으면 대화도 남지 않는다.
   * `실행 중 끼워 넣기`의 두 저장(메시지, 넣은 결과)은 서로 다른 commit이며 하나로 합치지 않는다.
   */
  sendOwnerMessage: (
    organization: OrganizationDetail,
    conversation: Pick<Conversation, "id"> | "new",
    input: Required<SendOwnerMessageInput>
  ) => Promise<SentOwnerMessage>;
  /** 작업자마다 고른 프로바이더·모델의 목록은 조직 잠금 밖에서 미리 받아 오고, 확인은 이미 결정한 요청인지 본 뒤 결정 규칙 안에서 한다. */
  decideApproval: (
    organizationId: string,
    approvalId: string,
    input: DecideApprovalInput
  ) => Promise<Outcome<Approval, DecisionRefusal>>;
  decideResult: (
    organizationId: string,
    submissionId: string,
    input: DecideResultInput
  ) => Promise<Outcome<ResultSubmission, ResultDecisionRefusal>>;
};

export function createUserActions({
  db,
  source,
  providers,
  dispatcher,
  afterCommit,
}: {
  db: Database;
  source: RecordSource;
  providers: Pick<ProviderRegistry, "modelsFor" | "steerable">;
  dispatcher: Pick<RunDispatcher, "steer">;
  afterCommit: AfterCommitDeps;
}): UserActions {
  /** 이 모듈만 부르고 결과를 받는 쪽은 다시 하지 않는다. */
  const complete = async <T, R extends string>(stored: Promise<Stored<T, R>>) =>
    completeStored(afterCommit, await stored);

  return {
    async sendOwnerMessage(organization, conversation, input) {
      const sent = await complete(
        insertOwnerMessage(
          db,
          planOwnerMessage(
            { organizationId: organization.id, agents: organization.agents },
            conversation,
            input,
            source
          ),
          { steerable: providers.steerable }
        )
      );
      if (sent.kind !== "ok") return sent;
      const { steerRunId, ...value } = sent.value;
      if (!steerRunId) return { kind: "ok", value };
      const { message } = value;
      const outcome = await dispatcher.steer({
        runId: steerRunId,
        messageId: message.id,
        conversationId: message.conversationId,
        body: message.body,
      });
      const settled = await complete(
        settleSteer(
          db,
          {
            organizationId: message.organizationId,
            messageId: message.id,
            runId: steerRunId,
            outcome,
          },
          source
        )
      );
      return {
        kind: "ok",
        value: {
          ...value,
          message: (settled.kind === "ok" && settled.value) || message,
        },
      };
    },

    async decideApproval(organizationId, approvalId, input) {
      const connections = await providers.modelsFor(input.choices ?? []);
      return complete(
        decideApproval(
          db,
          organizationId,
          approvalId,
          input,
          source,
          connections
        )
      );
    },

    decideResult: (organizationId, submissionId, input) =>
      complete(decideResult(db, organizationId, submissionId, input, source)),
  };
}
