// 문서 검사는 코드 지도 검사가 코드의 파일·이름 변경도 보므로 코드만 바뀌어도 늘 돌린다.
import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { failureMessage } from "@babojubot/contracts";
import { addedJavaScript, isJavaScript, refusal } from "./javascript-files.ts";
import { afterOutput } from "./exit-after-output.ts";
import { plan, repositoryAt } from "./verify-plan.ts";
import {
  advance,
  chooseBase,
  gitCommandMs,
  renderAdvance,
  renderBase,
  startState,
} from "./verify-base.ts";

/** @typedef {{ code: "BASE_NEEDS_VALUE" } | { code: "UNKNOWN_OPTION", argument: string }} VerifyUsageDetail */

/** @param {VerifyUsageDetail} detail */
function usageText(detail) {
  switch (detail.code) {
    case "BASE_NEEDS_VALUE":
      return "--base requires a value";
    case "UNKNOWN_OPTION":
      return `unknown option: ${detail.argument}`;
    default: {
      /** @type {never} */
      const unknown = detail;
      return unknown;
    }
  }
}

/** @param {VerifyUsageDetail} detail */
export const renderUsage = (detail) => `${usageText(detail)}\n`;

/** @param {readonly string[]} files */
export const renderNewJavaScript = (files) =>
  files.map((file) => `${refusal(file)}\n`).join("");

/**
 * @param {import("./verify-base.ts").Base} base
 * @param {number} fileCount
 * @param {import("./verify-plan.ts").VerifyPlan} planned
 */
export function renderPlan(base, fileCount, planned) {
  let text = renderBase(base);
  text += `바뀐 파일 ${fileCount}개 → 명령 ${planned.commands.length}개\n`;
  for (const command of planned.commands) text += `${command}\n`;
  if (planned.deferred.suites.length)
    text += `CI에 맡긴 묶음: ${planned.deferred.suites.join(" ")}\n`;
  if (planned.deferred.files.length)
    text += `CI에 맡긴 파일: ${planned.deferred.files.join(" ")}\n`;
  return text;
}

/** @typedef {{ code: "NOT_A_REPOSITORY", cause: unknown } | { code: "BASE_UNCOMPARABLE", base: string, cause: unknown } | { code: "COMMAND_NOT_FINISHED", command: string, cause: unknown } | { code: "COMMAND_SIGNALED", command: string, signal: string }} VerifyFailure */

/** @param {VerifyFailure} failure */
export function failureText(failure) {
  switch (failure.code) {
    case "NOT_A_REPOSITORY":
      return `not inside a Git repository (${failureMessage(failure.cause)})`;
    case "BASE_UNCOMPARABLE":
      return `cannot compare HEAD with ${failure.base} (${failureMessage(failure.cause)})`;
    case "COMMAND_NOT_FINISHED":
      return `${failure.command}: ${failureMessage(failure.cause)}`;
    case "COMMAND_SIGNALED":
      return `${failure.command}: stopped by ${failure.signal}`;
    default: {
      /** @type {never} */
      const unknown = failure;
      return unknown;
    }
  }
}

/** @param {readonly string[]} failedCommands */
export const renderOutcome = (failedCommands) =>
  failedCommands.length
    ? `${["실패한 명령:", ...failedCommands].join("\n")}\n`
    : "모든 검사를 통과했습니다.\n";

export class VerifyUsage extends Error {
  name = "VerifyUsage";
  /** @param {VerifyUsageDetail} detail */
  constructor(detail) {
    super(usageText(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * @param {VerifyFailure} failure
 * @returns {Promise<number>}
 */
async function fail(failure) {
  console.error(failureText(failure));
  return afterOutput(2);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  /** @type {string | undefined} */
  let baseOption;
  let dryRun = false;
  try {
    for (let index = 2; index < process.argv.length; index += 1) {
      const argument = process.argv[index];
      if (argument === undefined) continue;
      if (argument === "--") continue;
      if (argument === "--dry-run") {
        dryRun = true;
        continue;
      }
      if (argument === "--base") {
        const value = process.argv[index + 1];
        if (value === undefined)
          throw new VerifyUsage({ code: "BASE_NEEDS_VALUE" });
        baseOption = value;
        index += 1;
        continue;
      }
      throw new VerifyUsage({ code: "UNKNOWN_OPTION", argument });
    }
  } catch (error) {
    if (!(error instanceof VerifyUsage)) throw error;
    process.stderr.write(renderUsage(error.detail));
    process.exit(await afterOutput(2));
  }

  let root;
  try {
    root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: gitCommandMs,
      killSignal: "SIGKILL",
    }).trim();
  } catch (error) {
    process.exit(
      await fail({
        code: "NOT_A_REPOSITORY",
        cause: error,
      })
    );
  }

  const git = (...args) =>
    execFileSync("git", ["-c", "core.quotePath=false", ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: gitCommandMs,
      killSignal: "SIGKILL",
    });
  const place = { root, env: process.env };
  let base;
  try {
    base = chooseBase(place, baseOption);
  } catch (error) {
    process.exit(
      await fail({
        code: "BASE_UNCOMPARABLE",
        base: baseOption ?? "origin/main",
        cause: error,
      })
    );
  }
  const start = startState(place, base);

  // 경로 목록은 NUL 구분(-z)으로 읽는다. 줄 단위 출력은 줄바꿈·따옴표·탭이 든 이름을 따옴표로 감싸 이스케이프한다.
  const paths = (output) => output.split("\0").filter(Boolean);
  const untracked = paths(
    git("ls-files", "-z", "--others", "--exclude-standard")
  );
  // CI의 changes job과 같은 기준(merge-base, 이름 바꾸기 포함)에 아직 git이 추적하지 않는 파일을 더한다.
  const added = [
    ...addedJavaScript(
      git("diff", "-z", "--name-status", "--find-renames", base.commit)
    ),
    ...untracked.filter(isJavaScript),
  ];
  if (added.length) {
    process.stderr.write(renderNewJavaScript(added));
    process.exit(await afterOutput(1));
  }

  const files = [
    ...new Set([
      ...paths(git("diff", "-z", "--name-only", "--no-renames", base.commit)),
      ...untracked,
    ]),
  ];
  const repository = repositoryAt(
    root,
    paths(git("ls-files", "-z", "--cached", "--others", "--exclude-standard"))
  );
  const planned = plan(files, repository);
  process.stdout.write(renderPlan(base, files.length, planned));

  if (dryRun) {
    process.stdout.write(
      renderAdvance(advance(place, start, { dryRun: true, passed: true }))
    );
    process.exit(await afterOutput(0));
  }

  const failed = [];
  for (const command of planned.commands) {
    // 검사 하나가 멈춰도 나머지를 돌리고 끝나도록 상한을 둔다. 전체 시험·타입 검사도 이 안에 끝난다.
    const result = spawnSync(command, {
      cwd: root,
      shell: true,
      stdio: "inherit",
      timeout: 30 * 60_000,
      killSignal: "SIGKILL",
    });
    // 상한을 넘기면 오류(ETIMEDOUT)로, 밖에서 받은 신호는 그 신호로 원인을 남긴다. 둘 다 종료 코드가 없어 실패로 센다.
    if (result.error)
      console.error(
        failureText({
          code: "COMMAND_NOT_FINISHED",
          command,
          cause: result.error,
        })
      );
    else if (result.signal)
      console.error(
        failureText({
          code: "COMMAND_SIGNALED",
          command,
          signal: result.signal,
        })
      );
    if (result.status !== 0) failed.push(command);
  }

  process.stdout.write(renderOutcome(failed));
  process.stdout.write(
    renderAdvance(
      advance(place, start, {
        dryRun: false,
        passed: failed.length === 0,
      })
    )
  );
  if (failed.length) process.exitCode = 1;
}
