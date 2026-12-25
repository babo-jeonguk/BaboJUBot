import { diagnostic } from "@babojubot/contracts/diagnostic";
import { stopProblemOf, type LeftRun } from "@babojubot/process";

/** 끝나지 않은 프로그램은 이 컴퓨터의 것이라 서버 프로세스에 하나다. 서버를 다시 시작하면 잊는다: 실행 시도의 것은 그 기록이 다시 알린다. */
const known = new Map<string, LeftRun>();

/** 우리 것으로 확인된 프로그램이 남은 실행만 둔다. 확인할 수 없는 것만 남았으면 사람이 할 일이 없다. */
export function acceptLeftRun(run: LeftRun) {
  if (run.failure.programs !== undefined) known.set(run.lease, run);
}

export const leftRuns = (): readonly LeftRun[] => [...known.values()];

/** 답만 쓰는 짧은 실행(`runForAnswer`)이 남긴 것. 부르는 쪽은 답을 받아 이 실패를 보지 못한다. */
export function acceptQueryLeft(run: LeftRun) {
  diagnostic(
    "warn",
    "provider.query-not-ended",
    "a short command's programs were not confirmed ended; its answer is used only if it is whole",
    { fields: { problem: stopProblemOf(run.failure) }, cause: run.failure }
  );
  acceptLeftRun(run);
}
