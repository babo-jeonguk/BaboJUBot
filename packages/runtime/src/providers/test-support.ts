import { realClock } from "@babojubot/process";
import type http from "node:http";
import path from "node:path";
import {
  attemptEach,
  combinedFailure,
  defaultApprovalPolicy,
  runtimeActivitySchema,
  type Destination,
  type RunRequest,
  type RuntimeActivity,
} from "@babojubot/contracts";
import { testRunFolder } from "@babojubot/process/run-folder";
import { type TieredOwner, reportAfter } from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";
import { relayCloseLimitMs } from "./run-limits.ts";
import type { CallLimits } from "./test-folders.ts";
import { createRelayHub, type RelayHooks, type RelayHub } from "./relay.ts";
import {
  withContainerRemoval,
  codexSteerMs,
  openCodeRunEndMs,
  openCodeSteerMs,
  probeEndMs,
  acpRunEndMs,
  runEndMs,
} from "./end-limits-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 맡긴 중계 허브를 닫기까지. */
    RELAY_HUB_CLOSE: Record<string, never>;
  }
}

/** Claude의 끼워 넣기: 돌고 있는 프로그램의 입력에 한 줄을 쓰고 곧 답한다. 제품 상한이 없는 단계라 `step`을 쓴다. */
export const claudeSteerMs = stageTierMs.step;

/**
 * 시험 본문은 호출 결과를 같은 객체의 칸으로 기다린다(`owner.within(call, claudeCallLimits.execute, …)`).
 * 실행은 실행 시도의 끝, 준비 확인은 확인 명령 하나(OpenCode는 서버 하나), 모델 목록은 확인 명령 하나나 서버·연결 하나다.
 */
export const claudeCallLimits = {
  execute: runEndMs,
  checkReadiness: probeEndMs,
  precompact: runEndMs,
  steer: claudeSteerMs,
} satisfies CallLimits;
export const codexCallLimits = {
  execute: runEndMs,
  checkReadiness: probeEndMs,
  listModels: runEndMs,
  steer: codexSteerMs,
} satisfies CallLimits;
export const openCodeCallLimits = {
  execute: openCodeRunEndMs,
  checkReadiness: runEndMs,
  listModels: runEndMs,
  steer: openCodeSteerMs,
} satisfies CallLimits;
export const antigravityCallLimits = {
  execute: acpRunEndMs,
  checkReadiness: probeEndMs,
  listModels: probeEndMs,
} satisfies CallLimits;
export const cursorCallLimits = {
  execute: acpRunEndMs,
  checkReadiness: probeEndMs,
  listModels: runEndMs,
} satisfies CallLimits;
export const kiroCallLimits = {
  execute: acpRunEndMs,
  checkReadiness: probeEndMs,
  listModels: probeEndMs,
} satisfies CallLimits;
export const grokCallLimits = kiroCallLimits;
/** 실행·압축이 컨테이너로 돌면 그 끝에 중계 닫기와 컨테이너 지우기가 더해진다. */
export const containerCallLimits = <L extends CallLimits>(limits: L) =>
  ({
    ...limits,
    execute: withContainerRemoval(limits.execute),
    ...(limits.precompact !== undefined && {
      precompact: withContainerRemoval(limits.precompact),
    }),
  }) satisfies CallLimits;

/**
 * 실행이 알린 활동을 듣는다. 제품은 활동 기록의 실패를 삼키고 실행을 이어 가므로 `emit`은 던지지 않는다. 읽히지 않는 활동과
 * `onHeard`가 한 일의 실패는 실행이 끝난 뒤 본문이 부르는 `progress`가 던져 알린다.
 */
export function heardActivities(
  onHeard: (activity: RuntimeActivity) => unknown = () => {}
) {
  const heard: unknown[] = [];
  const works: Promise<unknown[]>[] = [];
  return {
    emit: async (value: unknown) => {
      heard.push(value);
      const { data } = runtimeActivitySchema.safeParse(value);
      if (!data) return;
      const work = attemptEach([() => onHeard(data)]);
      works.push(work);
      await work;
    },
    /** `onHeard`가 한 일의 실패를 먼저 던진 뒤, 들은 활동을 모두 읽어 진행 안내의 글만 차례대로 준다. */
    progress: async () => {
      const failures = (await Promise.all(works)).flat();
      if (failures.length > 0)
        throw combinedFailure(
          failures,
          "the work done on hearing the activities failed"
        );
      return heard
        .map((value) => runtimeActivitySchema.parse(value))
        .flatMap((activity) =>
          activity.type === "progress" ? [activity.text] : []
        );
    },
  };
}

const answerNotFound = (res: http.ServerResponse) => {
  res.statusCode = 404;
  res.end();
};

/** 만들 때 한 번 정해 바꾸지 않는 정책. 정하지 않으면 연구 목적지·보호 포트가 없고 조직 도구는 404로 답한다. */
export type FixedRelayPolicy = {
  research?: readonly Destination[];
  protectedPorts?: readonly number[];
  tools?: RelayHooks["tools"];
};

const fixedHooks = ({
  research = [],
  protectedPorts = [],
  tools = async (_req, res) => answerNotFound(res),
}: FixedRelayPolicy): RelayHooks => ({
  research: async () => research,
  tools,
  protectedPorts: () => [...protectedPorts],
});

/** 실행이 아닌 중계의 폴더 기록을 두는 자리. 시험 실행의 폴더와 함께 지워진다. */
export const relayRecords = () => path.join(testRunFolder(), "relay-records");

/** 시험이 정한 고정 정책의 hub. 정리가 hub를 닫아 그 끝을 확인한 뒤에 폴더를 지운다. */
export function fixedPolicyRelayHub(
  owner: Pick<TieredOwner, "acquire" | "within">,
  policy: FixedRelayPolicy
): RelayHub {
  return owner.acquire(
    () => {
      const hub = createRelayHub({
        recordHome: relayRecords(),
        clock: realClock,
      });
      hub.attach(fixedHooks(policy));
      return hub;
    },
    (hub, deadline) => deadline.within(hub.close(), "RELAY_HUB_CLOSE"),
    "the relay hub",
    { releaseCap: reportAfter(relayCloseLimitMs) }
  );
}

/** 고정 정책(`fixedHooks`)의 hub. 정리가 hub를 닫아 그 끝을 확인한 뒤에 폴더를 지운다. */
export function attachedRelayHub(
  owner: Pick<TieredOwner, "acquire" | "within">
): RelayHub {
  return fixedPolicyRelayHub(owner, {});
}

/**
 * 아무도 들을 수 없는 주소라 연결이 늘 거절된다. `fetch`로 부르는 쪽에만 준다: `http.request`는 포트 0을 80으로 바꾸고, 포트 1은
 * `fetch`가 연결하기 전에 거절한다.
 */
export const closedOrigin = "http://127.0.0.1:0";

export function request(): RunRequest {
  const organizationId = crypto.randomUUID(),
    agentId = crypto.randomUUID();
  const agent = { id: agentId, role: "lead" as const, name: "Lead" };
  return {
    identity: { organizationId, agentId, runId: crypto.randomUUID() },
    access: {
      toolsBaseUrl: `${closedOrigin}/api/tools`,
      token: "private-run-token",
    },
    wakeReasons: [
      { kind: "organization_created", wakeId: crypto.randomUUID() },
    ],
    context: {
      organization: {
        id: organizationId,
        name: "Research",
        stage: "planning",
        goal: "Research",
        completionCriteria: null,
        approvalPolicy: defaultApprovalPolicy,
      },
      agent,
      team: [agent],
      conversations: [],
      conversation: [],
      researchFlow: null,
    },
    instructionsBundleVersion: null,
    instructions: [],
    workspace: null,
    model: null,
    previousSession: null,
    execution: "host",
  };
}
export const saying =
  (body: string) =>
  (
    access: RunRequest["access"],
    identity: RunRequest["identity"]
  ): RunRequest => {
    const input = request(),
      conversationId = crypto.randomUUID();
    const agent = { id: identity.agentId, role: "lead" as const, name: "Lead" };
    return {
      ...input,
      access,
      identity,
      wakeReasons: [
        {
          kind: "owner_message",
          wakeId: crypto.randomUUID(),
          messageId: crypto.randomUUID(),
          conversationId,
          body,
        },
      ],
      context: {
        ...input.context,
        organization: {
          ...input.context.organization,
          id: identity.organizationId,
          stage: "researching",
        },
        agent,
        team: [agent],
        conversations: [
          {
            id: conversationId,
            title: "기본 대화",
            isDefault: true,
            createdAt: new Date().toISOString(),
          },
        ],
      },
    };
  };
