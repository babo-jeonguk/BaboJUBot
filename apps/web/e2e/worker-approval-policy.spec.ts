import { expect, type Page } from "@playwright/test";
import { readUntil } from "@babojubot/process/test-support";
import {
  firstApprovalId,
  goalInput,
  inboxOrganizationLinks,
  readState,
} from "./support/organization.ts";
import { openWithLiveEvents } from "./support/live-events.ts";
import { test } from "./support/owner.ts";

async function openInbox(page: Page) {
  const button = page
    .getByRole("navigation", { name: "연구 조직" })
    .getByRole("button", { name: /^Inbox/ });
  if ((await button.getAttribute("aria-expanded")) !== "true")
    await button.click();
}

test("the owner turns on the worker approval policy in settings, sees it in another tab, and decides the Lead's worker requests from the Inbox", async ({
  page,
  context,
  owner,
}) => {
  const name = "작업자 정책 E2E 조직";
  const created = await page.request.post("/api/organizations", {
    data: { name, ...goalInput },
  });
  const org = (await created.json()) as { id: string };
  const api = (path: string) => `/api/organizations/${org.id}${path}`;
  const approvalId = await firstApprovalId(owner, page.request, org.id);
  await page.request.post(api(`/approvals/${approvalId}/decision`), {
    data: { decision: "approve" },
  });
  const workerCount = async () =>
    (
      await readState<{ agents: { role: string }[] }>(page.request, api(""))
    ).agents.filter((a) => a.role === "worker").length;
  await readUntil(
    owner,
    "WEB_WORKER_STATE",
    workerCount,
    (count) => count === 2
  );

  await openWithLiveEvents(owner, page, `/orgs/${org.id}/settings`);
  const other = await context.newPage();
  await other.setViewportSize({ width: 390, height: 844 });
  await openWithLiveEvents(owner, other, `/orgs/${org.id}/settings`);
  const policy = (p: Page) =>
    p
      .getByRole("region", { name: "승인 정책" })
      .getByRole("checkbox", { name: /작업자 추가/ });
  await expect(policy(page)).not.toBeChecked();
  await expect(policy(other)).not.toBeChecked();
  for (const locked of ["초기 연구 승인", "최종 완료"]) {
    const box = page
      .getByRole("region", { name: "승인 정책" })
      .getByRole("checkbox", { name: locked });
    await expect(box).toBeChecked();
    await expect(box).toBeDisabled();
  }

  await policy(page).check();
  await expect(policy(page)).toBeChecked();
  await expect(policy(other)).toBeChecked();

  await page.goto(`/orgs/${org.id}/chat`);
  await page.getByLabel("Lead에게 보낼 메시지").fill("작업자 추가: researcher");
  await page.getByRole("button", { name: "보내기", exact: true }).click();
  const requested = page
    .getByRole("list", { name: "대화" })
    .locator('[data-author="agent"]')
    .filter({
      hasText: "작업자 추가 승인 정책이 켜져 있어 승인을 요청했습니다",
    });
  await expect(requested).toHaveCount(1);
  expect(await workerCount()).toBe(2);

  const openRequest = async () => {
    await openInbox(page);
    await inboxOrganizationLinks(
      page.getByRole("list", { name: "주의 필요" }),
      org.id,
      new RegExp(`작업자 추가 승인 요청.*${name}`)
    ).click();
    await expect(page).toHaveURL(
      /\/inbox\/[0-9a-f-]{36}\/approval\/[0-9a-f-]{36}$/
    );
  };
  await openRequest();
  const target = page.getByRole("region", { name: "추가할 작업자" });
  await expect(target).toContainText("연구원");
  await expect(target).toContainText("받을 사본");
  const decision = page.getByRole("region", { name: "결정" });
  await expect(decision.getByRole("button", { name: "수정 요청" })).toHaveCount(
    0
  );
  await expect(decision.getByRole("button", { name: "반려" })).toBeDisabled();
  await decision.getByLabel(/결정 사유/).fill("지금은 인원이 충분합니다");
  await decision.getByRole("button", { name: "반려" }).click();
  await expect(decision).toContainText("반려됨");
  await expect(decision).toContainText("지금은 인원이 충분합니다");
  await expect(decision).toContainText("작업자를 만들지 않았습니다");
  expect(await workerCount()).toBe(2);

  await page.goto(`/orgs/${org.id}/chat`);
  await page.getByLabel("Lead에게 보낼 메시지").fill("작업자 추가: researcher");
  await page.getByRole("button", { name: "보내기", exact: true }).click();
  await expect(requested).toHaveCount(2);
  await openRequest();
  await page.getByRole("link", { name: /원래 화면에서 자세히 보기/ }).click();
  await expect(page).toHaveURL(/\/approvals\/[0-9a-f-]{36}$/);
  await expect(target).toContainText("AGENTS.md ← harness/roles/researcher");
  await decision.getByRole("button", { name: "승인" }).click();
  await expect(decision).toContainText("승인됨");
  await expect(decision).toContainText("작업자가 팀에 더해졌습니다");
  await readUntil(
    owner,
    "WEB_WORKER_STATE",
    workerCount,
    (count) => count === 3
  );

  await page.goto(`/orgs/${org.id}/settings`);
  await expect(policy(page)).toBeChecked();
  await policy(other).uncheck();
  await expect(policy(other)).not.toBeChecked();
  await expect(policy(page)).not.toBeChecked();
});
