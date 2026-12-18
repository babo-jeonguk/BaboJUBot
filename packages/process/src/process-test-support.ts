import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { vi } from "vitest";
import { killUnlessGone, processAlive } from "./test-cleanup.ts";
import { attemptAll, hasErrorCode } from "@babojubot/contracts";
import { psField } from "./ps.ts";
import { statFields, statRuns } from "./proc-stat.ts";
import { ProcessCheckFailure } from "./test-cleanup-failure.ts";
import { within } from "./test-support.ts";

// 준비 줄 기다림은 vitest 없이도 쓰도록(Playwright 시험 지원) 러너 중립 파일에 둔다. 이 파일의 호출자는 여기서 그대로 가져온다.
export { lineMatching, OutputLines, readyLine } from "./ready-line-support.ts";

/** 거두어지기 전의 좀비도 끝난 것으로 본다(Linux는 마지막 스레드까지 끝난 좀비만). Windows에는 좀비가 없어 신호 0의 답만 본다. */
export function exited(pid: number, system = process.platform) {
  if (!processAlive(pid)) return true;
  if (system === "win32") return false;
  if (system === "linux") {
    const fields = procFields(pid);
    return fields === undefined || !statRuns(fields);
  }
  const state = psState(pid);
  return state === undefined || state === "Z" || state === "X";
}

/** 묻는 사이에 끝나 항목이 없으면(ENOENT, 읽는 중 사라지면 ESRCH) undefined. */
function procFields(pid: number) {
  const file = `/proc/${pid}/stat`;
  let stat: string;
  try {
    stat = readFileSync(file, "utf8");
  } catch (error) {
    if (hasErrorCode("ENOENT", "ESRCH")(error)) return undefined;
    throw new ProcessCheckFailure(
      { code: "STAT_UNREADABLE", pid, file },
      { cause: error }
    );
  }
  return statFields(stat);
}

function psState(pid: number) {
  return psField(pid, "stat", 10_000)?.[0];
}

/** 대상마다 따로 보므로 한 대상의 조회가 실패해도 나머지를 계속 기다린다. 시한은 모든 대상이 함께 쓴다. */
export async function untilExited(pids: number[], timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  await attemptAll(
    pids.map((pid) => async () => {
      // 조회가 실패하면 waitUntil이 그 오류로 바로 끝난다. 시한은 함께 쓰는 마감으로 보고, waitUntil의 시한은 그 뒤의 안전판이다.
      await vi.waitUntil(() => exited(pid) || Date.now() >= deadline, {
        timeout: timeoutMs + 1_000,
        interval: 25,
      });
      if (!exited(pid))
        throw new Error(`process ${pid} still running after ${timeoutMs} ms`);
    }),
    "processes did not all end"
  );
}

/**
 * Node가 그 자식의 끝을 아직 보지 않았을 때만 SIGKILL을 보낸다: Node는 끝을 본 자식에는 신호하지 않아 번호가 다시 주어져도 다른 프로그램에 가지 않는다.
 * 번호로 끄는 `killAndWait`는 그 번호가 아직 그 프로세스임을 같은 순간에 본 곳에서만 쓴다.
 */
export async function endChild(child: ChildProcess, ms = 10_000) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, "exit");
  child.kill("SIGKILL");
  await within(ended, ms, `process ${child.pid} did not end after SIGKILL`);
}

/** 끝은 신호를 실제로 보낸 번호만 기다린다: 이미 없던 번호와 신호에 실패한 번호(그 실패는 함께 낸다)는 기다리지 않는다. */
export async function killAndWait(pids: number[]) {
  const sent: number[] = [];
  await attemptAll([
    ...pids.map((pid) => () => {
      if (killUnlessGone(pid)) sent.push(pid);
    }),
    () => untilExited(sent),
  ]);
}
