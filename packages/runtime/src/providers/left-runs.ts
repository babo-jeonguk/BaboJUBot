import { diagnostic } from "@babojubot/contracts/diagnostic";
import { stopProblemOf, type Clock, type LeftRun } from "@babojubot/process";
import { cleanupList } from "./cleanup-list.ts";
import { leftRunSubject, type RecordedRun } from "./recovery.ts";

/**
 * 우리 것으로 확인된 프로그램이 남은 실행만 알린다. 확인할 수 없는 것만 남았으면 사람이 할 일이 없다.
 * `recorded`가 없는 조회의 것은 서버를 다시 시작하면 잊는다.
 */
export function acceptLeftRun(
  left: LeftRun,
  clock: Clock,
  recorded?: RecordedRun
) {
  if (left.failure.programs !== undefined)
    cleanupList.accept(
      leftRunSubject(left, left.failure.programs, clock, recorded)
    );
}

/** 답만 쓰는 짧은 실행(`runForAnswer`)이 남긴 것. 부르는 쪽은 답을 받아 이 실패를 보지 못한다. */
export const acceptQueryLeft = (clock: Clock) => (left: LeftRun) => {
  diagnostic(
    "warn",
    "provider.query-not-ended",
    "a short command's programs were not confirmed ended; its answer is used only if it is whole",
    { fields: { problem: stopProblemOf(left.failure) }, cause: left.failure }
  );
  acceptLeftRun(left, clock);
};
