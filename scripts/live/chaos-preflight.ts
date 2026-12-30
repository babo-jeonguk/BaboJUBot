import path from "node:path";
import {
  failureCode,
  orIfUnreadable,
  providerReadinessCheckSchema,
  type ProviderReadinessCheck,
} from "@babojubot/contracts";
import {
  realClock,
  TreeLaunchRefused,
  type runTree,
  type TreeRun,
} from "@babojubot/process";
import { treeRunEndMs, reportAfter } from "@babojubot/process/test-cleanup";
import { removeEndedFolder } from "./chaos-server.mjs";

/** 준비 확인 하나의 시한. */
const checkInMs = 60_000;
/** 확인은 시한 뒤에도 자기가 띄운 서버를 끄고 답한다. */
const programMs = reportAfter(checkInMs + treeRunEndMs);

export const readinessProgram = [
  process.execPath,
  path.join(import.meta.dirname, "chaos-readiness.ts"),
] as const;

/** 준비 확인의 답. 시한·중단으로 끊었거나 답하지 못했으면 그 까닭이다. */
function readinessIn(run: TreeRun): ProviderReadinessCheck | { why: string } {
  if (!run.started) return { why: `시작하지 못함: ${run.reason}` };
  if (run.stopped !== undefined) return { why: `끊음: ${run.stopped}` };
  if (run.code !== 0)
    return { why: `끝: ${run.code ?? run.signal ?? "알 수 없음"}` };
  const answer = providerReadinessCheckSchema.safeParse(
    orIfUnreadable(
      () => JSON.parse(run.stdout.toString("utf8")) as unknown,
      undefined
    )
  );
  return answer.success ? answer.data : { why: "읽을 수 없는 답" };
}

/** 폴더 지우기를 확인하지 못했으면 그 실패의 code다. */
async function removalFailure(home: string) {
  const removal = await removeEndedFolder(home).reported;
  return removal.end === "unconfirmed"
    ? failureCode(removal.failure)
    : undefined;
}

/**
 * 실제 호출 전에 무료 모델이 있는지 따로 띄운 프로그램으로 확인한다. 그 트리의 끝과 출력의 닫힘을 확인했을 때만(`runTree`) 임시 홈을
 * 지운다: 확인하지 못했으면 남은 프로그램이 홈을 쓰고 있을 수 있다.
 */
export async function preflight({
  home,
  signal,
  program,
  run: runProgram,
}: {
  home: string;
  signal: AbortSignal;
  program: readonly [string, ...string[]];
  run: typeof runTree;
}): Promise<{ problem: string } | { readiness: string }> {
  let run: TreeRun;
  try {
    run = await runProgram({
      command: program,
      args: [home, String(checkInMs)],
      cwd: home,
      env: process.env,
      limitMs: programMs,
      signal,
      maxOutputBytes: 64 * 1024,
      overflow: "stop",
      clock: realClock,
    });
  } catch (error) {
    if (error instanceof TreeLaunchRefused) {
      // 띄운 것이 없어 홈을 쓰는 것도 없다. 지우기의 실패는 알리기만 하고 거절을 그대로 던진다.
      const unconfirmed = await removalFailure(home);
      if (unconfirmed !== undefined)
        console.error(
          `[chaos] could not confirm that the preflight home ${home} was removed (${unconfirmed})`
        );
      throw error;
    }
    const code = failureCode(error);
    console.error(
      `[chaos] the preflight could not confirm that the programs it started ended (${code}); kept ${home}`
    );
    return {
      problem: `확인이 띄운 프로그램의 끝을 확인하지 못함(${code}), 임시 홈을 남김(${home})`,
    };
  }
  if (run.started && run.stderr.length > 0)
    console.error(run.stderr.toString("utf8").trimEnd());
  const readiness = readinessIn(run);
  const problems: string[] = [];
  if ("why" in readiness)
    problems.push(`무료 모델을 확인하지 못함(${readiness.why})`);
  else if (readiness.reason !== null)
    problems.push(
      `무료 모델을 확인하지 못함(${readiness.status}, ${readiness.reason})`
    );
  // 지우기를 확인하지 못하면 확인 결과를 버리지 않고 문제로 더한다(증거 파일에 남는다). 남긴 것이 아니다: 지우기는 그 뒤에도 돌 수 있다.
  const unremoved = await removalFailure(home);
  if (unremoved !== undefined)
    problems.push(`임시 홈 지우기를 확인하지 못함(${unremoved}): ${home}`);
  return problems.length > 0 || "why" in readiness
    ? { problem: problems.join("; ") }
    : { readiness: readiness.status };
}
