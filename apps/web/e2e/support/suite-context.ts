import type { TestInfo } from "@playwright/test";
import type { SuiteContext } from "@babojubot/process/test-tiers";
import { suiteNamed } from "../../../../scripts/test-suites.ts";

/** Playwright 설정의 `metadata`에서 스위트 문맥이 있는 자리. 프로젝트마다 물려받고, 시험은 `TestInfo`로 읽는다. */
type SuiteMetadata = { testSuite?: SuiteContext };

/** 이 설정의 시험을 도는 스위트의 문맥(정의 scripts/test-suites.ts). 티어나 소유자가 없는 스위트는 문맥이 없다. */
export function suiteMetadata(name: string): SuiteMetadata {
  const { tier, owner } = suiteNamed(name);
  return tier === undefined ? {} : { testSuite: { name, tier, owner } };
}

export const suiteOf = (testInfo: TestInfo): unknown =>
  (testInfo.project.metadata as { testSuite?: unknown }).testSuite;
