import { beforeAll } from "vitest";

// 준비 모듈은 시험 파일이 읽힌 뒤(`beforeAll`)에 불러온다: 여기서 바로 불러온 제품 모듈은 시험 파일의 `vi.mock`보다 먼저 읽혀, 대역을 쓴다고 믿는 시험이 진짜 코드로 통과한다.
beforeAll(async () => {
  const { prepareSupervisorForTests } =
    await import("./supervisor-setup-support.ts");
  await prepareSupervisorForTests();
});
