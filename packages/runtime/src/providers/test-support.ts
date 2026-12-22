import type http from "node:http";
import { watch, type FSWatcher } from "node:fs";
import {
  defaultApprovalPolicy,
  type Destination,
  type RunRequest,
} from "@babojubot/contracts";
import type { Acquiring, TieredOwner } from "@babojubot/process/test-cleanup";
import { outerMarginMs } from "@babojubot/process/test-support";
import { acpRunEndMs } from "./acp-session.ts";
import { antigravityRunEndMs } from "./antigravity.ts";
import { withContainerRemoval } from "./container.ts";
import { codexSteerMs } from "./codex.ts";
import { openCodeRunEndMs, openCodeSteerMs } from "./opencode.ts";
import { probeEndMs, runEndMs } from "./process.ts";
import type { CallLimits } from "./test-folders.ts";
import { createRelayHub, type RelayHooks, type RelayHub } from "./relay.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 맡긴 중계 허브를 닫기까지. */
    RELAY_HUB_CLOSE: Record<string, never>;
  }
}

/** 표준 오류의 빈 줄이 아닌 줄을 JSON으로 읽는다. JSON이 아닌 줄이 있으면 던진다. */
export function stderrJsonLines(stderr: string): unknown[] {
  return stderr
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const parsed: unknown = JSON.parse(line);
      return parsed;
    });
}

/** 없는 칸은 그 이름과 함께 던진다. `!`로 감추면 이름 없는 TypeError가 되어 까닭이 흐려진다. */
export const required = <T extends object, K extends keyof T>(
  holder: T,
  key: K
): NonNullable<T[K]> => {
  const value = holder[key];
  if (value === undefined || value === null)
    throw new Error(`the ${String(key)} this test uses is missing`);
  return value;
};

/** 계획 뒤의 요청 읽기를 적는다: 계획은 요청을 읽지만, 실행은 계획 때 받은 값만 써야 한다. */
export function requestReadsAfterPlan<T extends object>(value: T) {
  const reads: PropertyKey[] = [];
  let planned = false;
  const seen = (key: PropertyKey) => {
    if (planned) reads.push(key);
  };
  const proxy = new Proxy(value, {
    get: (target, key, receiver) => {
      seen(key);
      return Reflect.get(target, key, receiver);
    },
    has: (target, key) => {
      seen(key);
      return Reflect.has(target, key);
    },
    ownKeys: (target) => {
      seen("ownKeys");
      return Reflect.ownKeys(target);
    },
    getOwnPropertyDescriptor: (target, key) => {
      seen(key);
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  return {
    proxy,
    planned: () => {
      planned = true;
    },
    reads,
  };
}

/** Claude의 끼워 넣기: 돌고 있는 프로그램의 입력에 한 줄을 쓰고 곧 답한다(기다림 없음). 여유 몫만 준다. */
export const claudeSteerMs = outerMarginMs;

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
  execute: antigravityRunEndMs,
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
/** 실행·압축이 컨테이너로 돌면 그 끝에 컨테이너 지우기가 더해진다. 실행이 설비를 쓰는 것은 지우기 전까지다. */
export const containerCallLimits = <L extends CallLimits>(limits: L) =>
  ({
    ...limits,
    execute: withContainerRemoval(limits.execute),
    executeUsers: limits.execute,
    ...(limits.precompact !== undefined && {
      precompact: withContainerRemoval(limits.precompact),
    }),
  }) satisfies CallLimits;

/**
 * `"none"`은 서버의 express 앱처럼 Promise를 돌려주지 않는 도구 hook이라, 그 hub의 중계는 쓴 쪽의 끝을 알리지 않는다.
 * `held`면 hook은 답한 뒤 그 Promise가 끝날 때 끝난다(중계를 쓴 일이 남은 동안을 볼 때).
 */
export type FixedToolsEnd = "promise" | "none" | { held: Promise<void> };

const answerNotFound = (res: http.ServerResponse) => {
  res.statusCode = 404;
  res.end();
};

/** 만들 때 한 번 정해 바꾸지 않는 정책. 정하지 않으면 연구 목적지·보호 포트가 없다. 조직 도구는 404로 답한다. */
export type FixedRelayPolicy = {
  research?: readonly Destination[];
  protectedPorts?: readonly number[];
  toolsEnd?: FixedToolsEnd;
};

const toolsHook = (toolsEnd: FixedToolsEnd): RelayHooks["tools"] => {
  const end =
    typeof toolsEnd === "object"
      ? ({ kind: "held", held: toolsEnd.held } as const)
      : ({ kind: toolsEnd } as const);
  switch (end.kind) {
    case "promise":
      return async (_req, res) => {
        answerNotFound(res);
      };
    case "none":
      return (_req, res) => answerNotFound(res);
    case "held":
      return async (_req, res) => {
        answerNotFound(res);
        await end.held;
      };
    default:
      return end satisfies never;
  }
};

const fixedHooks = ({
  research = [],
  protectedPorts = [],
  toolsEnd = "promise",
}: FixedRelayPolicy): RelayHooks => ({
  research: async () => research,
  tools: toolsHook(toolsEnd),
  protectedPorts: () => [...protectedPorts],
});

/** 시험이 정한 고정 정책의 hub. 정리가 hub를 닫아 그 끝을 확인한 뒤에 폴더를 지운다. */
export function fixedPolicyRelayHub(
  owner: Pick<TieredOwner, "acquire" | "within">,
  policy: FixedRelayPolicy
): RelayHub {
  return owner.acquire(
    () => {
      const hub = createRelayHub();
      hub.attach(fixedHooks(policy));
      return hub;
    },
    (hub, deadline) => deadline.within(hub.close(), "RELAY_HUB_CLOSE"),
    "the relay hub"
  );
}

/** 고정 정책(`fixedHooks`)의 hub. 정리가 hub를 닫아 그 끝을 확인한 뒤에 폴더를 지운다. */
export function attachedRelayHub(
  owner: Pick<TieredOwner, "acquire" | "within">,
  toolsEnd?: FixedToolsEnd
): RelayHub {
  return fixedPolicyRelayHub(owner, { toolsEnd });
}

/**
 * 폴더 감시의 알림은 깨우기만 한다. macOS는 감시를 켜기 전의 변화도 뒤늦게 알리므로 증거는 `seen`이 참인 것이다.
 * 감시를 먼저 켜고 처음 한 번 본 뒤 알림마다 다시 본다. 감시의 오류는 기다림이, 기다리지 않을 때는 정리가 실패로 알린다.
 * `endsWith`(실행의 끝 등)와 오류는 깨우기만 하며, 판정은 늘 증거로 한다.
 */
export function watchedFolder(
  owner: Pick<TieredOwner, "restore" | "observe" | "wait" | "signal">,
  folder: string,
  what: string
) {
  let changed: (() => void) | undefined;
  let broke = false;
  const broken = Promise.withResolvers<never>();
  const watching: { watcher?: FSWatcher } = {};
  // 감시를 닫는 일은 기다림이 없어 복원으로 맡긴다.
  owner.restore(() => {
    watching.watcher?.close();
  }, what);
  const watcher = watch(folder, { persistent: false }, () => {
    changed?.();
  });
  // 오류는 기다림을 깨워 그 오류를 받게 한다. 다음 오류도 처리되지 않은 사건이 되지 않게 계속 듣는다.
  watcher.on("error", (error) => {
    broke = true;
    broken.reject(error);
    changed?.();
  });
  watching.watcher = watcher;
  const failed = owner.observe(broken.promise, `${what} failed`);
  return {
    /** `seen`이 참이 될 때까지 기다린다. `endsWith`가 끝나거나 감시가 깨지면 증거를 한 번 더 본 뒤 그래도 없으면 그 끝·오류로 실패한다. */
    until: async (
      seen: () => Promise<boolean>,
      stage: Parameters<TieredOwner["wait"]>[1],
      { endsWith }: { endsWith?: Acquiring<unknown> } = {}
    ): Promise<void> => {
      let ended = false;
      for (;;) {
        const woke = Promise.withResolvers<void>();
        changed = woke.resolve;
        try {
          // 끝·오류를 본 뒤에 증거를 한 번 더 본다. 그래도 없으면 그 끝·오류로 실패한다.
          const endedBefore = ended;
          const brokeBefore = broke;
          if (await seen()) return;
          if (brokeBefore) await owner.wait(failed, stage);
          if (endedBefore)
            await owner.wait(owner.signal().arrived, stage, {
              unless: endsWith,
            });
          // 끝도 알림처럼 깨우기만 한다. 끝의 실패는 위의 기다림이 그대로 낸다.
          await owner.wait(
            owner.observe(
              endsWith
                ? Promise.race([
                    woke.promise,
                    Promise.allSettled([endsWith]).then(() => {
                      ended = true;
                    }),
                  ])
                : woke.promise,
              `${what}: a notice`
            ),
            stage
          );
        } finally {
          changed = undefined;
        }
      }
    },
  };
}

export function request(): RunRequest {
  const organizationId = crypto.randomUUID(),
    agentId = crypto.randomUUID();
  const agent = { id: agentId, role: "lead" as const, name: "Lead" };
  return {
    identity: { organizationId, agentId, runId: crypto.randomUUID() },
    access: {
      toolsBaseUrl: "http://127.0.0.1:1/api/tools",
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
