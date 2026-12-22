import { execFileSync } from "node:child_process";

export const gitCommandMs = 60_000;
export const verifiedRef = "refs/worktree/babojubot/verified";

export type GitPlace = { root: string; env: NodeJS.ProcessEnv };

// 감싸기를 내보내거나 값으로 넘기면 lint가 경로 목록을 -z(NUL 구분)로 읽는지 판정하지 못해 막는다.
// 줄 단위로 읽으면 따옴표·줄바꿈이 든 경로가 깨지므로, 이 파일 안에서 이름으로만 부른다.
function git(place: GitPlace, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: place.root,
    env: place.env,
    encoding: "utf8",
    timeout: gitCommandMs,
    killSignal: "SIGKILL",
  });
}

export type Base = { commit: string; source: "option" | "ref" | "merge-base" };

function statusOf(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "status" in error)
    return typeof error.status === "number" ? error.status : undefined;
  return undefined;
}

export function chooseBase(place: GitPlace, option: string | undefined): Base {
  if (option !== undefined)
    return {
      commit: git(place, "merge-base", "HEAD", option).trim(),
      source: "option",
    };
  const verified = git(
    place,
    "for-each-ref",
    "--format=%(objectname)",
    verifiedRef
  ).trim();
  if (verified !== "") {
    let ancestor = true;
    try {
      git(place, "merge-base", "--is-ancestor", verified, "HEAD");
    } catch (error) {
      if (statusOf(error) !== 1) throw error;
      ancestor = false;
    }
    if (ancestor) return { commit: verified, source: "ref" };
  }
  return {
    commit: git(place, "merge-base", "HEAD", "origin/main").trim(),
    source: "merge-base",
  };
}

export type Start = { head: string; clean: boolean; base: Base };

const headOf = (place: GitPlace) => git(place, "rev-parse", "HEAD").trim();
const dirty = (place: GitPlace) =>
  git(place, "status", "-z", "--porcelain", "--untracked-files=all") !== "";

export function startState(place: GitPlace, base: Base): Start {
  return { head: headOf(place), clean: !dirty(place), base };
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
  if (headOf(place) !== start.head)
    return { code: "HELD", reason: "HEAD_MOVED" };
  if (dirty(place)) return { code: "HELD", reason: "DIRTY_AT_END" };
  git(place, "update-ref", verifiedRef, start.head);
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
