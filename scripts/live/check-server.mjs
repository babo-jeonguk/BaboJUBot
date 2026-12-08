// 사람이 돌리는 실제 프로바이더 확인(provider-live·provider-smoke)의 서버 자원. 임시 제품 폴더·임시 DB·서버를 열고, 확인이
// 끝나면 성공·실패와 상관없이 서버 닫기·DB 닫기를 모두 시도하고, 둘 다 끝났을 때만 폴더를 지운다. 앞 정리가 실패해도 뒤 정리를
// 하고, 정리 실패는 원래 실패와 함께 알린다(CODING_STANDARDS.md#제품-코드). 정리 순서와 실패 묶음은 시험과 같은 자원 소유자(withOwner)가 맡는다.
import { folderMakeMs, withOwner } from "@babojubot/process/test-cleanup";

/**
 * DB 열기(내장 Postgres 시작과 migration)와 서버 시작을 하나씩 기다리는 상한. 제품의 열기·시작에는 시한이 없어 셀 수 없는 몫이라 도구가
 * 정한 값이다. 덮는 것: 사람이 돌리는 컴퓨터에서 내장 Postgres의 첫 시작(바이너리 준비 포함)까지의 정상 길. 넘기면 무엇을 기다렸는지
 * 알리고 실패하며, 정리는 그 끝을 확인하지 못하면 폴더를 남긴다.
 */
export const checkStartMs = 300_000;
/**
 * 서버 닫기·DB 닫기 하나를 기다리는 상한(소유자의 정리 단계 시한). 제품의 닫기에는 시한이 없어 셀 수 없는 몫이라 도구가 정한 값이다. 덮는
 * 것: 확인이 진행 중인 실행을 멈춘 뒤(provider-live의 `stop`) 서버와 내장 Postgres가 닫히는 정상 길.
 */
export const checkCloseMs = 60_000;

/**
 * `openDatabase()`로 DB를 열고, `prefix`로 임시 폴더를 만들고, `startServer({ database, workspace })`로 서버를 연 뒤 `check`를 돌린다.
 * 자원은 소유자가 얻으므로 DB 열기나 서버 시작이 실패해도 그때까지 얻은 것을 거둔다. 폴더는 서버의 제품 폴더다: 서버와 DB의 닫기를 모두
 * 확인한 뒤에만 지우고, 하나라도 실패하면 남긴 채 그 실패를 알린다. `check`의 결과를 돌려준다. 정리가 시한으로 기다림을 끝낸 뒤에 난
 * 실패는 오류 출력에 한 줄로 알리고 종료 코드를 1로 둔다.
 */
export function withCheckServer({ prefix, openDatabase, startServer }, check) {
  return withOwner(
    async (owner) => {
      const database = await owner.within(
        owner.acquire(
          openDatabase,
          (opened) => opened.close(),
          "the check database",
          {
            startMs: checkStartMs,
          }
        ),
        checkStartMs,
        "the check database did not open"
      );
      // 폴더는 서버만 받는다. DB가 열린 뒤에 만들어, DB가 열리지 않은 실패가 받은 적 없는 폴더를 남기지 않게 한다(소유자는 끝을 확인하지
      // 못한 획득이 있으면 폴더를 모두 남긴다).
      const workspace = await owner.within(
        owner.make(prefix),
        folderMakeMs,
        "the check folder was not made"
      );
      const server = await owner.within(
        owner.acquire(
          () => startServer({ database, workspace }),
          (started) => started.close(),
          "the check server",
          { startMs: checkStartMs }
        ),
        checkStartMs,
        "the check server did not start"
      );
      return check({ workspace, database, server });
    },
    {
      stopTimeoutMs: checkCloseMs,
      lateFailure: (failure) => {
        console.error("a check cleanup failed after its time limit:", failure);
        process.exitCode = 1;
      },
    }
  );
}
