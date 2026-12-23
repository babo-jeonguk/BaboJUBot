import { expect } from "@playwright/test";
import {
  goalInput,
  inboxOrganizationItems,
  inboxOrganizationLinks,
  firstApprovalId,
  readState,
} from "./support/organization.ts";
import { openWithLiveEvents } from "./support/live-events.ts";
import { readUntil } from "@babojubot/process/test-support";
import { test } from "./support/owner.ts";

test("the owner reviews a submitted result from the Inbox, requests changes, and finally completes the research", async ({
  page,
  browser,
  owner,
}) => {
  const name = "결과 검토 E2E 조직";
  const created = await page.request.post("/api/organizations", {
    data: { name, ...goalInput },
  });
  const org = (await created.json()) as { id: string };
  const api = (path: string) => `/api/organizations/${org.id}${path}`;
  const approvalId = await firstApprovalId(owner, page.request, org.id);
  await page.request.post(api(`/approvals/${approvalId}/decision`), {
    data: { decision: "approve" },
  });
  await readUntil(
    owner,
    "WEB_TASK_STATE",
    () => readState<{ status: string }[]>(page.request, api("/tasks")),
    (tasks) => tasks.filter((t) => t.status === "completed").length === 2
  );

  await openWithLiveEvents(owner, page, "/inbox");
  await page.request.post(api("/messages"), {
    data: { body: "결과 제출 부탁해요" },
  });
  const attention = page.getByRole("list", { name: "주의 필요" });
  const item = inboxOrganizationLinks(attention, org.id);
  await expect(item).toContainText("결과 제출");
  await expect(item).toContainText(name);
  await item.click();
  await expect(page).toHaveURL(
    /\/inbox\/[0-9a-f-]{36}\/result_submission\/[0-9a-f-]{36}$/
  );
  await page.getByRole("link", { name: /원래 화면에서 자세히 보기/ }).click();
  await expect(page).toHaveURL(
    /\/orgs\/[0-9a-f-]{36}\/results\/[0-9a-f-]{36}$/
  );
  const firstUrl = page.url();

  const main = page.getByRole("main");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("결과 제출");
  await expect(main).toContainText("검토 대기");
  await expect(page.getByTestId("result-summary")).toContainText(
    "연구 문제 정리 1"
  );
  await expect(page.getByRole("region", { name: "완료 기준" })).toContainText(
    "유형 목록"
  );
  const evidence = page.getByRole("region", { name: "근거 산출물 2개" });
  await expect(evidence.getByRole("link")).toHaveCount(2);
  await evidence.getByRole("link", { name: /연구 문제 정리 1 메모/ }).click();
  await expect(page).toHaveURL(/\/artifacts\/[0-9a-f-]{36}$/);
  await expect(
    page
      .getByTestId("artifact-content")
      .getByRole("heading", { name: "연구 문제 정리 1 메모" })
  ).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(firstUrl);

  const decision = page.getByRole("region", { name: "결정" });
  const requestChanges = decision.getByRole("button", { name: "수정 요청" });
  await expect(requestChanges).toBeDisabled();
  await decision.getByLabel(/의견/).fill("한계도 적어 주세요");
  const submissionId = new URL(firstUrl).pathname.split("/").pop()!;
  await page.route(
    (url) => url.pathname === api(`/results/${submissionId}/decision`),
    (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 500, body: "{}" })
        : route.fallback()
  );
  await requestChanges.click();
  await expect(decision.getByRole("alert")).toContainText("보내지 못했습니다");
  await expect(decision.getByLabel(/의견/)).toHaveValue("한계도 적어 주세요");
  await page.unrouteAll({ behavior: "wait" });

  await requestChanges.click();
  await expect(decision).toContainText("수정 요청됨");
  await expect(decision).toContainText("의견: 한계도 적어 주세요");
  const next = main.getByRole("link", { name: "다시 제출된 결과 보기" });
  await expect(next).toBeVisible();
  await next.click();
  await expect(page).not.toHaveURL(firstUrl);
  await expect(main).toContainText("검토 대기");
  await expect(page.getByTestId("result-summary")).toContainText(
    "반영한 수정 의견: 한계도 적어 주세요"
  );
  await expect(
    main.getByRole("link", { name: "직전 제출 보기" })
  ).toBeVisible();
  const secondUrl = page.url();

  const leadRuns = await readState<{ id: string }[]>(
    page.request,
    api("/runs")
  );
  await page.goto(`/orgs/${org.id}/runs/${leadRuns[0]!.id}`);
  await expect(main).toContainText("결과 수정 요청");
  await expect(main).toContainText("한계도 적어 주세요");
  await page.goto(secondUrl);

  await page.setViewportSize({ width: 390, height: 844 });
  const complete = decision.getByRole("button", { name: "최종 완료" });
  await complete.scrollIntoViewIfNeeded();
  await expect(complete).toBeInViewport();
  await page.setViewportSize({ width: 1280, height: 800 });

  const other = await owner.acquire(
    () => browser.newPage(),
    (opened) => opened.close(),
    "the other page"
  );
  await other.goto(
    `/inbox/${org.id}/result_submission/${secondUrl.split("/").pop()}`
  );
  await expect(other.getByRole("region", { name: "결과 요약" })).toContainText(
    "반영한 수정 의견: 한계도 적어 주세요"
  );
  await expect(
    other.getByRole("region", { name: /근거 산출물 \d+개/ })
  ).toBeVisible();
  const otherDecision = other.getByRole("region", { name: "결정" });
  await otherDecision.getByRole("button", { name: "최종 완료" }).click();
  await otherDecision
    .getByRole("group", { name: "최종 완료할까요?" })
    .getByRole("button", { name: "최종 완료" })
    .click();
  await expect(otherDecision).toContainText("연구를 최종 완료했습니다");
  await expect(otherDecision).toBeFocused();
  await expect(decision).toContainText("최종 완료");
  await expect(decision.getByRole("button")).toHaveCount(0);
  await expect(main.getByText(/^지금 조직 단계 최종 완료$/)).toBeVisible();

  // 완료 뒤 메시지는 거절되어 저장되지 않고, 거절 응답이 그 처리의 끝이라 곧바로 센다.
  // 완료 뒤 깨우기가 실행 시도를 만들지 않는 것은 서버 시험(results.test.ts)이 처리 끝 뒤에 본다.
  const runCount = async () =>
    (await readState<unknown[]>(page.request, api("/runs"))).length;
  const before = await runCount();
  const late = await page.request.post(api("/messages"), {
    data: { body: "완료 뒤 메시지" },
  });
  expect(late.status()).toBe(409);
  expect(await late.json()).toEqual({
    error: { code: "organization_closed" },
  });
  expect(await runCount()).toBe(before);

  await page.goto(`/orgs/${org.id}/review`);
  const list = page.getByRole("list", { name: "결과 제출" });
  await expect(list.getByRole("link")).toHaveCount(2);
  await expect(list.getByRole("link").nth(0)).toContainText("최종 완료");
  await expect(list.getByRole("link").nth(1)).toContainText("수정 요청됨");
  await page.goto("/inbox");
  const panel = page.getByRole("complementary", { name: "Inbox" });
  // 목록을 받기 전에는 항목이 하나도 없어 아래 0개 확인이 그냥 통과한다. 개수가 보이면(받은 뒤) 확인한다.
  await expect(panel.getByRole("button", { name: /^전체 \d/ })).toBeVisible();
  await expect(inboxOrganizationLinks(attention, org.id)).toHaveCount(0);
  await panel.getByRole("button", { name: /^전체 \d/ }).click();
  const all = panel.getByRole("list", { name: "전체" });
  const kept = inboxOrganizationItems(all, org.id).filter({
    hasText: "결과 제출",
  });
  await expect(kept).toHaveCount(2);
  await expect(kept).toContainText([name, name]);
  await expect(kept.filter({ hasText: "최종 완료" })).toHaveCount(1);
  await expect(kept.filter({ hasText: "수정 요청됨" })).toHaveCount(1);
});

test("shows a missing result submission as not found", async ({ page }) => {
  const created = await page.request.post("/api/organizations", {
    data: { name: "없는 결과 조직", ...goalInput },
  });
  const org = (await created.json()) as { id: string };
  await page.goto(`/orgs/${org.id}/results/${crypto.randomUUID()}`);
  await expect(
    page.getByRole("main").getByText("찾을 수 없는 결과 제출")
  ).toBeVisible();
  await page.goto(`/orgs/${org.id}/review`);
  await expect(page.getByRole("main")).toContainText(
    "아직 제출된 결과가 없습니다"
  );
});
