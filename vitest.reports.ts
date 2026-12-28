import path from "node:path";
import {
  runnerTestMs,
  suiteSetupMs,
  vitestTeardownMs,
} from "@babojubot/process/test-tiers";
// 준비 파일과 러너 어댑터가 받는 스위트 문맥의 형(`ProvidedContext`)을 그 값을 주는 이 설정에도 들인다.
import type {} from "@babojubot/process/launcher-setup";
import type {} from "@babojubot/process/testing";
import { reportFolder, suiteNamed } from "./scripts/test-suites.ts";

/** Vitest 기본값 중 suiteTest가 이어 쓰는 것(`configDefaults`). 이 파일은 vitest를 가져오지 않는다(뿌리는 vitest에 의존하지 않음). */
type Defaults<Reporter> = {
  exclude: readonly string[];
  reporters: readonly Reporter[];
};

/** Vitest는 닫기 시한을 넘기면 경고만 하고 `process.exit()`로 끝낸다. 그때 부르는 이 보고기가 종료 코드를 실패로 정한다. */
const failsOnCloseTimeout = {
  onProcessTimeout() {
    process.exitCode = 1;
  },
};

/** 다른 러너의 스위트를 Vitest 설정에 적었다. */
class NotVitestSuite extends Error {
  override readonly name = "NotVitestSuite";
  readonly code = "NOT_VITEST_SUITE";
  readonly suite: string;
  constructor(suite: string) {
    super(`test suite ${suite} is not a Vitest suite`);
    this.suite = suite;
  }
}

export function suiteTest<Reporter>(
  name: string,
  defaults: Defaults<Reporter>
) {
  const suite = suiteNamed(name);
  if (suite.runner !== "vitest") throw new NotVitestSuite(name);
  const folder = reportFolder(name);
  // 설정의 시험·hook 시한은 소유자 없는 시험의 몫이다. 소유자를 쓰는 파일은 `testFolders({ tier })`가 제 티어 시한으로 바꾼다.
  const limits =
    suite.tier === undefined
      ? { provide: { suiteSetupMs } }
      : {
          testTimeout: runnerTestMs("quick"),
          hookTimeout: runnerTestMs("quick"),
          teardownTimeout: vitestTeardownMs(suite.owner),
          provide: {
            suiteSetupMs,
            testSuite: { name, tier: suite.tier, owner: suite.owner },
          },
        };
  return {
    include: suite.include,
    exclude: [...defaults.exclude, ...(suite.exclude ?? [])],
    reporters: [
      ...defaults.reporters,
      failsOnCloseTimeout,
      ...(folder
        ? [
            [
              "json",
              { outputFile: path.join(folder, `${name}.json`) },
            ] satisfies ["json", { outputFile: string }],
          ]
        : []),
    ],
    ...limits,
  };
}
