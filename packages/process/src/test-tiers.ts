// 시험 시한 값은 여기에만 둔다. 다른 모듈을 가져오지 않는다: 시험 설정 파일과 CI 시한 판정(scripts)도 이 파일을 그대로 읽는다.
// 본문·단계 티어 값은 업계 기본값에서 골랐다(Bazel short·moderate·long, Playwright 시험 하나의 기본 시한). 계측으로 정하지 않는다.

/** 시험 하나의 본문 예산. 시험이나 파일이 이름 하나로 고른다. */
export const bodyTierMs = {
  quick: 60_000,
  process: 300_000,
  system: 900_000,
} as const;

export type TierName = keyof typeof bodyTierMs;

/** 제품 상한이 없는 단계 하나의 상한(`step`)과 준비 신호까지 띄우기 한 번의 상한(`boot`). */
export const stageTierMs = { step: 30_000, boot: 120_000 } as const;

/**
 * 소유자 하나의 정리가 걸릴 수 있는 가장 긴 시간의 상한. 컨테이너 실행의 끝(373.5초)에 폴더 지우기 한 번과 여유를 더해 올림했다.
 * 하한은 서버 시험이 서버·DB 상수로 단언한다.
 */
export const cleanupLimitMs = 390_000;

/** 안쪽 상한이 먼저 끝나 원인과 함께 실패하도록 감싸는 시한에 더하는 여유. 타이머는 정한 때보다 늦게 돌 수 있다(느린 실행기). */
const outerMarginMs = 5_000;

/** 안쪽 제품 상한을 감싸는 보고 시한: 안쪽이 먼저 원인과 함께 끝나게 여유를 한 번 더한다. */
export const reportAfter = (innerMs: number) => innerMs + outerMarginMs;

/** 단계(`step`) 안에서 스스로 끝나야 하는 기다림 하나의 상한(응답 없는 연결 끊기 등): 그 끝의 보고가 단계보다 늦지 않다. */
export const insideStepMs = stageTierMs.step - outerMarginMs;

/**
 * 기한의 남은 시간을 요청의 시한으로 바꾼다. Playwright에서 시한 0은 시한 없음이라, 다 쓴 기한에는 0이 아니라 가장 짧은 시한을 준다.
 */
export const requestLimitMs = (deadline: { remainingMs(): number }) =>
  Math.max(1, deadline.remainingMs());

/**
 * 시험 대상 회차 하나를 위해 바깥 정리가 잡아 두는 몫: 그 회차의 실제 시간 백스톱 여유 하나와, 그 백스톱이 바깥 상한보다 먼저
 * 걸리게 하는 여유 하나.
 */
export const nestedReserveMs = 2 * outerMarginMs;

/** 진단 글에 싣는 진행 중 항목 수와 항목마다의 글자 수. 구조 필드에는 전체가 남는다. */
export const diagnosticLimits = { items: 20, chars: 200 } as const;

/** vitest 시험·hook과 Playwright 시험 칸의 러너 시한: 본문 기한이 먼저 닿는다. */
export const runnerTestMs = (tier: TierName) =>
  bodyTierMs[tier] + outerMarginMs;

/** node:test 시험의 러너 시한: 정리가 시험 함수 안에서 돌아 정리 상한까지 덮는다. */
export const nodeTestMs = (tier: TierName) =>
  bodyTierMs[tier] + cleanupLimitMs + outerMarginMs;

/** 시험의 정리가 도는 러너 칸(vitest 소유자의 afterEach, Playwright 소유자 fixture의 자기 칸): 시험 칸과 따로 정리 상한을 덮는다. */
export const ownerCleanupMs = cleanupLimitMs + outerMarginMs;

/** 스위트 범위 준비(감독 실행기 준비 등)를 기다리는 hook의 러너 시한: 준비 단계 티어 안에 끝나는 제품 상한이 먼저 닿는다. */
export const suiteSetupMs = stageTierMs.boot + outerMarginMs;

/** node:test 스위트 실행기가 시험 파일 프로세스에 스위트 문맥(JSON)을 넘기는 환경 변수. vitest는 설정의 `provide`로 넘긴다. */
export const suiteContextVariable = "BABOJUBOT_TEST_SUITE";

/** CI step 하나가 돌리는 스위트의 시한 입력: 러너, 가장 큰 본문 티어, 시험 소유자와 스위트 범위 소유자가 있는지. */
export type SuiteStep = {
  runner: "vitest" | "node" | "playwright";
  tier: TierName;
  owner: { test: boolean; suite: boolean };
};

/** 스위트 정의(scripts/test-suites.ts)가 주는 스위트 문맥: vitest는 설정의 `provide`로, node:test는 실행기의 환경 변수로 받는다. */
export type SuiteContext = { name: string } & Pick<SuiteStep, "tier" | "owner">;

type UnjudgedCode = "NO_SUITES" | "MIXED_RUNNERS" | "SUITE_CLEANUP_UNDECIDED";

function unjudgedMessage(
  code: UnjudgedCode,
  runners: readonly SuiteStep["runner"][]
) {
  switch (code) {
    case "NO_SUITES":
      return "a CI step limit needs the suites the step runs";
    case "MIXED_RUNNERS":
      return `a CI step limit needs one runner, not ${runners.join(", ")}`;
    case "SUITE_CLEANUP_UNDECIDED":
      return `the cleanup share of a ${runners.join(", ")} suite without a suite owner is undecided`;
  }
}

/**
 * 식 하나로 셀 수 없는 step. 스위트 범위 소유자가 없는 Playwright 스위트의 정리 몫은 아직 정하지 않아 그 step도 셈하지 않는다.
 */
export class UnjudgedStep extends Error {
  override readonly name = "UnjudgedStep";
  readonly code: UnjudgedCode;
  readonly runners: readonly SuiteStep["runner"][];
  constructor(code: UnjudgedCode, runners: readonly SuiteStep["runner"][]) {
    super(unjudgedMessage(code, runners));
    this.code = code;
    this.runners = runners;
  }
}

/**
 * Vitest 닫기 시한(`teardownTimeout`): 닫기 전체를 끊으므로 티어 스위트의 설정과 CI 식의 정리 몫이 이 값 하나를 쓴다.
 * 스위트 소유자가 있으면 그 정리 칸이고, 없으면 닫을 것이 러너 자신뿐이라 `step`이다.
 */
export const vitestTeardownMs = (owner: SuiteStep["owner"]) =>
  owner.suite ? ownerCleanupMs : stageTierMs.step;
/** 스위트 하나의 정리 몫. node:test는 정리가 시험 함수 안에서 끝난다. */
function suiteCleanupShareMs({ runner, owner }: SuiteStep) {
  switch (runner) {
    case "node":
      return 0;
    case "vitest":
      return vitestTeardownMs(owner);
    case "playwright":
      if (!owner.suite)
        throw new UnjudgedStep("SUITE_CLEANUP_UNDECIDED", [runner]);
      return cleanupLimitMs;
  }
}

/** 시험 하나가 멈춘 몫. 준비가 멈춰도 덮도록 본문 티어를 boot와 견주고 시험 정리 상한을 더한다. */
function stuckShareMs(
  runner: SuiteStep["runner"],
  tierMs: number,
  testOwner: boolean
) {
  const stuck =
    Math.max(tierMs, stageTierMs.boot) +
    outerMarginMs +
    (testOwner ? cleanupLimitMs : 0);
  switch (runner) {
    case "vitest":
    case "node":
      return stuck;
    // 시험 칸 뒤에 소유자 fixture의 자기 칸이 따로 돌아 여유가 하나 더 붙는다.
    case "playwright":
      return stuck + outerMarginMs;
  }
}

/**
 * CI step 시한: step이 돌리는 스위트 전체에서 멈춤 하나의 몫(가장 큰 티어, 시험 소유자가 있으면 그 정리), 평소 실행 몫(`usualMs`, 기록값),
 * 가장 긴 스위트 정리 몫. 둘 이상이 함께 멈추는 길은 step 시한이 끊는다.
 */
export function ciStepMs(
  suites: readonly SuiteStep[],
  usualMs: number
): number {
  const runners = [...new Set(suites.map((suite) => suite.runner))];
  const [runner] = runners;
  if (runner === undefined) throw new UnjudgedStep("NO_SUITES", []);
  if (runners.length > 1) throw new UnjudgedStep("MIXED_RUNNERS", runners);
  const tierMs = Math.max(...suites.map(({ tier }) => bodyTierMs[tier]));
  const testOwner = suites.some(({ owner }) => owner.test);
  const cleanupMs = Math.max(...suites.map(suiteCleanupShareMs));
  return stuckShareMs(runner, tierMs, testOwner) + usualMs + cleanupMs;
}
