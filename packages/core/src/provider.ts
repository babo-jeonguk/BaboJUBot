import {
  isClosedStage,
  sameProviderChoice,
  unlimitedConcurrentRuns,
  type Agent,
  type LifecycleStage,
  type NewEvent,
  type ProviderChoice,
  type ProviderSummary,
} from "@babojubot/contracts";

export type ProviderChoiceProblem = "unknown_provider" | "unknown_model";

export type ProviderModels = readonly Pick<ProviderSummary, "id" | "models">[];

export function checkProviderChoices(
  connections: ProviderModels,
  choices: readonly ProviderChoice[]
): ProviderChoiceProblem | undefined {
  for (const { provider, model } of choices) {
    const connection = connections.find((c) => c.id === provider);
    if (!connection) return "unknown_provider";
    // 목록이 비었으면(받아 오지 못한 때 포함) 틀렸다고 단정하지 않는다. 틀린 모델은 실행에서 드러난다.
    if (
      model !== null &&
      connection.models.length > 0 &&
      !connection.models.some((m) => m.id === model)
    )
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
