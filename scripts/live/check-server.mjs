import { folderMakeMs, withOwner } from "@babojubot/process/test-cleanup";

/**
 * 제품의 열기·시작에는 시한이 없어 셀 수 없는 몫이라 도구가 정한 값이다. 덮는 것: 사람이 돌리는 컴퓨터에서 내장 Postgres의 첫 시작
 * (바이너리 준비 포함)까지의 정상 길.
 */
export const checkStartMs = 300_000;
/**
 * 제품의 닫기에는 시한이 없어 셀 수 없는 몫이라 도구가 정한 값이다. 덮는 것: 확인이 진행 중인 실행을 멈춘 뒤(provider-live의 `stop`)
 * 서버와 내장 Postgres가 닫히는 정상 길.
 */
export const checkCloseMs = 60_000;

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
