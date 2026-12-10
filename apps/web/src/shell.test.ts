import { describe, expect, test } from "vitest";
import { sectionOfPath } from "./shell.tsx";

describe("sectionOfPath", () => {
  test("puts a detail path under the section it belongs to and keeps other segments as they are", () => {
    expect(sectionOfPath("runs")).toBe("agents");
    expect(sectionOfPath("results")).toBe("review");
    expect(sectionOfPath("dashboard")).toBe("dashboard");
  });

  test.each(["constructor", "toString", "__proto__"])(
    "keeps the inherited name %s as an unknown section",
    (segment) => {
      expect(sectionOfPath(segment)).toBe(segment);
    }
  );
});
