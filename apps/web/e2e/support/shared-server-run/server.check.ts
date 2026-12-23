import { expect } from "@playwright/test";
import { test } from "../owner.ts";
import { failOnPurpose, readState } from "./state.ts";

// setup이 적은 공용 서버(setup.ts)에 닿는지 본다. SHARED_SERVER_RUN_FAIL_BODY면 본문이 실패한다.
test("reaches the shared server", async ({ request }) => {
  const { url } = readState();
  const res = await request.get(`${url}/api/health`);
  expect(res.status()).toBe(200);
  if (process.env.SHARED_SERVER_RUN_FAIL_BODY)
    throw failOnPurpose("BODY_FAILED");
});
