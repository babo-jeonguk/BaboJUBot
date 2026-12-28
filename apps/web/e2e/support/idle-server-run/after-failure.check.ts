import { runSummaryListSchema } from "@babojubot/contracts";
import {
  createSettledOrganization,
  organizationState,
  toldLead,
} from "../organization.ts";
import { test } from "../owner.ts";
import { FailedOnPurpose, failedOnPurpose } from "./failed-on-purpose.ts";

// 앞 시험이 동시 실행 칸 둘을 모두 붙잡고 page의 요청이 막힌 채 실패한다. 뒤 시험의 첫 실행은 그 칸이 비어야 시작한다.
test("fails while it holds every run slot and its page is cut off", async ({
  page,
  context,
  owner,
}, testInfo) => {
  for (const name of ["실행 칸을 쥔 조직 1", "실행 칸을 쥔 조직 2"]) {
    const { id } = await createSettledOrganization(owner, page, name);
    await toldLead(page.request, id, "실행 유지 연습");
    await organizationState(
      owner,
      "WEB_RUN_STATE",
      { request: page.request, organizationId: id },
      (get) => get("/runs", runSummaryListSchema),
      (runs) => runs.some(({ status }) => status === "running")
    );
  }
  await page.route("**/*", (route) => route.abort());
  await context.close();
  testInfo.annotations.push({ type: failedOnPurpose });
  throw new FailedOnPurpose();
});

test("starts its first run after a test that failed", async ({
  page,
  owner,
}) => {
  await createSettledOrganization(owner, page, "앞 시험 뒤의 조직");
});
