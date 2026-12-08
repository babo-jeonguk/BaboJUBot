import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { vi } from "vitest";
import { killUnlessGone, processAlive } from "./test-cleanup.ts";
import { attemptAll, hasErrorCode } from "@babojubot/contracts";
import { psField } from "./ps.ts";
import { statFields, statRuns } from "./proc-stat.ts";
import { within } from "./test-support.ts";

// 준비 줄 기다림은 vitest 없이도 쓰도록(Playwright 시험 지원) 러너 중립 파일에 둔다. 이 파일의 호출자는 여기서 그대로 가져온다.
export { readyLine } from "./ready-line-support.ts";

/**
 * 프로세스가 끝났는가. 거두어지기 전의 좀비도 끝난 것으로 본다(Linux는 마지막 스레드까지 끝난 좀비만). "없음"만 끝난 것으로 보고(신호 0의 ESRCH, 사라진 `/proc` 항목,
 * 대상이 없다는 `ps`의 답) 그 밖의 조회 실패는 pid·원인과 함께 던진다. Windows에는 좀비가 없어 신호 0의 답만 본다.
 */
export function exited(pid: number) {
  if (!processAlive(pid)) return true;
  if (process.platform === "win32") return false;
  if (process.platform === "linux") {
    const fields = procFields(pid);
    return fields === undefined || !statRuns(fields);
  }
  const state = psState(pid);
  return state === undefined || state === "Z" || state === "X";
}

/** `/proc/<pid>/stat`의 칸(`statFields`). 묻는 사이에 끝나 항목이 없으면(ENOENT, 읽는 중 사라지면 ESRCH) undefined. */
function procFields(pid: number) {
  const file = `/proc/${pid}/stat`;
  let stat: string;
  try {
    stat = readFileSync(file, "utf8");
  } catch (error) {
    if (hasErrorCode("ENOENT", "ESRCH")(error)) return undefined;
    throw new Error(`프로세스 ${pid}의 상태(${file})를 읽지 못했다`, {
      cause: error,
    });
  }
  return statFields(stat);
}

/** `ps`가 알리는 상태 글자. 대상 없음과 실패의 판정은 제품의 `psField`(ps.ts)가 맡는다. */
function psState(pid: number) {
  return psField(pid, "stat", 10_000)?.[0];
}

/**
 * 모두 끝날 때까지 시한 안에서 기다린다. 대상마다 따로 보므로 한 대상의 조회가 실패해도 나머지가 끝나기를 계속 기다린다.
 * 시한을 넘긴 대상은 그 번호를, 조회가 실패한 대상은 그 원인(pid 포함)을 모두 모아 실패한다(`attemptAll`).
 * 시한은 모든 대상이 함께 쓴다. 앞 대상을 기다리는 동안 뒤 대상의 시간도 간다.
 */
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
 * 시험이 띄운 자식을 끝내고 그 끝(`exit`)을 상한 안에서 확인한다(#288 parent 점검: 번호 신원). Node가 그 자식의 끝을 아직 보지
 * 않았을 때만 SIGKILL을 보낸다: Node는 끝을 본 자식에는 신호하지 않으므로, 번호가 다른 프로그램에 다시 주어져도 그 프로그램에 가지
 * 않는다. 번호로 끄는 `killAndWait`는 그 번호가 아직 그 프로세스임을 같은 순간에 본 곳에서만 쓴다.
 */
export async function endChild(child: ChildProcess, ms = 10_000) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, "exit");
  child.kill("SIGKILL");
  await within(ended, ms, `process ${child.pid} did not end after SIGKILL`);
}

/** 시험 정리: 모두에게 SIGKILL을 보내고 끝날 때까지 기다린다. 한 대상에 보내지 못해도 나머지에 보내고 기다린 뒤 함께 알린다. */
export async function killAndWait(pids: number[]) {
  await attemptAll([
    ...pids.map((pid) => () => killUnlessGone(pid)),
    () => untilExited(pids),
  ]);
}
