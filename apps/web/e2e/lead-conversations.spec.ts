import { expect, type Page, type Request } from "@playwright/test";
import {
  conversationSummaryListSchema,
  organizationSchema,
} from "@babojubot/contracts";
import {
  createdOrganization,
  messageAnswered,
  firstRunCompleted,
  sendingMessage,
  type MessageTarget,
  sentMessage,
} from "./support/organization.ts";
import { answered } from "./support/replies.ts";
import { effectsRan } from "./support/focus.ts";
import { openWithLiveEvents } from "./support/live-events.ts";
import { expectNoHorizontalOverflow, settledBoxes } from "./support/layout.ts";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { test } from "./support/owner.ts";
import { routeWork } from "./support/route-work.ts";

const uuidPath = /\/chat\/[0-9a-f-]{36}$/;

const listOf = (page: Page) =>
  page.getByRole("navigation", { name: "대화 목록" });
const thread = (page: Page) => page.getByRole("list", { name: "대화" });

test("starts a second conversation, gets the Lead's reply there, and leaves the default conversation as it was; another tab follows live", async ({
  page,
  owner,
  context,
}) => {
  const org = await createdOrganization(owner, page.request, {
    name: "여러 대화 E2E 조직",
  });
  const input = page.getByLabel("Lead에게 보낼 메시지");
  const send = async (
    conversation: MessageTarget["conversation"],
    body: string
  ) => {
    await input.fill(body);
    return sendingMessage(
      owner,
      page,
      { organizationId: org.id, conversation },
      () => page.getByRole("button", { name: "보내기", exact: true }).click()
    );
  };

  await openWithLiveEvents(owner, page, `/orgs/${org.id}/chat`);
  await expect(page.getByRole("heading", { name: "기본 대화" })).toBeVisible();
  await firstRunCompleted(owner, page.request, org.id);
  await expect(thread(page).locator('[data-author="agent"]')).toContainText(
    "초기 연구 승인을 요청했습니다"
  );
  await messageAnswered(
    owner,
    page.request,
    org.id,
    await send("default", "기본 대화의 질문입니다")
  );
  await expect(
    thread(page)
      .locator('[data-author="agent"]')
      .filter({ hasText: "기본 대화의 질문입니다" })
  ).toBeVisible();

  const other = await context.newPage();
  await openWithLiveEvents(owner, other, `/orgs/${org.id}/chat`);
  await expect(listOf(other).getByRole("link")).toHaveText([
    /새 대화/,
    /기본 대화/,
  ]);

  await listOf(page).getByRole("link", { name: "새 대화" }).click();
  await expect(page).toHaveURL(/\/chat\/new$/);
  await expect(page.getByRole("heading", { name: "새 대화" })).toBeVisible();
  await expect(input).toBeFocused();
  await expect(thread(page)).toHaveCount(0);
  await expect(listOf(page).getByRole("listitem")).toHaveCount(1);

  await input.fill("학습 데이터 후보를 비교해 주세요");
  const first = await sendingMessage(
    owner,
    page,
    { organizationId: org.id, conversation: "new" },
    () => page.keyboard.press("Enter")
  );
  await expect(page).toHaveURL(uuidPath);
  const conversationUrl = new URL(page.url()).pathname;
  await messageAnswered(owner, page.request, org.id, first);
  await expect(
    page.getByRole("heading", { name: "학습 데이터 후보를 비교해 주세요" })
  ).toBeVisible();
  const reply = thread(page).locator('[data-author="agent"]');
  await expect(reply).toHaveCount(1);
  await expect(reply).toContainText("학습 데이터 후보를 비교해 주세요");
  await expect(reply).not.toContainText("기본 대화의 질문입니다");
  const items = listOf(page).getByRole("link");
  await expect(items).toHaveText([
    /새 대화/,
    /기본 대화/,
    /학습 데이터 후보를 비교해 주세요/,
  ]);
  await expect(items.nth(2)).toHaveAttribute("aria-current", "page");

  await expect(listOf(other).getByRole("link")).toHaveText([
    /새 대화/,
    /기본 대화/,
    /학습 데이터 후보를 비교해 주세요/,
  ]);
  // 기본 대화의 셋은 생성 알림과 처음 주고받은 두 메시지다.
  await expect(thread(other).locator("[data-author]")).toHaveCount(3);
  await expect(thread(other)).not.toContainText("학습 데이터 후보");

  await listOf(other)
    .getByRole("link", { name: /학습 데이터 후보를 비교해 주세요/ })
    .click();
  await expect(other).toHaveURL(conversationUrl);
  await messageAnswered(
    owner,
    page.request,
    org.id,
    await send({ existing: first.conversationId }, "라이선스도 같이 봐 주세요")
  );
  await expect(thread(other).locator('[data-author="owner"]')).toHaveText([
    /학습 데이터 후보를 비교해 주세요/,
    /라이선스도 같이 봐 주세요/,
  ]);
  await expect(
    thread(other).locator('[data-author="agent"]').nth(1)
  ).toContainText("라이선스도 같이 봐 주세요");

  const started = await page.request.post(
    `/api/organizations/${org.id}/conversations`,
    { data: { body: "평가 지표를 정리해 주세요" } }
  );
  const unseenMessage = await sentMessage(started);
  const unseenConversation = { id: unseenMessage.conversationId };
  const unseen = listOf(other).getByRole("link", {
    name: /평가 지표를 정리해 주세요/,
  });
  const unread = unseen.getByTestId("conversation-unread");
  await messageAnswered(owner, page.request, org.id, unseenMessage);
  await expect(unread).toBeVisible();

  // 읽음 기록보다 먼저 서버 상태(읽지 않음)를 받은 목록 조회가 읽음이 화면에 반영된 뒤에야 도착하게 한다(옛 목록이 읽음을 덮으면 점이 다시 나타난다).
  // 옛 목록은 이 시험이 낸 Event로 다시 불러오게 해 붙잡는다. 화면이 스스로 다시 부르는 때(늦게 온 다른 Event)에 기대면,
  // 그 조회가 대화를 열기 전에 모두 끝난 실행에서 붙잡을 목록이 오지 않는다.
  const listPath = `/api/organizations/${org.id}/conversations`;
  const stale = owner.signal();
  const staleSeen: { request?: Request } = {};
  const routes = routeWork(owner, other, "the held conversation lists");
  const staleHeld = routes.hold();
  const next = owner.signal();
  const nextHeld = routes.hold();
  let holding = true;
  let holdingNext = false;
  await other.route(
    (url) => url.pathname === listPath,
    routes.handler(async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      if (holdingNext) {
        next.fire();
        await nextHeld.released();
      }
      const response = await route.fetch();
      const list = await answered(response, 200, conversationSummaryListSchema);
      if (
        holding &&
        list.some((c) => c.id === unseenConversation.id && c.unread)
      ) {
        holding = false;
        staleSeen.request = route.request();
        stale.fire();
        await staleHeld.released();
      }
      await route.fulfill({ response });
    })
  );
  // 승인 정책을 바꾸면 Event 하나만 남고 아무도 깨우지 않는다. 그 Event를 받은 다른 탭이 대화 목록을 다시 불러온다.
  const changePolicy = async (addWorker: boolean) => {
    await answered(
      page.request.put(`/api/organizations/${org.id}/approval-policy`, {
        data: { addWorker },
      }),
      200,
      organizationSchema
    );
  };
  await changePolicy(true);
  // 옛 목록(읽지 않음)이 붙잡힌 뒤에 대화를 열어, 읽음 기록은 그 목록보다 늦게 서버에 닿는다.
  await owner.wait(stale.arrived, "WEB_ROUTE_ARRIVED");
  const staleRequest = staleSeen.request;
  const read = awaitedLater(
    other.waitForResponse(
      (r) =>
        new URL(r.url()).pathname ===
          `${listPath}/${unseenConversation.id}/read` &&
        r.request().method() === "PUT"
    )
  );
  await unseen.click();
  await expect(thread(other).locator('[data-author="agent"]')).toContainText(
    "평가 지표를 정리해 주세요"
  );
  await answered(read, 200, conversationSummaryListSchema);
  await expect(unread).toHaveCount(0);

  // 옛 목록을 놓은 뒤 Event를 하나 더 낸다. 화면은 도는 목록 조회를 처리한 뒤에야 다음 조회를 내므로, 그 조회가 오면 옛 목록의
  // 처리는 끝났다. 새 목록이 점을 지우지 못하게 그 조회도 붙잡은 채 본다.
  const delivered = awaitedLater(
    other.waitForEvent("requestfinished", (r) => r === staleRequest)
  );
  // 밀려 있던 다시 읽기는 옛 목록이 처리되자마자 나간다. 새 목록이 점을 지우지 않게 놓기 전부터 붙든다.
  holdingNext = true;
  staleHeld.release();
  await delivered;
  await changePolicy(false);
  await owner.wait(next.arrived, "WEB_ROUTE_ARRIVED");
  await effectsRan(other);
  await expect(unread).toHaveCount(0);
  holdingNext = false;
  nextHeld.release();

  await listOf(page)
    .getByRole("link", { name: /기본 대화/ })
    .click();
  await expect(page).toHaveURL(new RegExp(`/orgs/${org.id}/chat$`));
  await expect(thread(page).locator("[data-author]")).toHaveCount(3);
  await expect(thread(page)).not.toContainText("학습 데이터 후보");
});

test("on a narrow screen the conversation list opens from the chat header and the composer stays at the bottom", async ({
  page,
  owner,
}) => {
  const org = await createdOrganization(owner, page.request, {
    name: "좁은 화면 대화 조직",
  });
  const started = await page.request.post(
    `/api/organizations/${org.id}/conversations`,
    { data: { body: "좁은 화면에서 이어 갈 대화" } }
  );
  const startedMessage = await sentMessage(started);
  const conversation = { id: startedMessage.conversationId };

  await page.setViewportSize({ width: 390, height: 844 });
  await openWithLiveEvents(owner, page, `/orgs/${org.id}/chat`);
  await expect(listOf(page)).toBeHidden();
  await page.getByRole("button", { name: "대화 목록" }).click();
  const sheet = page.getByRole("dialog", { name: "대화 목록" });
  await expect(sheet).toBeVisible();
  await sheet.getByRole("link", { name: /좁은 화면에서 이어 갈 대화/ }).click();
  await expect(sheet).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/chat/${conversation.id}$`));
  await messageAnswered(owner, page.request, org.id, startedMessage);
  const input = page.getByLabel("Lead에게 보낼 메시지");
  await expect(input).toBeInViewport();
  const shown = [
    {
      at: thread(page).locator('[data-author="agent"]'),
      text: /좁은 화면에서 이어 갈 대화/,
    },
    { at: sheet, count: 0 },
  ] as const;
  await settledBoxes({
    shown,
    of: [input],
    holds: ([{ y, height }]) => y + height > 844 * 0.7,
  });
  await expectNoHorizontalOverflow(page, shown);

  await page.getByRole("link", { name: "새 대화" }).click();
  await expect(page).toHaveURL(/\/chat\/new$/);
  await expect(input).toBeFocused();
});
