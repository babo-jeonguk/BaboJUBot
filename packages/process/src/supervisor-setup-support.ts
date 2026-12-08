import { prepareSupervisor } from "./supervisor.ts";

/**
 * 시험 파일 하나의 준비: checkout에서 빌드한 감독 실행기를 준비한다(시험 실행만 한다). 준비하지 못하면 그 이유로 던져, 그 파일의 시험을
 * 시작하지 않는다. vitest(`launcher-setup-support.ts`)와 node:test(`launcher-setup-node-support.ts`)의 준비 hook이 이것 하나를 부른다.
 * 빌드는 `pnpm --filter @babojubot/process run build`다.
 */
export async function prepareSupervisorForTests(): Promise<void> {
  const supervisor = await prepareSupervisor();
  if (!supervisor.ok)
    throw new Error(
      `the supervisor could not be prepared for the tests: ${supervisor.reason}`
    );
}
