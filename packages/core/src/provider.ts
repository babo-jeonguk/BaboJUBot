import {
  isClosedStage,
  sameProviderChoice,
  unlimitedConcurrentRuns,
  type Agent,
  type LifecycleStage,
  type ModelOption,
  type NewEvent,
  type ProviderChoice,
} from "@babojubot/contracts";

export const providerChoiceProblems = [
  "unknown_provider",
  "unknown_model",
] as const;
export type ProviderChoiceProblem = (typeof providerChoiceProblems)[number];

/** `empty`는 비었음을 확인한 목록, `unavailable`은 받아 오지 못한 목록, `open`은 목록 밖의 모델도 받는 연결이다. */
export type ProviderModelList =
  | { kind: "listed"; models: readonly ModelOption[] }
  | { kind: "empty" }
  | { kind: "unavailable" }
  | { kind: "open" };

export type ProviderModels = readonly {
  id: string;
  list: ProviderModelList;
}[];

function admitsModel(list: ProviderModelList, model: string): boolean {
  switch (list.kind) {
    case "listed":
      return list.models.some((m) => m.id === model);
    // 견줄 목록이 없으면 틀렸다고 단정하지 않는다. 틀린 모델은 실행에서 드러난다.
    case "empty":
      return true;
    case "unavailable":
      return true;
    case "open":
      return true;
  }
}

export function checkProviderChoices(
  connections: ProviderModels,
  choices: readonly ProviderChoice[]
): ProviderChoiceProblem | undefined {
  for (const { provider, model } of choices) {
    const connection = connections.find((c) => c.id === provider);
    if (!connection) return "unknown_provider";
    if (model !== null && !admitsModel(connection.list, model))
      return "unknown_model";
  }
  return undefined;
}

export const admitsProviderRun = ({
  maxConcurrentRuns,
  running,
}: {
  maxConcurrentRuns: number;
  running: number;
}) =>
  maxConcurrentRuns === unlimitedConcurrentRuns || running < maxConcurrentRuns;

export function planAgentProviderChange(
  agent: Pick<Agent, "id" | "organizationId" | "provider" | "model">,
  stage: LifecycleStage,
  input: ProviderChoice
):
  | { update: ProviderChoice; resetsSessions: boolean; event: NewEvent }
  | "unchanged"
  | "organization_closed" {
  if (isClosedStage(stage)) return "organization_closed";
  const current = { provider: agent.provider, model: agent.model };
  if (sameProviderChoice(input, current)) return "unchanged";
  return {
    update: { provider: input.provider, model: input.model },
    resetsSessions: input.provider !== agent.provider,
    event: {
      organizationId: agent.organizationId,
      type: "agent.provider_changed",
      payload: {
        by: "owner",
        agentId: agent.id,
        from: current,
        to: { provider: input.provider, model: input.model },
      },
    },
  };
}
