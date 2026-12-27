import { expect, it } from "vitest";
import { failureOf } from "./failure-of-support.ts";
import {
  refuseNonDuration,
  TestResourceMisuse,
} from "./resource-owner-failure-support.ts";

it("refuses a suite setup limit that the config did not provide as a duration", () => {
  expect(() => refuseNonDuration("suiteSetupMs", undefined)).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "LIMIT_NOT_DURATION",
        limit: "suiteSetupMs",
        value: "undefined",
      },
    })
  );
});
