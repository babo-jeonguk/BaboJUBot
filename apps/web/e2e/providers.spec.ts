import { isDeepStrictEqual } from "node:util";
import {
  agentDetailSchema,
  providerSettingsSchema,
} from "@babojubot/contracts";
import { expect, type Page } from "@playwright/test";
import { settledBoxes } from "./support/layout.ts";
import { openWithLiveEvents } from "./support/live-events.ts";
import {
  createdOnScreen,
  goalInput,
  messageAnswered,
  readState,
  firstRunCompleted,
  toldLead,
} from "./support/organization.ts";
import { answered, fulfillFailure } from "./support/replies.ts";
import { test } from "./support/shared-settings.ts";

// E2E 서버는 가짜 프로바이더 연결 둘(`fake`, `fake-2`)을 띄운다(global-setup.ts `BABOJUBOT_FAKE_PROVIDERS`).
// 같은 서버를 쓰는 다른 spec이 영향받지 않도록 전역 설정은 테스트가 끝나면(실패해도) 시작 전 값으로 되돌린다(support/shared-settings.ts).

const providers = (p: Page) => p.getByRole("region", { name: "프로바이더" });
const select = (p: Page, name: string) =>
  providers(p).getByRole("combobox", { name, exact: true });

test("the owner sets the Lead and worker defaults and each connection's run cap, and another tab follows without a reload", async ({
  page,
  context,
  owner,
}) => {
  await openWithLiveEvents(owner, page, "/settings");
  const other = await context.newPage();
  await other.setViewportSize({ width: 390, height: 844 });
  await openWithLiveEvents(owner, other, "/settings");
  const save = providers(page).getByRole("button", { name: "저장" });

  await expect(select(page, "Lead 기본 프로바이더")).toHaveValue("fake");
  await expect(
    select(page, "Lead 기본 모델").locator("option").first()
  ).toHaveText("기본 모델");
  await expect(select(page, "Lead 기본 모델")).toHaveValue("");
  await expect(save).toBeDisabled();

  await select(page, "작업자 기본 모델").selectOption({ label: "맥스" });
  await expect(select(page, "작업자 기본 모델")).toHaveValue("fake-max");
  await select(page, "작업자 기본 프로바이더").selectOption({
    label: "가짜 프로바이더 2",
  });
  await expect(select(page, "작업자 기본 모델")).toHaveValue("");
  await select(page, "작업자 기본 모델").selectOption({ label: "미니" });
  await expect(save).toBeEnabled();

  let failed = false;
  await page.route("**/api/providers/defaults", (route) => {
    if (failed) return route.continue();
    failed = true;
    return fulfillFailure(route, 500, "internal");
  });
  await save.click();
  await expect(providers(page).getByRole("alert")).toContainText(
    "저장하지 못했습니다"
  );
  await expect(select(page, "작업자 기본 프로바이더")).toHaveValue("fake-2");
  await expect(select(page, "작업자 기본 모델")).toHaveValue("fake-2-mini");
  await expect(select(other, "작업자 기본 프로바이더")).toHaveValue("fake");

  await save.click();
  await expect(save).toBeDisabled();
  await expect(select(other, "작업자 기본 프로바이더")).toHaveValue("fake-2");
  await expect(select(other, "작업자 기본 모델")).toHaveValue("fake-2-mini");

  const cap = (p: Page) =>
    providers(p).getByRole("group", { name: "가짜 프로바이더 동시 실행 상한" });
  const value = (p: Page) =>
    cap(p).getByRole("textbox", { name: "가짜 프로바이더 동시 실행 상한" });
  const fewer = (p: Page) => cap(p).getByRole("button", { name: /줄이기$/ });
  const more = (p: Page) => cap(p).getByRole("button", { name: /늘리기$/ });
  await expect(value(page)).toHaveValue("2");
  await fewer(page).click();
  await expect(value(page)).toHaveValue("1");
  await fewer(page).click();
  await expect(value(page)).toHaveValue("무제한");
  await expect(fewer(page)).toBeDisabled();
  await expect(value(other)).toHaveValue("무제한");
  await more(page).click();
  await expect(value(page)).toHaveValue("1");
  // 다른 탭이 이 변경을 받은 뒤에 그 칸에 쓴다. 입력 중에 갱신이 오면 칸이 서버 값으로 다시 그려져 선택이 풀리고, 넣은
  // 글이 그 뒤에 붙는다(Windows CI에서 "5" 대신 "15").
  await expect(value(other)).toHaveValue("1");
  await value(other).fill("5");
  await value(other).press("Enter");
  await expect(value(page)).toHaveValue("5");
  await value(other).fill("다섯");
  await value(other).press("Enter");
  await expect(value(other)).toHaveValue("5");
  await expect(
    providers(page)
      .getByRole("group", { name: "가짜 프로바이더 2 동시 실행 상한" })
      .getByRole("textbox")
  ).toHaveValue("2");
});

test("the owner picks the Lead's provider when creating an organization and later changes it for the next run", async ({
  page,
  request,
  sharedSettings,
  owner,
}) => {
  await answered(
    request.put("/api/providers/defaults", {
      data: {
        leadDefault: { provider: "fake-2", model: "fake-2-max" },
        workerDefault: { provider: "fake", model: null },
      },
    }),
    200,
    providerSettingsSchema
  );
  await openWithLiveEvents(owner, page, "/");
  const rail = page.getByRole("navigation", { name: "연구 조직" });
  await rail.getByRole("button", { name: "새 연구 조직" }).click();
  const dialog = page.getByRole("dialog", { name: "새 연구 조직" });
  const leadProvider = dialog.getByRole("combobox", {
    name: "Lead 프로바이더",
  });
  const leadModel = dialog.getByRole("combobox", { name: "Lead 모델" });

  await expect(leadProvider).toHaveValue("fake-2");
  await expect(leadModel).toHaveValue("fake-2-max");
  await dialog.getByLabel("조직 이름").fill("프로바이더 E2E 조직");
  await dialog.getByLabel("연구 목표").fill(goalInput.goal);
  await leadProvider.selectOption({ label: "가짜 프로바이더" });
  await expect(leadModel).toHaveValue("");

  await dialog.getByRole("button", { name: "닫기" }).click();
  await expect(dialog).toBeHidden();
  await rail.getByRole("button", { name: "새 연구 조직" }).click();
  await expect(dialog.getByLabel("조직 이름")).toHaveValue(
    "프로바이더 E2E 조직"
  );
  await expect(leadProvider).toHaveValue("fake");
  await leadModel.selectOption({ label: "맥스" });

  // 좁은 화면에서는 아래에 붙은 시트다.
  await page.setViewportSize({ width: 390, height: 844 });
  await settledBoxes({
    shown: [{ at: dialog, count: 1 }],
    of: [dialog],
    holds: ([{ x, y, width, height }]) =>
      isDeepStrictEqual([x, width, y + height].map(Math.round), [0, 390, 844]),
  });
  await page.setViewportSize({ width: 1280, height: 720 });

  const { id: orgId, agents } = await createdOnScreen(owner, page, () =>
    dialog.getByRole("button", { name: "만들기" }).click()
  );
  await expect(page).toHaveURL(`/orgs/${orgId}/chat`);
  const leadId = agents.find((a) => a.role === "lead")!.id;

  await firstRunCompleted(owner, request, orgId);
  await openWithLiveEvents(owner, page, `/orgs/${orgId}/agents/${leadId}`);
  const recent = page.getByRole("region", { name: "최근 실행 시도" });
  await expect(recent.getByRole("listitem")).toHaveCount(1);
  await expect(recent.getByRole("listitem").first()).toContainText(
    "가짜 프로바이더 · 맥스"
  );
  await expect(select(page, "프로바이더")).toHaveValue("fake");
  await expect(select(page, "모델")).toHaveValue("fake-max");

  const save = providers(page).getByRole("button", { name: /^저장/ });
  const alert = providers(page).getByRole("alert");
  const stored = async () => {
    const agent = await readState(
      request,
      `/api/organizations/${orgId}/agents/${leadId}`,
      agentDetailSchema
    );
    return { provider: agent.provider, model: agent.model };
  };
  await expect(save).toBeDisabled();
  await select(page, "프로바이더").selectOption({ label: "가짜 프로바이더 2" });
  await expect(select(page, "모델")).toHaveValue("");

  const providerPath = `**/api/organizations/${orgId}/agents/${leadId}/provider`;
  await page.route(
    providerPath,
    (route) =>
      route.request().method() === "PUT"
        ? fulfillFailure(route, 500, "internal")
        : route.fallback(),
    { times: 1 }
  );
  await save.click();
  await expect(alert).toContainText("저장하지 못했습니다");
  await expect(save).toHaveText("저장");
  await expect(save).toBeEnabled();
  await expect(select(page, "프로바이더")).toHaveValue("fake-2");
  expect(await stored()).toEqual({ provider: "fake", model: "fake-max" });

  const held = await sharedSettings.holdWrite(page, providerPath);
  await save.click();
  await held.arrived();
  await expect(save).toHaveText("저장하는 중…");
  await expect(save).toBeDisabled();
  expect(await stored()).toEqual({ provider: "fake", model: "fake-max" });

  // 서버가 새 값을 저장했다고 답하고 화면이 그 값을 받아들인 뒤에 다음 실행 시도를 시작한다.
  const saved = await held.release();
  expect(await answered(saved, 200, agentDetailSchema)).toMatchObject({
    provider: "fake-2",
    model: null,
  });
  await expect(save).toHaveText("저장");
  await expect(save).toBeDisabled();
  await expect(alert).toHaveCount(0);
  await expect(select(page, "프로바이더")).toHaveValue("fake-2");
  const sent = await toldLead(request, orgId, "다음 실행 시도");
  await messageAnswered(owner, request, orgId, sent);
  await expect(recent.getByRole("listitem")).toHaveCount(2);
  await expect(recent.getByRole("listitem").first()).toContainText(
    "가짜 프로바이더 2 · 기본 모델"
  );
  await expect(recent.getByRole("listitem").last()).toContainText(
    "가짜 프로바이더 · 맥스"
  );
});

test("the owner turns isolated runs on and off with one switch that saves at once, and another tab follows", async ({
  page,
  context,
  owner,
}) => {
  await openWithLiveEvents(owner, page, "/settings");
  const other = await context.newPage();
  await other.setViewportSize({ width: 390, height: 844 });
  await openWithLiveEvents(owner, other, "/settings");
  const isolation = (p: Page) =>
    providers(p).getByRole("switch", { name: "격리 실행" });

  await expect(isolation(page)).not.toBeChecked();
  const row = (p: Page) =>
    providers(p)
      .getByRole("listitem")
      .filter({ has: p.getByRole("switch", { name: "격리 실행" }) });
  await expect(row(page)).toHaveText("격리 실행");

  await isolation(page).click();
  await expect(isolation(page)).toBeChecked();
  await expect(isolation(other)).toBeChecked();
  // 바꾼 화면에만 무엇이 달라지는지 알린다.
  const notice =
    "설정을 저장했습니다. 이미 실행 환경을 정한 작업은 그대로 진행하고 다음 작업부터 새 환경을 씁니다. 환경을 바꾸면 프로그램 대화는 새로 시작할 수 있습니다. 조직 기록과 연구 파일은 그대로입니다.";
  await expect(row(page).getByRole("status").getByText(notice)).toBeVisible();
  await expect(row(other)).toHaveText("격리 실행");

  await isolation(other).focus();
  await other.keyboard.press("Space");
  await expect(isolation(other)).not.toBeChecked();
  await expect(isolation(page)).not.toBeChecked();

  await page.route("**/api/providers/isolation", (route) =>
    fulfillFailure(route, 500, "internal")
  );
  await isolation(page).click();
  await expect(providers(page).getByRole("alert")).toContainText(
    "저장하지 못했습니다"
  );
  await expect(row(page).getByText(notice)).toHaveCount(0);
  await expect(isolation(page)).not.toBeChecked();
  await expect(isolation(other)).not.toBeChecked();
});
