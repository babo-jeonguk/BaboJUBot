import { beforeAll, inject } from "vitest";

declare module "vitest" {
  interface ProvidedContext {
    suiteSetupMs: number;
  }
}

// 준비 모듈은 시험 파일이 읽힌 뒤(`beforeAll`)에 불러온다: 여기서 바로 불러온 제품 모듈은 시험 파일의 `vi.mock`보다 먼저 읽혀, 대역을 쓴다고 믿는 시험이 진짜 코드로 통과한다.
// 시한은 설정의 hook 기본값이 아니라 스위트 범위 준비의 시한이다: 준비가 기다리는 제품 상한이 먼저 원인과 함께 끝난다.
const setupMs = inject("suiteSetupMs");
if (!Number.isFinite(setupMs))
  throw new Error(
    "suite setup limit is not provided: the Vitest config must spread suiteTest()"
  );
beforeAll(async () => {
  const { prepareSupervisorForTests } =
    await import("./supervisor-setup-support.ts");
  await prepareSupervisorForTests();
}, setupMs);
