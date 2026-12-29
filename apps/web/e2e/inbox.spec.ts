import { basename } from "node:path/posix";
import { present } from "@babojubot/contracts/testing";
import {
  inboxItemStateSchema,
  inboxSchema,
  organizationDetailSchema,
  runSummaryListSchema,
  updateInboxItemInputSchema,
} from "@babojubot/contracts";
import { expect, type Locator } from "@playwright/test";
import {
  approved,
  createdOrganization,
  createSettledOrganization,
  inboxOrganizationItems,
  organizationState,
  readState,
  firstApprovalId,
  toldLead,
} from "./support/organization.ts";
import { effectsRan } from "./support/focus.ts";
import { cutOffFromEvents, openWithLiveEvents } from "./support/live-events.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";
import { otherPage } from "./support/other-page.ts";
import { test } from "./support/owner.ts";
import { answered, fulfillFailure, fulfillJson } from "./support/replies.ts";
import { routeWork } from "./support/route-work.ts";

/** 행 앞 선택 단추의 체크박스 모양. 선택 중이 아니면 조직 아바타가 보이고 이 모양은 숨는다. */
const boxOf = (row: Locator) => row.getByRole("checkbox").getByText("✓");

test("the owner sorts failed runs and approval requests in the Inbox panel by attention, unread and archive, and another tab follows", async ({
  page,
  browser,
  owner,
}) => {
  const name = "Inbox E2E 조직";
  const org = await createdOrganization(owner, page.request, { name });
  const say = (body: string) => toldLead(page.request, org.id, body);

  await openWithLiveEvents(owner, page, `/orgs/${org.id}`);
  const card = page.getByRole("navigation", { name: "조직 화면" });
  await expect(
    card.getByRole("button", { name: /이 조직의 Inbox 열기 · 주의 필요 1개/ })
  ).toBeVisible();

  await say("실패 연습");
  const openForOrg = card.getByRole("button", {
    name: /이 조직의 Inbox 열기 · 주의 필요 2개/,
  });
  await expect(openForOrg).toBeVisible();
  await openForOrg.click();
  const panel = page.getByRole("complementary", { name: "Inbox" });
  await expect(
    panel.getByRole("button", { name: "현재 조직" })
  ).toHaveAttribute("aria-pressed", "true");
  const attention = panel.getByRole("list", { name: "주의 필요" });
  const failure = attention.getByRole("listitem").filter({
    hasText: "실행 시도 실패",
  });
  await expect(failure).toContainText(name);
  await expect(failure).toContainText("사용자가 부탁한 실패 연습입니다");
  await expect(failure).toContainText("읽지 않음");
  await expect(failure.getByRole("button", { name: /읽/ })).toHaveCount(0);
  await expect(
    panel.getByRole("button", { name: "주의 필요 2" })
  ).toBeVisible();

  const request = attention
    .getByRole("listitem")
    .filter({ hasText: "초기 연구 승인 요청" });
  await expect(request).toBeVisible();
  const selection = panel.getByRole("group", { name: "선택한 항목" });
  await expect(selection).toHaveCount(0);
  await expect(boxOf(failure)).toBeHidden();
  await expect(boxOf(request)).toBeHidden();
  await request
    .getByRole("checkbox", { name: `초기 연구 승인 요청 · ${name} 선택` })
    .click();
  await expect(request.getByRole("checkbox")).toBeChecked();
  await expect(selection).toContainText("1개 선택");
  await expect(boxOf(failure)).toBeVisible();
  await expect(failure.getByRole("checkbox")).not.toBeChecked();
  await request.getByRole("checkbox").click();
  await expect(selection).toHaveCount(0);
  await expect(boxOf(failure)).toBeHidden();
  await request.getByRole("checkbox").focus();
  await page.keyboard.press("Space");
  await expect(request.getByRole("checkbox")).toBeChecked();
  await expect(selection).toContainText("1개 선택");
  await selection.getByRole("button", { name: "모두 읽음" }).click();
  await expect(selection).toHaveCount(0);
  await expect(request).not.toContainText("읽지 않음");
  await expect(request.getByRole("button", { name: "읽지 않음" })).toHaveCount(
    0
  );
  await expect(request).toBeVisible();
  await expect(request.getByRole("button", { name: "보관" })).toHaveCount(0);
  await expect(failure.getByRole("button", { name: "보관" })).toBeVisible();
  await expect(
    panel.getByRole("group", { name: "필터" }).getByRole("button")
  ).toHaveText([/^주의 필요/, /^전체/, /^읽지 않음/, /^보관됨/]);
  await expect(failure).toContainText("읽지 않음");

  const other = await otherPage(owner, browser);
  await openWithLiveEvents(owner, other, `/orgs/${org.id}`);
  await other
    .getByRole("navigation", { name: "조직 화면" })
    .getByRole("button", { name: /이 조직의 Inbox 열기/ })
    .click();
  const otherPanel = other.getByRole("complementary", { name: "Inbox" });
  await expect(
    otherPanel.getByRole("button", { name: "보관됨 0" })
  ).toBeVisible();

  await failure.getByRole("checkbox").check();
  await selection.getByRole("button", { name: "모두 읽음" }).click();
  await expect(failure).toHaveCount(0);
  await expect(
    panel.getByRole("button", { name: "읽지 않음 0" })
  ).toBeVisible();
  await panel.getByRole("button", { name: /^전체 \d/ }).click();
  const all = panel.getByRole("list", { name: "전체" });
  const readFailure = all
    .getByRole("listitem")
    .filter({ hasText: "실행 시도 실패" });
  await expect(
    readFailure.getByRole("button", { name: "읽지 않음" })
  ).toBeVisible();
  await readFailure.getByRole("button", { name: "보관" }).click();
  await expect(readFailure).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "보관됨 1" })).toBeVisible();
  await expect(
    otherPanel.getByRole("button", { name: "보관됨 1" })
  ).toBeVisible();

  await panel.getByRole("button", { name: "보관됨 1" }).click();
  const archived = panel
    .getByRole("list", { name: "보관됨" })
    .getByRole("listitem")
    .filter({ hasText: "실행 시도 실패" });
  await expect(archived).toContainText("보관됨");
  // Playwright 기본 창 폭(1280px)에서는 Inbox 상세로 가도 패널이 그대로 붙어 있다.
  await archived.getByRole("link").click();
  await expect(page).toHaveURL(
    new RegExp(`/inbox/${org.id}/run_failure/[0-9a-f-]{36}$`)
  );
  await expect(panel).toBeVisible();
  await expect(archived.getByRole("link")).toHaveAttribute(
    "aria-current",
    "page"
  );
  await expect(panel.getByRole("button", { name: "현재 조직" })).toBeEnabled();
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { level: 1 })).toHaveText(
    "실행 시도 실패"
  );
  await expect(main.getByRole("region", { name: "실패 사유" })).toContainText(
    "사용자가 부탁한 실패 연습입니다"
  );
  await expect(main.getByRole("region", { name: "결정" })).toHaveCount(0);
  await main.getByRole("button", { name: "보관 해제" }).click();
  await expect(panel.getByRole("button", { name: "보관됨 0" })).toBeVisible();
  await main.getByRole("link", { name: /실행 기록 보기/ }).click();
  await expect(page).toHaveURL(
    new RegExp(`/orgs/${org.id}/runs/[0-9a-f-]{36}$`)
  );

  // 읽음·보관 같은 Inbox 정리는 승인 요청의 결정이나 조직 단계를 바꾸지 않는다.
  const detail = await readState(
    page.request,
    `/api/organizations/${org.id}`,
    organizationDetailSchema
  );
  expect(detail.stage).toBe("awaiting_approval");
});

test("on a phone the top bar opens the Inbox as a drawer that closes when an item is picked", async ({
  page,
  owner,
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  const name = "Inbox 모바일 조직";
  const org = await createSettledOrganization(owner, page, name);
  await toldLead(page.request, org.id, "실패 연습");
  await openWithLiveEvents(owner, page, "/");

  await page
    .getByRole("main")
    .getByRole("button", { name: /^Inbox · 주의 필요/ })
    .click();
  const drawer = page.getByRole("dialog", { name: "Inbox" });
  const attention = drawer.getByRole("list", { name: "주의 필요" });
  const item = inboxOrganizationItems(attention, org.id).filter({
    hasText: "실행 시도 실패",
  });
  await expect(item).toBeVisible();
  await expect(item).toContainText(name);
  await item.getByRole("link").click();
  await expect(drawer).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/inbox/${org.id}/run_failure/`));
  await expectNoHorizontalOverflow(page, [
    { at: page.getByRole("region", { name: "실패 사유" }), count: 1 },
  ]);
});

test("the Inbox detail summarizes an item without marking it read, keeps a decided item's address, and reports missing items", async ({
  page,
  owner,
}) => {
  const name = "Inbox 상세 조직";
  const org = await createSettledOrganization(owner, page, name, {
    goal: "Inbox 상세 확인",
    completionCriteria: "요약에서 결정한다",
  });
  const say = (body: string) => toldLead(page.request, org.id, body);
  await openWithLiveEvents(owner, page, "/");
  await say("실패 연습");
  await page
    .getByRole("navigation", { name: "연구 조직" })
    .getByRole("button", { name: /^Inbox · 주의 필요/ })
    .click();
  const panel = page.getByRole("complementary", { name: "Inbox" });
  const attention = panel.getByRole("list", { name: "주의 필요" });
  const failure = inboxOrganizationItems(attention, org.id).filter({
    hasText: "실행 시도 실패",
  });
  const request = inboxOrganizationItems(attention, org.id).filter({
    hasText: "초기 연구 승인 요청",
  });
  await expect(request).toBeVisible();
  await expect(request).toContainText(name);
  // 실패 항목은 승인 요청 뒤의 다음 실행 시도가 끝나야 생긴다.
  await expect(failure).toBeVisible();
  await expect(failure).toContainText(name);

  await failure.getByRole("link").click();
  const main = page.getByRole("main");
  await expect(main.getByRole("region", { name: "실패 사유" })).toBeVisible();
  await expect(failure).toHaveCount(0);
  const failureWrites: (boolean | undefined)[] = [];
  page.on("request", (sent) => {
    if (
      sent.method() === "PUT" &&
      sent.url().includes(`/api/organizations/${org.id}/inbox/run_failure/`)
    )
      failureWrites.push(
        updateInboxItemInputSchema.parse(sent.postDataJSON()).read
      );
  });
  await main.getByRole("button", { name: "읽지 않음" }).click();
  await expect(failure).toContainText("읽지 않음");
  const failureRead = async () =>
    (await readState(page.request, "/api/inbox", inboxSchema)).find(
      (i) => i.kind === "run_failure" && i.run.organizationId === org.id
    )?.read;
  await expect(main.getByRole("button", { name: "읽지 않음" })).toHaveCount(0);

  const selection = panel.getByRole("group", { name: "선택한 항목" });
  await failure.getByRole("checkbox").check();
  await request.getByRole("checkbox").check();
  await expect(selection).toContainText("2개 선택");
  await selection.getByRole("button", { name: "모두 읽음" }).click();
  await expect(failure).toHaveCount(0);
  // 열린 상세가 읽지 않음으로 되돌린 뒤 다시 읽음 요청을 보냈다면, 그 요청은 화면이 다음 입력(체크)을 처리하기 전에
  // 나가므로 "모두 읽음"의 요청보다 앞에 남는다.
  expect(failureWrites).toEqual([false, true]);
  await expect(request).not.toContainText("읽지 않음");
  await expect(request.getByRole("button", { name: "읽지 않음" })).toHaveCount(
    0
  );
  expect(await failureRead()).toBe(true);

  const otherName = "Inbox 상세 다른 조직";
  const other = await createdOrganization(owner, page.request, {
    name: otherName,
    goal: "다른 조직 확인",
    completionCriteria: "사유가 섞이지 않는다",
  });
  const otherRequest = inboxOrganizationItems(attention, other.id).filter({
    hasText: "초기 연구 승인 요청",
  });
  await expect(otherRequest).toBeVisible();
  await expect(otherRequest).toContainText(otherName);
  await request.getByRole("link").click();
  await expect(page).toHaveURL(
    new RegExp(`/inbox/${org.id}/approval/[0-9a-f-]{36}$`)
  );
  const decidedUrl = page.url();
  const decision = main.getByRole("region", { name: "결정" });
  const note = decision.getByLabel(/결정 사유/);
  await note.fill("목표를 더 좁혀 주세요");
  await otherRequest.getByRole("link").click();
  await expect(page).toHaveURL(
    new RegExp(`/inbox/${other.id}/approval/[0-9a-f-]{36}$`)
  );
  await expect(
    main.getByRole("region", { name: "연구 목표와 완료 기준" })
  ).toContainText("다른 조직 확인");
  await expect(note).toHaveValue("");
  await expect(decision.getByRole("button", { name: "반려" })).toBeDisabled();

  await request.getByRole("link").click();
  await expect(page).toHaveURL(decidedUrl);
  await expect(
    main.getByRole("region", { name: "연구 목표와 완료 기준" })
  ).toContainText("Inbox 상세 확인");
  await expect(note).toHaveValue("");
  await expect(decision.getByRole("button", { name: "반려" })).toBeDisabled();
  await note.fill("목표를 더 좁혀 주세요");
  await decision.getByRole("button", { name: "반려" }).click();
  await expect(decision).toContainText("반려됨");
  await expect(decision).toContainText("목표를 더 좁혀 주세요");
  await expect(decision.getByRole("button")).toHaveCount(0);
  // Lead가 다시 낸 요청은 새 항목이므로 결정한 요청은 주소로 찾는다.
  const decidedLink = `a[href="${new URL(decidedUrl).pathname}"]`;
  await expect(attention.locator(decidedLink)).toHaveCount(0);
  await panel.getByRole("button", { name: /^전체 \d/ }).click();
  const decidedItem = panel
    .getByRole("list", { name: "전체" })
    .getByRole("listitem")
    .filter({ has: page.locator(decidedLink) });
  await expect(decidedItem).toContainText("반려됨");
  await expect(decidedItem).not.toContainText("주의 필요");
  await main
    .getByRole("group", { name: "알림 정리" })
    .getByRole("button", { name: "보관" })
    .click();
  await expect(decidedItem).toHaveCount(0);
  // 보관한 항목의 상세가 열린 채이면 주소가 이미 같아 다시 열기를 확인하지 못한다. 다른 화면에서 다시 연다.
  await page.goto("/inbox");
  await expect(page).not.toHaveURL(decidedUrl);
  await panel.getByRole("button", { name: /^보관됨 \d/ }).click();
  const archivedDecided = panel
    .getByRole("list", { name: "보관됨" })
    .getByRole("listitem")
    .filter({ has: page.locator(decidedLink) });
  await expect(archivedDecided).toContainText("반려됨");
  await archivedDecided.getByRole("link").click();
  await expect(page).toHaveURL(decidedUrl);
  await expect(main.getByRole("region", { name: "결정" })).toContainText(
    "반려됨"
  );

  await page.goto(decidedUrl);
  await expect(main.getByRole("region", { name: "결정" })).toContainText(
    "반려됨"
  );

  await page.goto(`/inbox/${org.id}/approval/${crypto.randomUUID()}`);
  await expect(main.getByText("찾을 수 없는 승인 요청")).toBeVisible();
  const approvalId = new URL(decidedUrl).pathname.split("/").pop();
  await page.goto(`/inbox/${other.id}/approval/${approvalId}`);
  await expect(main.getByText("찾을 수 없는 승인 요청")).toBeVisible();
  const orgRuns = await readState(
    page.request,
    `/api/organizations/${org.id}/runs`,
    runSummaryListSchema
  );
  const completed = present(
    orgRuns.find((r) => r.status === "completed"),
    "a completed run"
  );
  await page.goto(`/inbox/${org.id}/run_failure/${completed.id}`);
  await expect(main.getByText("찾을 수 없는 실패한 실행 시도")).toBeVisible();
  await page.goto(`/inbox/${org.id}/unknown/${crypto.randomUUID()}`);
  await expect(main.getByText("찾을 수 없는 Inbox 항목")).toBeVisible();
});

/** 목록의 실패 항목이 여는 실행의 ID. 항목이 보인 뒤에 부른다: 주소는 항목을 그릴 때 정해진다. */
const openedRunId = async (failure: Locator) =>
  basename(
    present(
      await failure.getByRole("link").getAttribute("href"),
      "the address of the failed run"
    )
  );

test("when marking an opened item read fails, the Inbox detail says so and retries on request", async ({
  page,
  owner,
}) => {
  const name = "Inbox 읽음 실패 조직";
  const org = await createSettledOrganization(owner, page, name);
  await toldLead(page.request, org.id, "실패 연습");
  await openWithLiveEvents(owner, page, `/orgs/${org.id}`);
  await page
    .getByRole("navigation", { name: "조직 화면" })
    .getByRole("button", { name: /이 조직의 Inbox 열기/ })
    .click();
  const panel = page.getByRole("complementary", { name: "Inbox" });
  const failure = panel
    .getByRole("list", { name: "주의 필요" })
    .getByRole("listitem")
    .filter({ hasText: "실행 시도 실패" });
  await expect(failure).toBeVisible();

  const failurePath = `/api/organizations/${org.id}/inbox/run_failure/${await openedRunId(failure)}`;
  const isFailure = (url: URL) => url.pathname === failurePath;
  await page.route(isFailure, (route) =>
    route.request().method() === "PUT"
      ? fulfillFailure(route, 500, "internal")
      : route.fallback()
  );
  await failure.getByRole("link").click();
  const main = page.getByRole("main");
  const alert = main.getByRole("alert");
  await expect(alert).toContainText("읽음으로 표시하지 못했습니다");
  await expect(failure).toContainText("읽지 않음");

  await page.unroute(isFailure);
  await alert.getByRole("button", { name: "다시 시도" }).click();
  await expect(failure).toHaveCount(0);
  await expect(alert).toHaveCount(0);
});

test("when the read-on-open reply is lost after the server marked the item read, the Inbox detail does not claim it failed", async ({
  page,
  owner,
}) => {
  const name = "Inbox 읽음 응답 유실 조직";
  const org = await createSettledOrganization(owner, page, name);
  await toldLead(page.request, org.id, "실패 연습");
  await organizationState(
    owner,
    "WEB_RUN_STATE",
    { request: page.request, organizationId: org.id },
    (get) => get("/runs", runSummaryListSchema),
    (runs) => runs.some(({ status }) => status === "failed")
  );
  await cutOffFromEvents(page);
  await page.goto(`/orgs/${org.id}`);
  await page
    .getByRole("navigation", { name: "조직 화면" })
    .getByRole("button", { name: /이 조직의 Inbox 열기/ })
    .click();
  const panel = page.getByRole("complementary", { name: "Inbox" });
  const failure = panel
    .getByRole("list", { name: "주의 필요" })
    .getByRole("listitem")
    .filter({ hasText: "실행 시도 실패" });
  await expect(failure).toBeVisible();

  // 답을 잃기 전의 조회에는 읽기 전 목록을 준다. 그래서 항목이 목록에서 빠지면 답을 잃은 뒤에 다시 부른 것이다.
  const unread = await readState(page.request, "/api/inbox", inboxSchema);
  let lost = false;
  await page.route("**/api/inbox", (route) =>
    lost ? route.fallback() : fulfillJson(route, inboxSchema, unread)
  );
  const failurePath = `/api/organizations/${org.id}/inbox/run_failure/${await openedRunId(failure)}`;
  await page.route(
    (url) => url.pathname === failurePath,
    routeWork(owner, page, "the lost read reply").handler(async (route) => {
      if (route.request().method() !== "PUT" || lost) return route.fallback();
      const response = await route.fetch();
      await answered(response, 200, inboxItemStateSchema);
      lost = true;
      await route.abort("failed");
    })
  );
  await failure.getByRole("link").click();
  const main = page.getByRole("main");
  const organize = main.getByRole("group", { name: "알림 정리" });

  await expect(failure).toHaveCount(0);
  await expect(
    organize.getByRole("button", { name: "읽지 않음" })
  ).toBeVisible();
  await effectsRan(page);
  await expect(main.getByRole("alert")).toHaveCount(0);

  // 주의 필요의 둘은 생성 뒤 가짜 Lead가 낸 초기 연구 승인 요청과 되돌린 실패다.
  await organize.getByRole("button", { name: "읽지 않음" }).click();
  await expect(
    panel.getByRole("list", { name: "주의 필요" }).getByRole("listitem")
  ).toHaveCount(2);
  await expect(main.getByRole("alert")).toHaveCount(0);
});

test("deciding from the Inbox detail after another surface decided first shows the recorded decision", async ({
  page,
  owner,
}) => {
  const org = await createdOrganization(owner, page.request, {
    name: "Inbox 상세 경합 조직",
  });
  const approvalId = await firstApprovalId(owner, page.request, org.id);
  const inbox = await readState(page.request, "/api/inbox", inboxSchema);
  expect(
    inbox.map((i) => (i.kind === "approval" ? i.approval : undefined))
  ).toContainEqual(
    expect.objectContaining({ id: approvalId, organizationId: org.id })
  );

  // 이 탭은 다른 곳의 결정을 모른 채 결정 폼을 보고 있다.
  await cutOffFromEvents(page);
  await page.goto(`/inbox/${org.id}/approval/${approvalId}`);
  const decision = page.getByRole("region", { name: "결정" });
  await expect(decision.getByRole("button", { name: "승인" })).toBeEnabled();
  await approved(page.request, org.id, approvalId);

  await decision.getByLabel(/결정 사유/).fill("늦게 보낸 반려");
  await decision.getByRole("button", { name: "반려" }).click();
  await expect(decision).toContainText("승인됨");
  await expect(decision).not.toContainText("늦게 보낸 반려");
  await expect(decision.getByRole("button")).toHaveCount(0);
  await effectsRan(page);
  await expect(page.locator("body")).toBeFocused();
});

test("global settings shows the provider settings and the places for environment templates, secrets and messaging apps", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "연구 조직" })
    .getByRole("link", { name: "전역 설정" })
    .click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByRole("heading", { name: "전역 설정" })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "프로바이더" })
  ).not.toContainText("준비 중");
  for (const region of ["연구 환경 템플릿", "비밀값", "메시지 앱 연결"])
    await expect(page.getByRole("region", { name: region })).toContainText(
      "준비 중"
    );
  await expect(
    page.getByRole("region", { name: "메시지 앱 연결" })
  ).toContainText("가짜 채널");
});
