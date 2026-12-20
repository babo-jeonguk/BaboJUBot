import assert from "node:assert/strict";
import { test } from "node:test";
import { overviewSchema } from "@babojubot/contracts";
import { BootCheckFailure } from "./boot-check-output.ts";
import { overviewFields } from "./boot-check-overview.ts";

/** 새로 뜬 서버(조직 없음)가 내는 개요: apps/server/src/app.ts의 `/api/overview`. */
const freshOverview = {
  asOf: "2026-11-23T00:00:00.000Z",
  runs: { running: 0, cancelling: 0 },
  organizations: [],
};

test("accepts an overview the dashboard reads and counts its fields", () => {
  assert.equal(
    overviewFields("start", JSON.stringify(freshOverview)),
    Object.keys(freshOverview).length
  );
});

test("refuses a 200 answer that breaks the dashboard's overview contract", () => {
  for (const body of [
    {},
    [],
    { ...freshOverview, asOf: "yesterday" },
    { asOf: freshOverview.asOf, runs: freshOverview.runs },
  ])
    assert.throws(
      () => overviewFields("start", JSON.stringify(body)),
      (error: unknown) => {
        assert.ok(error instanceof BootCheckFailure);
        assert.equal(error.name, "BootCheckFailure");
        assert.equal(error.code, "OVERVIEW_CONTRACT");
        assert.deepEqual(error.result, {
          code: "OVERVIEW_CONTRACT",
          step: "start",
        });
        const text = JSON.stringify(body);
        assert.ok(typeof text === "string");
        assert.equal(error.detail, `/api/overview body: ${text.slice(0, 200)}`);
        assert.ok(error.cause instanceof Error && "issues" in error.cause);
        assert.deepEqual(
          error.cause.issues,
          overviewSchema.safeParse(body).error?.issues
        );
        return true;
      },
      JSON.stringify(body)
    );
});

test("refuses a 200 answer that is not JSON instead of waiting for another", () => {
  assert.throws(
    () => overviewFields("start", "<html>proxy error</html>"),
    (error: unknown) => {
      assert.ok(error instanceof BootCheckFailure);
      assert.equal(error.name, "BootCheckFailure");
      assert.equal(error.code, "OVERVIEW_NOT_JSON");
      assert.deepEqual(error.result, {
        code: "OVERVIEW_NOT_JSON",
        step: "start",
      });
      assert.equal(
        error.detail,
        "/api/overview body: <html>proxy error</html>"
      );
      assert.ok(error.cause instanceof SyntaxError);
      return true;
    }
  );
});
