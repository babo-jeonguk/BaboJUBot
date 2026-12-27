import type { ProviderChoice, ProviderSummary } from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { focusField } from "./focus-field.ts";

// core `checkProviderChoices`와 같은 규칙으로, 서버가 거부할 칸을 보내기 전에 알린다.

export type ChoiceProblem = "unknown_provider" | "unknown_model";

/** 서버의 확인(core `ProviderModels`)과 같은 범위다. */
export type ChoiceConnections = readonly Pick<
  ProviderSummary,
  "id" | "models"
>[];

export type ChoiceField = {
  idPrefix: string;
  choice: ProviderChoice | undefined;
};

export function choiceProblem(
  providers: ChoiceConnections,
  { provider, model }: ProviderChoice
): ChoiceProblem | undefined {
  const connection = providers.find((p) => p.id === provider);
  if (!connection) return "unknown_provider";
  if (
    model !== null &&
    connection.models.length > 0 &&
    !connection.models.some((m) => m.id === model)
  )
    return "unknown_model";
  return undefined;
}

export const choiceFieldIds = (idPrefix: string) => ({
  unknown_provider: `${idPrefix}-provider`,
  unknown_model: `${idPrefix}-model`,
});

export function firstChoiceProblem(
  providers: ChoiceConnections,
  fields: ChoiceField[]
): { fieldId: string; problem: ChoiceProblem } | undefined {
  for (const { idPrefix, choice } of fields) {
    const problem = choice && choiceProblem(providers, choice);
    if (problem) return { fieldId: choiceFieldIds(idPrefix)[problem], problem };
  }
  return undefined;
}

export function focusFirstChoiceProblem(
  providers: ChoiceConnections,
  fields: ChoiceField[]
) {
  const problem = firstChoiceProblem(providers, fields);
  if (problem) focusField(problem.fieldId);
  return problem !== undefined;
}

/**
 * 서버가 고른 값을 거부한 뒤 목록을 다시 받아 문제 칸으로 포커스를 옮긴다. 조회 실패는 거부가 아니라 결과의 `error`로 온다.
 * 칸의 안내는 이미 보이므로 실패는 진단만 남기고, 가지고 있는 목록이 있으면 그 목록으로 칸을 찾는다.
 */
export async function refreshChoiceProblem(
  refetch: () => Promise<{
    data?: { providers: ChoiceConnections } | undefined;
    error: unknown;
  }>,
  fields: ChoiceField[]
) {
  const { data, error } = await refetch();
  if (error)
    diagnostic(
      "warn",
      "settings.provider-list-refresh-failed",
      "could not refresh the provider list",
      { cause: error }
    );
  if (data) focusFirstChoiceProblem(data.providers, fields);
}

export const isChoiceRefusal = (code: string | undefined) =>
  code === "unknown_provider" || code === "unknown_model";

export const choiceProblemText: Record<ChoiceProblem, string> = {
  unknown_provider: "이 서버에 없는 연결입니다. 다른 프로바이더를 고르세요.",
  unknown_model: "이 연결의 목록에 없는 모델입니다. 다른 모델을 고르세요.",
};
