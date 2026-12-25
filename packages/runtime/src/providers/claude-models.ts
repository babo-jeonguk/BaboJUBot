import {
  modelOptionSchema,
  orIfUnreadable,
  type ModelOption,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { settingName } from "./process.ts";

const unreadable = Symbol("unreadable");

/** Claude가 알려 주는 목록은 계열 별칭뿐이라 제품 판과 함께 갱신한다. 일부 계정만 쓰는 모델은 넣지 않는다. */
export const claudeModels: readonly ModelOption[] = [
  { id: "claude-fable-5-1", label: "Fable 5.1" },
  { id: "claude-fable-5", label: "Fable 5" },
  { id: "claude-opus-5-5", label: "Opus 5.5" },
  { id: "claude-opus-5", label: "Opus 5" },
  { id: "claude-opus-4-8[1m]", label: "Opus 4.8 1M" },
  { id: "claude-opus-4-8", label: "Opus 4.8" },
  { id: "claude-opus-4-7[1m]", label: "Opus 4.7 1M" },
  { id: "claude-opus-4-7", label: "Opus 4.7" },
  { id: "claude-opus-4-6[1m]", label: "Opus 4.6 1M" },
  { id: "claude-opus-4-6", label: "Opus 4.6" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { id: "claude-sonnet-5[1m]", label: "Sonnet 5 1M" },
  { id: "claude-sonnet-5", label: "Sonnet 5" },
  { id: "claude-sonnet-4-6[1m]", label: "Sonnet 4.6 1M" },
  { id: "claude-sonnet-4-6", label: "Sonnet 4.6" },
  { id: "claude-haiku-5-5", label: "Haiku 5.5" },
  { id: "claude-haiku-4-5", label: "Haiku 4.5" },
];

export function claudeModelsFor(id: string): ModelOption[] {
  const name = settingName(id, "ADDITIONAL_MODELS");
  const merged = [...claudeModels];
  const raw = process.env[name]?.trim();
  if (!raw) return merged;
  const rows = orIfUnreadable((): unknown => JSON.parse(raw), unreadable);
  if (rows === unreadable) {
    diagnostic(
      "warn",
      "providers.model-setting-not-json",
      "a model setting is not valid JSON; it is ignored",
      { fields: { setting: name } }
    );
    return merged;
  }
  if (!Array.isArray(rows)) {
    diagnostic(
      "warn",
      "providers.model-setting-not-array",
      "a model setting must be a JSON array; it is ignored",
      { fields: { setting: name } }
    );
    return merged;
  }
  rows.forEach((row: unknown, index) => {
    const model = modelOptionSchema.safeParse(row);
    if (!model.success) {
      diagnostic(
        "warn",
        "providers.model-setting-entry-unusable",
        "an unusable entry of a model setting is skipped",
        { fields: { setting: name, index } }
      );
      return;
    }
    const at = merged.findIndex((m) => m.id === model.data.id);
    if (at === -1) merged.push(model.data);
    else merged[at] = model.data;
  });
  return merged;
}
