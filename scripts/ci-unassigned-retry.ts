// 사용: RUN_ID=<실행 id> GITHUB_REPOSITORY=<owner/repo> GITHUB_TOKEN=<actions: write 토큰> node scripts/ci-unassigned-retry.ts
import {
  RetryFailure,
  retryError,
  retryNotice,
  retryUnassigned,
} from "./ci-job-failures.mjs";

// 판단하지 못한 재시도만 workflow 명령 줄로 알린다. 그 밖의 실패는 프로그래밍 오류라 스택과 함께 나간다.
try {
  process.stdout.write(
    retryNotice(
      await retryUnassigned({
        apiUrl: process.env.GITHUB_API_URL,
        repository: process.env.GITHUB_REPOSITORY,
        runId: process.env.RUN_ID,
        token: process.env.GITHUB_TOKEN,
      })
    )
  );
} catch (error) {
  if (!(error instanceof RetryFailure)) throw error;
  process.stdout.write(retryError(error.detail));
  process.exitCode = 1;
}
