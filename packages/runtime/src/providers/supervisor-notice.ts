import type { CleanupNotice } from "@babojubot/contracts";
import {
  prepareSupervisor,
  type Clock,
  type SupervisorProblem,
} from "@babojubot/process";
import { cleanupList, type CleanupSubject } from "./cleanup-list.ts";

/** 감독 실행기를 준비한다. 준비하지 못해도 던지지 않고 안내한다: 서버는 뜨고 실행은 그 이유로 실패한다. */
export async function prepareRunSupervisor(clock: Clock): Promise<void> {
  const prepared = await prepareSupervisor({ clock });
  if (!prepared.ok)
    cleanupList.accept(unusableSupervisor(prepared.problem, clock));
}

const unusableSupervisor = (
  problem: SupervisorProblem,
  clock: Clock
): CleanupSubject => ({
  key: "supervisor",
  target: { kind: "supervisor", problem: shownProblem(problem) },
  async recheck() {
    const prepared = await prepareSupervisor({ clock });
    return prepared.ok
      ? { kind: "resolved" }
      : {
          kind: "still-left",
          subject: unusableSupervisor(prepared.problem, clock),
        };
  },
});

/** 사람이 할 일이 다른 것만 가른다. 자세한 까닭은 준비의 진단 줄에 있다. */
function shownProblem(
  problem: SupervisorProblem
): Extract<CleanupNotice, { kind: "supervisor" }>["problem"] {
  switch (problem.code) {
    case "NOT_FOUND":
      return "not_built";
    case "NO_BUILD":
      return "unsupported";
    case "NOT_PREPARED":
    case "PREPARE_THREW":
    case "TRIAL_NOT_STARTED":
    case "TRIAL_EXIT":
    case "TRIAL_STOP_FAILED":
    case "TRIAL_THREW":
    case "TRIAL_TIMEOUT":
      return "not_working";
  }
}
