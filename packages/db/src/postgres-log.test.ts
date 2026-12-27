import { expect, it } from "vitest";
import { lastRunLog } from "./postgres-log.ts";

it("keeps only the lines of the Postgres started last", () => {
  const last =
    "starting PostgreSQL 18\ndatabase system was not properly shut down\n";
  expect(
    lastRunLog(
      `starting PostgreSQL 18\ndatabase system was shut down at 1\n${last}`
    )
  ).toBe(last);
  expect(lastRunLog(last)).toBe(last);
  expect(lastRunLog("no start yet\n")).toBe("no start yet\n");
});
