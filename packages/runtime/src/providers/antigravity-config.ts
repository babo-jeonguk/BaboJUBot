import { fileURLToPath } from "node:url";
import { orIfUnreadable } from "@babojubot/contracts";
import { runTree } from "@babojubot/process";
import {
  cleanupReasons,
  type ScriptCleanupReason,
} from "./antigravity-config-reasons.ts";
import { RuntimeFailure } from "./runtime-failure.ts";

export const ownerMark = "babojubot-antigravity-v1";

/**
 * Node에는 폴더 핸들로 다루는 기능이 없어, 확인한 뒤 경로로 다시 접근하면 그 사이 `.agents`가 다른 곳을 가리키도록 바뀔 수 있다.
 * 그래서 작업 폴더로 `.agents`를 붙드는 별도 프로세스(`antigravity-config-clear.ts`)가 지운다.
 */
export const configScriptFile = fileURLToPath(
  new URL("./antigravity-config-clear.ts", import.meta.url)
);

/** 읽은 까닭만으로 다 말한 것처럼 넘기지 않으려고 출력을 다 읽지 못한 상태도 까닭으로 더한다. */
type OutputProblem =
  | "unreadable_output"
  | "truncated_output"
  | "missing_output"
  | "incomplete_run";
const outputProblems: Record<OutputProblem, string> = {
  unreadable_output: "unreadable output",
  truncated_output: "reasons cut off",
  missing_output: "no reasons given",
  incomplete_run: "the script did not finish",
};

/** 정리 스크립트가 지우지 못한 까닭. 스크립트의 정해진 값과 직렬화한 이름만 담는다(사람이 읽을 글은 옮기지 않는다). */
export type CleanupReason = {
  reason: ScriptCleanupReason | OutputProblem;
  name: string;
  keptAs?: string;
  keptCode?: string;
  code?: string;
};

const reasonNames = new Set<string>(cleanupReasons);
const isReasonName = (value: unknown): value is ScriptCleanupReason =>
  typeof value === "string" && reasonNames.has(value);

export class ConfigNotCleared extends Error {
  override readonly name = "ConfigNotCleared";
  readonly reasons: CleanupReason[];
  constructor(reasons: CleanupReason[]) {
    super("configuration not cleared");
    this.reasons = reasons;
  }
}

function reasonText(reason: CleanupReason): string {
  switch (reason.reason) {
    case "unreadable_output":
    case "truncated_output":
    case "missing_output":
    case "incomplete_run":
      return outputProblems[reason.reason];
    case "not_checkable":
    case "unmarked":
    case "not_regular":
    case "changed":
    case "restored":
    case "kept_aside":
    case "handle_not_closed":
      return `${reason.reason} ${JSON.stringify(reason.name)}`;
  }
}

export function describeCleanup(reasons: CleanupReason[]): string {
  return reasons
    .map((reason) => {
      let text = reasonText(reason);
      if (reason.keptAs !== undefined)
        text += ` as ${JSON.stringify(reason.keptAs)}`;
      if (reason.keptCode !== undefined) text += ` because ${reason.keptCode}`;
      if (reason.code !== undefined) text += ` (${reason.code})`;
      return text;
    })
    .join("; ");
}

function cleanupReason(line: string): CleanupReason | undefined {
  const value = orIfUnreadable((): unknown => JSON.parse(line), undefined);
  if (typeof value !== "object" || value === null) return undefined;
  const fields = value as {
    reason?: unknown;
    name?: unknown;
    keptAs?: unknown;
    keptCode?: unknown;
    code?: unknown;
  };
  if (!isReasonName(fields.reason)) return undefined;
  if (typeof fields.name !== "string") return undefined;
  if (fields.keptAs !== undefined && typeof fields.keptAs !== "string")
    return undefined;
  if (fields.keptCode !== undefined && typeof fields.keptCode !== "string")
    return undefined;
  if (fields.code !== undefined && typeof fields.code !== "string")
    return undefined;
  return {
    reason: fields.reason,
    name: fields.name,
    ...(fields.keptAs !== undefined ? { keptAs: fields.keptAs } : {}),
    ...(fields.keptCode !== undefined ? { keptCode: fields.keptCode } : {}),
    ...(fields.code !== undefined ? { code: fields.code } : {}),
  };
}

export function readCleanupReasons(
  stderr: string,
  truncated: boolean,
  ending?: string
): CleanupReason[] {
  const reasons: CleanupReason[] = [];
  let unreadable = false;
  for (const line of stderr.split("\n")) {
    if (!line.trim()) continue;
    const reason = cleanupReason(line);
    if (reason) reasons.push(reason);
    else unreadable = true;
  }
  if (unreadable) reasons.push({ reason: "unreadable_output", name: "" });
  if (truncated) reasons.push({ reason: "truncated_output", name: "" });
  if (ending !== undefined)
    reasons.push({ reason: "incomplete_run", name: "", code: ending });
  if (reasons.length === 0)
    reasons.push({ reason: "missing_output", name: "" });
  return reasons;
}

/** 넘는 부분은 버리고 스크립트는 끝까지 돈다(도중에 끄면 옮긴 파일을 되돌리지 못한다). */
const outputLimit = 64 * 1024;

async function run(cwd: string) {
  const result = await runTree({
    command: [process.execPath],
    args: [configScriptFile, JSON.stringify([ownerMark])],
    cwd,
    // 서버의 실행 옵션(NODE_OPTIONS 등)을 넘기지 않는다. Windows는 시스템 폴더 위치만 있으면 된다.
    env: process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {},
    limitMs: 30_000,
    maxOutputBytes: outputLimit,
    overflow: "truncate",
  });
  if (!result.started)
    throw new RuntimeFailure(
      "CONFIG_SCRIPT_NOT_STARTED",
      `the configuration script could not start: ${result.reason}`,
      {
        cause: result.error,
      }
    );
  // 어느 끝남이든 이미 받은 까닭 줄은 버리지 않는다.
  let ending: string | undefined;
  if (result.stopped)
    ending = `stopped: ${result.stopped}${result.signal ? `, signal ${result.signal}` : ""}`;
  else if (result.code === null)
    ending = result.signal
      ? `signal ${result.signal}`
      : "no exit code or signal";
  else if (result.code !== 0 && result.code !== 3)
    ending = `exit ${result.code}`;
  if (result.code === 0 && ending === undefined) return;
  // 까닭 줄은 stderr에만 있어 stdout이 잘린 것은 보지 않는다.
  throw new ConfigNotCleared(
    readCleanupReasons(
      result.stderr.toString("utf8"),
      result.excess.stderr,
      ending
    )
  );
}

export async function clearOwnedConfig(cwd: string) {
  await run(cwd);
}
