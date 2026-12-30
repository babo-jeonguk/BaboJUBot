import { present } from "@babojubot/contracts/testing";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
// 실제 스크린 리더 낭독은 이 검사 범위 밖이다.
import {
  agentInstructionsSchema,
  inboxSchema,
  instructionCopySchema,
  overviewSchema,
  resultSubmissionSummaryListSchema,
} from "@babojubot/contracts";
import { expect, type Locator, type Page } from "@playwright/test";
import {
  approved,
  createdOrganization,
  firstApprovalId,
  inboxOrganizationLinks,
  messageAnswered,
  initialTasksCompleted,
  organizationState,
  readState,
  toldLead,
} from "./support/organization.ts";
import { openWithLiveEvents } from "./support/live-events.ts";
import { test } from "./support/owner.ts";
import { answered, fulfillJson } from "./support/replies.ts";
import { routeWork } from "./support/route-work.ts";

type Owner = Pick<TieredOwner, "step">;

const widths = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "mobile", width: 390, height: 844 },
] as const;

/** 같은 spec을 다시 돌려도 이름이 겹치지 않게 뒤에 짧은 표지를 붙인다. */
async function createOrganization(owner: Owner, page: Page, label: string) {
  const name = `${label} ${Math.random().toString(36).slice(2, 7)}`;
  return createdOrganization(owner, page.request, { name });
}

/** 이 화면의 id는 요소를 그릴 때 정해지고 바뀌지 않으므로, 있는 것을 확인한 뒤 한 번 읽어 기대값으로 쓴다. */
const idOf = async (locator: Locator) => {
  await expect(locator).toHaveAttribute("id", /.+/);
  return present(await locator.getAttribute("id"), `the id of ${locator}`);
};

for (const size of widths) {
  test.describe(`${size.name} ${size.width}px`, () => {
    test.use({ viewport: { width: size.width, height: size.height } });
    const mobile = size.width < 768;

    test("moving between screens focuses the new heading and names the screen and organization in the title, and live updates do not take a focused input's focus", async ({
      page,
      owner,
    }) => {
      const first = await createOrganization(
        owner,
        page,
        `셸 이동 ${size.name} 첫 조직`
      );
      const second = await createOrganization(
        owner,
        page,
        `셸 이동 ${size.name} 둘째 조직`
      );

      await openWithLiveEvents(owner, page, "/");
      const h1 = page.getByRole("heading", { level: 1 });
      await expect(h1).toHaveCount(1);
      await expect(h1).toHaveText("연구 조직 홈");
      await expect(page).toHaveTitle("홈 · BaboJUBot");

      await page
        .getByRole("region", { name: first.name, exact: true })
        .getByRole("link")
        .first()
        .click();
      await expect(page).toHaveURL(new RegExp(`/orgs/${first.id}$`));
      await expect(h1).toHaveText(first.name);
      await expect(h1).toBeFocused();
      await expect(page).toHaveTitle(`대시보드 · ${first.name} · BaboJUBot`);

      const sections = mobile
        ? page.getByRole("dialog", { name: "탐색" })
        : page.getByRole("navigation", { name: "조직 화면" });
      if (mobile) await page.getByRole("button", { name: "탐색 열기" }).click();
      await sections.getByRole("link", { name: "Lead 대화" }).click();
      await expect(page).toHaveURL(new RegExp(`/orgs/${first.id}/chat`));
      if (mobile) await expect(sections).toBeHidden();
      await expect(h1).toBeFocused();
      await expect(page).toHaveTitle(`Lead 대화 · ${first.name} · BaboJUBot`);

      const composer = page.getByRole("textbox", {
        name: "Lead에게 보낼 메시지",
      });
      await composer.click();
      await composer.fill("쓰는 중");
      const sent = await toldLead(
        page.request,
        first.id,
        "다른 탭에서 보낸 메시지"
      );
      // 보낸 메시지는 그 ID로 찾는다. 가짜 Lead의 답장이 받은 글을 그대로 옮겨 적어 같은 글이 대화에 둘 생긴다.
      const transcript = page.getByRole("list", { name: "대화" });
      const posted = transcript.locator(`[data-message-id="${sent.id}"]`);
      await expect(posted).toContainText("다른 탭에서 보낸 메시지");
      await expect(composer).toBeFocused();
      await expect(composer).toHaveValue("쓰는 중");
      await messageAnswered(owner, page.request, first.id, sent);
      await expect(
        transcript
          .locator('[data-author="agent"]')
          .filter({ hasText: "다른 탭에서 보낸 메시지" })
      ).toBeVisible();
      await expect(posted).toContainText("다른 탭에서 보낸 메시지");
      await expect(composer).toBeFocused();

      const routes = routeWork(owner, page, "the held organization load");
      const held = routes.hold();
      await page.route(
        `**/api/organizations/${second.id}`,
        routes.handler(async (route) => {
          await held.released();
          await route.continue();
        })
      );
      if (mobile) {
        await page.getByRole("button", { name: "탐색 열기" }).click();
        await page
          .getByRole("dialog", { name: "탐색" })
          .getByRole("link", { name: new RegExp(`^${second.name} · `) })
          .click();
      } else {
        await page
          .getByRole("navigation", { name: "연구 조직" })
          .getByRole("link", { name: new RegExp(`^${second.name} · `) })
          .click();
      }
      await expect(page).toHaveURL(new RegExp(`/orgs/${second.id}$`));
      await expect(page).toHaveTitle("대시보드 · BaboJUBot");
      held.release();
      await expect(h1).toHaveText(second.name);
      await expect(h1).toBeFocused();
      await expect(page).toHaveTitle(`대시보드 · ${second.name} · BaboJUBot`);

      if (mobile) await page.getByRole("button", { name: "탐색 열기" }).click();
      await (mobile ? page.getByRole("dialog", { name: "탐색" }) : page)
        .getByRole("navigation", { name: "연구 조직" })
        .getByRole("link", { name: /홈$/ })
        .click();
      await expect(h1).toHaveText("연구 조직 홈");
      await expect(h1).toBeFocused();
      await expect(page).toHaveTitle("홈 · BaboJUBot");
    });

    test("the home without organizations still has one h1 naming the home", async ({
      page,
      owner,
    }) => {
      const routes = routeWork(owner, page, "the home without organizations");
      await page.route(
        "**/api/overview",
        routes.handler(async (route) => {
          const response = await route.fetch();
          const body = await answered(response, 200, overviewSchema);
          await fulfillJson(
            route,
            overviewSchema,
            { ...body, organizations: [] },
            { response }
          );
        })
      );
      await page.goto("/");
      await expect(
        page.getByRole("main").getByText("아직 연구 조직이 없습니다")
      ).toBeVisible();
      const h1 = page.getByRole("heading", { level: 1 });
      await expect(h1).toHaveCount(1);
      await expect(h1).toHaveText("연구 조직 홈");
      await expect(page).toHaveTitle("홈 · BaboJUBot");
    });

    test("the instruction copy tabs use one tab stop, arrow keys and linked panels, keep their focus through a live update, and keep the unsaved draft guard", async ({
      page,
      owner,
    }) => {
      const org = await createOrganization(
        owner,
        page,
        `사본 탭 ${size.name} 조직`
      );
      const leadId = org.lead.id;
      await openWithLiveEvents(
        owner,
        page,
        `/orgs/${org.id}/agents/${leadId}/instructions`
      );
      const tablist = page.getByRole("tablist", { name: "사본 파일" });
      const tabs = tablist.getByRole("tab");
      await expect(tabs.first()).toBeVisible();
      await expect(tabs.nth(1)).toBeAttached();
      const count = await tabs.count();
      const afterSecond = 2 % count;
      const panel = page.getByRole("tabpanel");

      const expectSelected = async (index: number) => {
        const tab = tabs.nth(index);
        await expect(tab).toHaveAttribute("aria-selected", "true");
        await expect(tablist.locator('[aria-selected="true"]')).toHaveCount(1);
        await expect(tablist.locator('[tabindex="0"]')).toHaveCount(1);
        await expect(tab).toHaveAttribute("tabindex", "0");
        await expect(panel).toHaveAttribute("aria-labelledby", await idOf(tab));
        for (let i = 0; i < count; i++) {
          await expect(tabs.nth(i)).toHaveAttribute("aria-controls", /.+/);
          const controls = await tabs.nth(i).getAttribute("aria-controls");
          await expect(page.locator(`[id="${controls}"]`)).toHaveRole(
            "tabpanel"
          );
        }
        await expect(panel).toHaveAccessibleName(
          present(await tab.textContent(), "the name of the tab").trim()
        );
      };
      await expectSelected(0);
      const ids = await Promise.all(
        Array.from({ length: count }, (_, i) => idOf(tabs.nth(i)))
      );
      expect(new Set(ids).size).toBe(count);

      await tabs.first().focus();
      await page.keyboard.press("ArrowRight");
      await expect(tabs.nth(1)).toBeFocused();
      await expectSelected(0);
      await page.keyboard.press("ArrowLeft");
      await page.keyboard.press("ArrowLeft");
      await expect(tabs.nth(count - 1)).toBeFocused();
      await page.keyboard.press("ArrowRight");
      await expect(tabs.first()).toBeFocused();
      await page.keyboard.press("End");
      await expect(tabs.nth(count - 1)).toBeFocused();
      await page.keyboard.press("Home");
      await expect(tabs.first()).toBeFocused();
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("Enter");
      await expectSelected(1);
      await expect(tabs.nth(1)).toBeFocused();
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("Space");
      await expectSelected(afterSecond);

      await page.keyboard.press("Shift+Tab");
      await expect(tabs.nth(afterSecond)).not.toBeFocused();
      await page.keyboard.press("Tab");
      await expect(tabs.nth(afterSecond)).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(panel.getByRole("button", { name: "✎ 편집" })).toBeFocused();

      await tabs.nth(afterSecond).focus();
      const revision = panel.getByTestId("copy-revision");
      const before = Number(await revision.textContent());
      const copyId = await panel.getByTestId("copy-id").textContent();
      // 고른 탭이 Skill 사본일 수도 있으므로 지금 내용에 덧붙여 frontmatter를 지킨다.
      const own = await readState(
        page.request,
        `/api/organizations/${org.id}/agents/${leadId}/instructions`,
        agentInstructionsSchema
      );
      const { content } = present(
        own.copies.find((c) => c.id === copyId),
        "the open copy"
      );
      await answered(
        page.request.put(
          `/api/organizations/${org.id}/agents/${leadId}/instructions/${copyId}`,
          {
            data: {
              content: `${content}\n다른 탭에서 고침\n`,
              expectedRevision: before,
            },
          }
        ),
        200,
        instructionCopySchema
      );
      await expect(revision).toHaveText(String(before + 1));
      await expect(tabs.nth(afterSecond)).toBeFocused();
      await page.keyboard.press("Tab");

      await page.keyboard.press("Enter");
      const editor = panel.getByRole("textbox");
      await editor.fill("키보드 전환 초안");
      await tabs.nth(afterSecond).focus();
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("Enter");
      const ask = page.getByRole("dialog", { name: "편집한 내용을 버릴까요?" });
      await expect(ask).toBeVisible();
      await ask.getByRole("button", { name: "계속 편집" }).click();
      await expect(ask).toBeHidden();
      await expectSelected(afterSecond);
      await expect(editor).toHaveValue("키보드 전환 초안");
    });

    test("cancelling the stop confirmation with Escape or the cancel button returns focus to the stop button without stopping, and while sending it cannot be cancelled and closes when the request fails", async ({
      page,
      owner,
    }) => {
      const org = await createOrganization(
        owner,
        page,
        `중단 확인 ${size.name} 조직`
      );
      await openWithLiveEvents(owner, page, `/orgs/${org.id}/dashboard`);
      const stops: string[] = [];
      page.on("request", (r) => {
        if (r.method() === "POST" && r.url().endsWith(`/${org.id}/stop`))
          stops.push(r.url());
      });
      const controls = page.getByRole("region", { name: "조직 제어" });
      const trigger = controls.getByRole("button", { name: "⏹ 중단…" });
      const confirm = controls.getByRole("group", {
        name: "조직을 중단할까요?",
      });

      await trigger.click();
      await expect(confirm.getByRole("button", { name: "취소" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(confirm).toBeHidden();
      await expect(trigger).toBeFocused();

      await page.keyboard.press("Enter");
      await expect(confirm).toBeVisible();
      await confirm.getByRole("button", { name: "취소" }).click();
      await expect(confirm).toBeHidden();
      await expect(trigger).toBeFocused();

      expect(stops).toEqual([]);
      await expect(page.getByTestId("org-stage")).not.toHaveText("중단됨");

      const routes = routeWork(owner, page, "the held stop request");
      const held = routes.hold();
      await page.route(
        `**/api/organizations/${org.id}/stop`,
        routes.handler(async (route) => {
          await held.released();
          await route.abort();
        })
      );
      await trigger.click();
      await confirm.getByRole("button", { name: "중단", exact: true }).click();
      await expect(
        confirm.getByRole("button", { name: "취소" })
      ).toBeDisabled();
      await page.keyboard.press("Escape");
      await expect(confirm).toBeVisible();
      held.release();
      await expect(confirm).toBeHidden();
      await expect(page.getByTestId("org-stage")).not.toHaveText("중단됨");
    });

    test("a skip link is the first Tab stop on home and on a directly opened organization screen, and moves focus to main", async ({
      page,
      owner,
    }) => {
      const org = await createOrganization(
        owner,
        page,
        `건너뛰기 ${size.name}`
      );
      for (const path of ["/", `/orgs/${org.id}/dashboard`]) {
        await page.goto(path);
        const skip = page.getByRole("link", { name: "본문으로 건너뛰기" });
        // 포커스 전에는 화면에서 감춰 두고, 첫 Tab에서 보이는 위치로 올린다.
        await expect(skip).toHaveCSS("position", "absolute");
        await page.keyboard.press("Tab");
        await expect(skip, path).toBeFocused();
        await expect(skip).toHaveCSS("position", "fixed");
        await page.keyboard.press("Enter");
        await expect(page.locator("main#main"), path).toBeFocused();
      }
    });
  });
}

test("the docked Inbox takes focus when opened, is linked from its triggers, and returns focus to the trigger that opened it", async ({
  page,
  owner,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const org = await createOrganization(owner, page, "Inbox 포커스 조직");
  await openWithLiveEvents(owner, page, `/orgs/${org.id}`);
  const panel = page.getByRole("complementary", { name: "Inbox" });
  const heading = panel.getByRole("heading", { name: "Inbox" });

  for (const trigger of [
    page
      .getByRole("navigation", { name: "조직 화면" })
      .getByRole("button", { name: /이 조직의 Inbox 열기/ }),
    page
      .getByRole("navigation", { name: "연구 조직" })
      .getByRole("button", { name: /^Inbox · / }),
  ]) {
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect(panel).toBeVisible();
    await expect(heading).toBeFocused();
    await expect(trigger).toHaveAttribute("aria-controls", await idOf(panel));
    await expect(trigger).toHaveAttribute("aria-expanded", "true");

    await page.keyboard.press("Tab");
    await expect(
      panel.getByRole("button", { name: "Inbox 닫기" })
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(panel).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(trigger).not.toHaveAttribute("aria-controls");
  }

  await page.route("**/api/inbox", (route) =>
    fulfillJson(route, inboxSchema, [])
  );
  await openWithLiveEvents(owner, page, "/");
  const attention = page.getByRole("button", { name: /Inbox 열기$/ });
  await attention.focus();
  await page.keyboard.press("Enter");
  await expect(panel).toContainText("주의가 필요한 항목이 없습니다.");
  await expect(heading).toBeFocused();
  await expect(attention).toHaveAttribute("aria-controls", await idOf(panel));
  await panel.getByRole("button", { name: "Inbox 닫기" }).click();
  await expect(attention).toBeFocused();
});

test("closing the docked Inbox that no button opened gives focus to the first visible Inbox button", async ({
  page,
  owner,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openWithLiveEvents(owner, page, "/inbox");
  await expect(page).toHaveURL("/");
  const panel = page.getByRole("complementary", { name: "Inbox" });
  await expect(panel.getByRole("heading", { name: "Inbox" })).toBeFocused();
  await panel.getByRole("button", { name: "Inbox 닫기" }).click();
  await expect(panel).toBeHidden();
  await expect(
    page
      .getByRole("navigation", { name: "연구 조직" })
      .getByRole("button", { name: /^Inbox · / })
  ).toBeFocused();
});

test("choosing the current screen in the narrow navigation sheet returns focus to the sheet button", async ({
  page,
  owner,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const org = await createOrganization(owner, page, "탐색 시트 재선택 조직");
  await openWithLiveEvents(owner, page, `/orgs/${org.id}/dashboard`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(org.name);
  const opener = page.getByRole("button", { name: "탐색 열기" });
  const sheet = page.getByRole("dialog", { name: "탐색" });
  await opener.click();
  await sheet.getByRole("link", { name: "대시보드", exact: true }).click();
  await expect(sheet).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/orgs/${org.id}/dashboard$`));
  await expect(opener).toBeFocused();
});

test("the narrow Inbox drawer still traps focus and returns it to its trigger", async ({
  page,
  owner,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const org = await createOrganization(owner, page, "Inbox drawer 조직");
  await openWithLiveEvents(owner, page, "/");
  // drawer가 열리면 바깥이 접근성 트리에서 숨으므로 트리거는 속성으로 찾는다.
  const trigger = page.locator('main button[aria-label^="Inbox · "]');
  await trigger.click();
  const drawer = page.getByRole("dialog", { name: "Inbox" });
  await expect(drawer).toBeVisible();
  await expect(drawer.locator(":focus")).toHaveCount(1);
  await expect(trigger).toHaveAttribute("aria-controls", await idOf(drawer));
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(trigger).toBeFocused();
  // 닫힌 패널은 DOM에 없으므로 가리키지 않는다.
  await expect(trigger).not.toHaveAttribute("aria-controls");

  await trigger.click();
  await drawer.getByRole("button", { name: "Inbox 닫기" }).click();
  await expect(drawer).toBeHidden();
  await expect(trigger).toBeFocused();

  await trigger.click();
  // 공용 DB의 다른 조직 항목이나 늦게 도착한 항목으로 순서가 바뀔 수 있어, 이 조직의 항목을 조직 ID로 고른다.
  const item = inboxOrganizationLinks(drawer, org.id);
  await expect(item).toBeVisible();
  const href = await item.getAttribute("href");
  await item.click();
  await expect(drawer).toBeHidden();
  await expect(page).toHaveURL(/\/inbox\//);
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();

  await trigger.click();
  await drawer.locator(`a[href="${href}"]`).click();
  await expect(drawer).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("cancelling the final completion confirmation returns focus to its button without deciding, and it cannot be cancelled while sending", async ({
  page,
  owner,
}) => {
  const org = await createOrganization(owner, page, "최종 완료 확인 조직");
  const api = (path: string) => `/api/organizations/${org.id}${path}`;
  const approvalId = await firstApprovalId(owner, page.request, org.id);
  await approved(page.request, org.id, approvalId);
  await initialTasksCompleted(owner, page.request, org.id);
  await toldLead(page.request, org.id, "결과 제출 부탁해요");
  const { id: submissionId } = await organizationState(
    owner,
    "WEB_RESULT_STATE",
    { request: page.request, organizationId: org.id },
    async (get) =>
      (await get("/results", resultSubmissionSummaryListSchema))[0],
    (submission) => submission !== undefined
  );

  const decisions: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().includes("/decision"))
      decisions.push(r.url());
  });
  const resultPath = `/orgs/${org.id}/results/${submissionId}`;
  const inboxPath = `/inbox/${org.id}/result_submission/${submissionId}`;
  const decision = page.getByRole("region", { name: "결정" });
  const trigger = decision.getByRole("button", { name: "최종 완료" });
  const confirm = decision.getByRole("group", { name: "최종 완료할까요?" });
  for (const size of widths) {
    await page.setViewportSize({ width: size.width, height: size.height });
    for (const path of [resultPath, inboxPath]) {
      await openWithLiveEvents(owner, page, path);
      await trigger.click();
      await expect(confirm.getByRole("button", { name: "취소" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(confirm).toBeHidden();
      await expect(trigger).toBeFocused();

      await page.keyboard.press("Enter");
      await expect(confirm).toBeVisible();
      await confirm.getByRole("button", { name: "취소" }).click();
      await expect(confirm).toBeHidden();
      await expect(trigger).toBeFocused();
    }
  }
  expect(decisions).toEqual([]);
  await expect(page.getByRole("main")).toContainText("검토 대기");

  await page.setViewportSize({ width: 1280, height: 800 });
  await openWithLiveEvents(owner, page, inboxPath);
  const routes = routeWork(owner, page, "the held decision");
  const held = routes.hold();
  const sent = owner.signal();
  await page.route(
    (url) => url.pathname === api(`/results/${submissionId}/decision`),
    routes.handler(async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      sent.fire();
      await held.released();
      await route.continue();
    })
  );
  await trigger.click();
  await confirm.getByRole("button", { name: "최종 완료" }).click();
  await owner.wait(sent.arrived, "WEB_ROUTE_ARRIVED");
  await expect(confirm.getByRole("button", { name: "취소" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(confirm).toBeVisible();
  held.release();
  await expect(decision).toContainText("연구를 최종 완료했습니다");
  await expect(decision).toBeFocused();
  await expect(page).toHaveURL(inboxPath);
  expect(decisions).toHaveLength(1);
});
