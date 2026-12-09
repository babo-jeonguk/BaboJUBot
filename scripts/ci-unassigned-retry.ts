// 재시도 workflow(.github/workflows/ci-unassigned-retry.yml)의 진입점(#321). CI 실행 하나(RUN_ID)가 첫 시도에서 실행 컴퓨터를 받지
// 못한 macOS job 때문에만 실패했으면 실패한 job을 한 번 다시 돌린다. 결정과 조회는 scripts/ci-job-failures.mjs `retryUnassigned`가 한다.
// 다시 돌리지 않는 결정은 이유를 알리고 성공으로 끝난다. 조회나 재실행 요청이 실패하면 원인을 알리고 실패한다.
// 사용: RUN_ID=<실행 id> GITHUB_REPOSITORY=<owner/repo> GITHUB_TOKEN=<actions: write 토큰> node scripts/ci-unassigned-retry.ts
import { retryUnassigned } from "./ci-job-failures.mjs";

const title = "macOS 미배정 재시도";
try {
  const { retried, reason } = await retryUnassigned({
    apiUrl: process.env.GITHUB_API_URL,
    repository: process.env.GITHUB_REPOSITORY,
    runId: process.env.RUN_ID,
    token: process.env.GITHUB_TOKEN,
  });
  console.log(
    `::notice title=${title}::${retried ? "" : "다시 돌리지 않음: "}${reason}`
  );
} catch (error) {
  console.log(
    `::error title=${title}::${error instanceof Error ? error.message : String(error)}`
  );
  process.exitCode = 1;
}
