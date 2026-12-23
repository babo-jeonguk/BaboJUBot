import { expect, type Page } from "@playwright/test";
import { goalInput, leadRun } from "./support/organization.ts";
import { openWithLiveEvents } from "./support/live-events.ts";
import { test } from "./support/owner.ts";
import { heldRoutes } from "./support/route-work.ts";

// 서버 재시작 뒤 실행 의도 정산이 막힌 상태는 서버를 멈춰야만 생기므로(실제 상태 전이는 apps/server/test/intent-recovery.test.ts),
// 이 시험은 에이전트 상세 응답의 복구 상태만 바꾸고, 나머지 응답과 실시간 Event는 실제 E2E 서버의 것을 쓴다.

type Recovery = {
  state: "blocked" | "retrying";
  reason: "missing_source" | "inconsistent_record" | "retry_exhausted";
  since: string;
} | null;

async function createOrganization(page: Page, name: string) {
  const created = await page.request.post("/api/organizations", {
    data: { name, ...goalInput },
  });
  expect(created.status()).toBe(201);
  const org = (await created.json()) as {
    id: string;
    agents: { id: string; role: string }[];
  };
  // 생성으로 깨어난 Lead의 실행 시도가 끝난 뒤로는 이 시험이 보낸 메시지만 상세를 다시 부른다.
  await expect
    .poll(async () => {
      const res = await page.request.get(`/api/organizations/${org.id}/runs`);
      const list = (await res.json()) as { status: string }[];
      return list.length > 0 && list.every((r) => r.status === "completed");
    }, leadRun)
    .toBe(true);
  return { id: org.id, leadId: org.agents.find((a) => a.role === "lead")!.id };
}

test("a blocked recovery shows its reason, the owner retries it, and the notice follows the server state until it clears", async ({
  page,
  owner,
}) => {
  const org = await createOrganization(page, "복구 멈춤 E2E 조직");
  const agentPath = `/api/organizations/${org.id}/agents/${org.leadId}`;
  let recovery: Recovery = {
    state: "blocked",
    reason: "missing_source",
    since: new Date().toISOString(),
  };
  const detail = async () => ({
    ...((await (await page.request.get(agentPath)).json()) as object),
    recovery,
  });
  let recoverRequests = 0;
  const held = heldRoutes(owner, page, "the agent detail and recovery routes");

  await page.route(
    (url) => url.pathname === agentPath,
    async (route) => route.fulfill({ status: 200, json: await detail() })
  );
  await page.route(
    (url) => url.pathname === `${agentPath}/recover`,
    async (route) => {
      recoverRequests++;
      await held.released();
      recovery = { ...recovery!, state: "retrying" };
      await route.fulfill({ status: 200, json: await detail() });
    }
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
  expect(
    (
      await page.request.post(`/api/organizations/${org.id}/messages`, {
        data: { body: "복구 뒤 메시지" },
      })
    ).status()
  ).toBe(201);
  await expect(notice).toHaveCount(0);
  await expect(
    control.getByRole("button", { name: /에이전트 일시정지/ })
  ).toBeEnabled();
});
