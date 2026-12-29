import { expect, type Page } from "@playwright/test";
import { agentDetailSchema, type AgentRecovery } from "@babojubot/contracts";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import {
  createSettledOrganization,
  readState,
  toldLead,
} from "./support/organization.ts";
import { fulfillJson } from "./support/replies.ts";
import { openWithLiveEvents } from "./support/live-events.ts";
import { test } from "./support/owner.ts";
import { routeWork } from "./support/route-work.ts";

// 서버 재시작 뒤 실행 의도 정산이 막힌 상태는 서버를 멈춰야만 생기므로(실제 상태 전이는 apps/server/test/intent-recovery.test.ts),
// 이 시험은 에이전트 상세 응답의 복구 상태만 바꾸고, 나머지 응답과 실시간 Event는 실제 E2E 서버의 것을 쓴다.

async function createOrganization(
  owner: Pick<TieredOwner, "step">,
  page: Page,
  name: string
) {
  // 생성으로 깨어난 Lead의 실행 시도가 끝난 뒤로는 이 시험이 보낸 메시지만 상세를 다시 부른다.
  const org = await createSettledOrganization(owner, page, name);
  return { id: org.id, leadId: org.lead.id };
}

test("a blocked recovery shows its reason, the owner retries it, and the notice follows the server state until it clears", async ({
  page,
  owner,
}) => {
  const org = await createOrganization(owner, page, "복구 멈춤 E2E 조직");
  const agentPath = `/api/organizations/${org.id}/agents/${org.leadId}`;
  const blocked: AgentRecovery = {
    state: "blocked",
    reason: "missing_source",
    since: new Date().toISOString(),
  };
  let recovery: AgentRecovery | null = blocked;
  const detail = async () => ({
    ...(await readState(page.request, agentPath, agentDetailSchema)),
    recovery,
  });
  let recoverRequests = 0;
  const routes = routeWork(owner, page, "the agent detail and recovery routes");
  const held = routes.hold();

  await page.route(
    (url) => url.pathname === agentPath,
    routes.handler(async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      await fulfillJson(route, agentDetailSchema, await detail());
    })
  );
  await page.route(
    (url) => url.pathname === `${agentPath}/recover`,
    routes.handler(async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      recoverRequests++;
      await held.released();
      recovery = { ...blocked, state: "retrying" };
      await fulfillJson(route, agentDetailSchema, await detail());
    })
  );

  await openWithLiveEvents(owner, page, `/orgs/${org.id}/agents/${org.leadId}`);
  const control = page.getByRole("region", { name: "에이전트 제어" });
  const notice = control.getByRole("status", { name: "실행 복구" });
  await expect(notice).toContainText("실행 복구가 멈췄습니다");
  await expect(notice).toContainText(
    "서버가 멈추기 전에 받은 쓰기의 원본 자료를 찾을 수 없습니다."
  );
  const retry = notice.getByRole("button", { name: "↻ 복구 다시 시도" });
  await expect(retry).toBeEnabled();

  await retry.click();
  await expect(control.getByText("요청하는 중…")).toBeVisible();
  await expect(retry).toBeDisabled();
  held.release();
  await expect(notice).toContainText("실행 복구를 다시 시도하는 중입니다");
  await expect(notice.getByRole("button")).toHaveCount(0);
  expect(recoverRequests).toBe(1);

  // 막힘이 풀린 상태는 메시지로 생긴 다음 Event가 상세를 다시 불러와야 화면에 닿는다.
  recovery = null;
  await toldLead(page.request, org.id, "복구 뒤 메시지");
  await expect(notice).toHaveCount(0);
  await expect(
    control.getByRole("button", { name: /에이전트 일시정지/ })
  ).toBeEnabled();
});
