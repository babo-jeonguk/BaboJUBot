import {
  type GitPlace,
  headCommit,
  headContains,
  isDirty,
  mergeBaseWithHead,
  refCommit,
  setRef,
} from "./git.ts";

export const verifiedRef = "refs/worktree/babojubot/verified";

export type Base = { commit: string; source: "option" | "ref" | "merge-base" };

export function chooseBase(place: GitPlace, option: string | undefined): Base {
  if (option !== undefined)
    return { commit: mergeBaseWithHead(place, option), source: "option" };
  const verified = refCommit(place, verifiedRef);
  if (verified !== undefined && headContains(place, verified))
    return { commit: verified, source: "ref" };
  return {
    commit: mergeBaseWithHead(place, "origin/main"),
    source: "merge-base",
  };
}

export type Start = { head: string; clean: boolean; base: Base };

export function startState(place: GitPlace, base: Base): Start {
  return { head: headCommit(place), clean: !isDirty(place), base };
}

export type Hold =
  | "DRY_RUN"
  | "BASE_OPTION"
  | "DIRTY_AT_START"
  | "FAILED"
  | "HEAD_MOVED"
  | "DIRTY_AT_END";

export type Advance =
  { code: "ADVANCED"; commit: string } | { code: "HELD"; reason: Hold };

export function advance(
  place: GitPlace,
  start: Start,
  outcome: { dryRun: boolean; passed: boolean }
): Advance {
  if (outcome.dryRun) return { code: "HELD", reason: "DRY_RUN" };
  switch (start.base.source) {
    case "option":
      return { code: "HELD", reason: "BASE_OPTION" };
    case "ref":
    case "merge-base":
      break;
  }
  if (!start.clean) return { code: "HELD", reason: "DIRTY_AT_START" };
  if (!outcome.passed) return { code: "HELD", reason: "FAILED" };
  if (headCommit(place) !== start.head)
    return { code: "HELD", reason: "HEAD_MOVED" };
  if (isDirty(place)) return { code: "HELD", reason: "DIRTY_AT_END" };
  setRef(place, verifiedRef, start.head);
  return { code: "ADVANCED", commit: start.head };
}

const sourceText: Record<Base["source"], string> = {
  option: "--base 옵션",
  ref: "마지막 검증 기준",
  "merge-base": "origin/main 공통 조상",
};

export function renderBase(base: Base): string {
  return `기준: ${base.commit} (${sourceText[base.source]})\n`;
}

export function renderAdvance(result: Advance): string {
  return result.code === "ADVANCED"
    ? `검증 기준 갱신: ${result.commit}\n`
    : `검증 기준 유지: ${result.reason}\n`;
}
