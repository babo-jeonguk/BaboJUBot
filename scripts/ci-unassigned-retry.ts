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
