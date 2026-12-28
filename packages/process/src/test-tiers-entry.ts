// 시험 설정 파일과 CI 시한 판정이 받는 티어 입구(`@babojubot/process/test-tiers`). 파생 값과 함수만 내보낸다: 여유를 더하는 일은
// 티어 모듈 안에만 둔다.
export {
  bodyTierMs,
  ciStepMs,
  cleanupLimitMs,
  insideStepMs,
  nodeTestMs,
  ownerCleanupMs,
  requestLimitMs,
  runnerTestMs,
  stageTierMs,
  suiteContextVariable,
  suiteSetupMs,
  UnjudgedStep,
  vitestTeardownMs,
  type SuiteContext,
  type SuiteStep,
  type TierName,
} from "./test-tiers.ts";
