import path from "node:path";
import { suiteSetupMs } from "@babojubot/process/test-tiers";
// 준비 파일이 받는 스위트 문맥의 형(`ProvidedContext`)을 그 값을 주는 이 설정에도 들인다.
import type {} from "@babojubot/process/launcher-setup";
import { reportFolder, suiteNamed } from "./scripts/test-suites.ts";

/** Vitest 기본값 중 suiteTest가 이어 쓰는 것(`configDefaults`). 이 파일은 vitest를 가져오지 않는다(뿌리는 vitest에 의존하지 않음). */
type Defaults<Reporter> = {
  exclude: readonly string[];
  reporters: readonly Reporter[];
};

export function suiteTest<Reporter>(
  name: string,
  defaults: Defaults<Reporter>
) {
  const suite = suiteNamed(name);
  if (suite.runner !== "vitest")
    throw new Error(`test suite ${name} is not a Vitest suite`);
  const folder = reportFolder(name);
  return {
    include: suite.include,
    exclude: [...defaults.exclude, ...(suite.exclude ?? [])],
    reporters: [
      ...defaults.reporters,
      ...(folder
        ? [
            [
              "json",
              { outputFile: path.join(folder, `${name}.json`) },
            ] satisfies ["json", { outputFile: string }],
          ]
        : []),
    ],
    provide: { suiteSetupMs },
  };
}
