import type { ProposedWorker, ProviderChoice } from "@babojubot/contracts";

/** 바꾸지 않은 작업자는 비어 있다(Lead 제안). */
export type ChoiceDraft = readonly (ProviderChoice | undefined)[];

/** `shown`은 바꾼 값, 없으면 Lead 제안, Lead 제안이 없는 요청이면 지금의 작업자 기본값이고, 기본값을 읽기 전에는 비어 있다. */
export function decisionChoices(
  workers: readonly ProposedWorker[],
  draft: ChoiceDraft | undefined,
  workerDefault: ProviderChoice | undefined
): {
  shown: (ProviderChoice | undefined)[];
  ready: boolean;
  send: ProviderChoice[] | undefined;
} {
  const shown = workers.map((w, i) => draft?.[i] ?? w.choice ?? workerDefault);
  const known = shown.filter((c): c is ProviderChoice => c !== undefined);
  const ready = known.length === shown.length;
  const needsSend = !!draft || workers.some((w) => !w.choice);
  return { shown, ready, send: ready && needsSend ? known : undefined };
}

export const changedChoiceFields = (
  lead: ProviderChoice,
  decided: ProviderChoice
) => ({
  provider: lead.provider !== decided.provider,
  model: lead.model !== decided.model,
});
