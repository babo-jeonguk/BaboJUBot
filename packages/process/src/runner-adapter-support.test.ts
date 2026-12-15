import { expect, it } from "vitest";
import { suiteRefusal } from "./runner-adapter-support.ts";

const suite = {
  name: "sample",
  tier: "process",
  owner: { test: true, suite: false },
};

it("refuses a tiered test file whose suite declares no context, an unreadable one, no test owner or a smaller tier", () => {
  const judged = (fileTier: "quick" | "process", value: unknown) => {
    const refusal = suiteRefusal(fileTier, value);
    return refusal && { code: refusal.code, detail: refusal.detail };
  };
  expect(judged("quick", undefined)).toEqual({
    code: "SUITE_UNDECLARED",
    detail: { code: "SUITE_UNDECLARED" },
  });
  for (const value of [
    "process",
    null,
    { ...suite, tier: "huge" },
    // 티어 표에 없는 이름이 표 객체의 물려받은 이름과 같아도 티어가 아니다.
    { ...suite, tier: "constructor" },
    { ...suite, owner: { test: "yes", suite: false } },
  ])
    expect(judged("quick", value)?.code, String(value)).toBe(
      "SUITE_UNREADABLE"
    );
  expect(
    judged("quick", { ...suite, owner: { test: false, suite: false } })
  ).toEqual({
    code: "SUITE_OWNERLESS",
    detail: { code: "SUITE_OWNERLESS", suite: "sample" },
  });
  expect(judged("process", { ...suite, tier: "quick" })).toEqual({
    code: "SUITE_TIER",
    detail: {
      code: "SUITE_TIER",
      suite: "sample",
      tier: "process",
      suiteTier: "quick",
    },
  });
  expect(judged("process", suite)).toBeUndefined();
  expect(judged("quick", suite)).toBeUndefined();
});
