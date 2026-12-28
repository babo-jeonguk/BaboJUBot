import { expect, type Locator, type Page } from "@playwright/test";
import {
  agentDetailSchema,
  conversationMessageListSchema,
  runEnded,
  runSummaryListSchema,
} from "@babojubot/contracts";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { openWithLiveEvents } from "./support/live-events.ts";
import { settledBoxes, type AllShown } from "./support/layout.ts";
import {
  createdOrganization,
  heldRuns,
  leadComposer,
  organizationState,
  toldLead,
} from "./support/organization.ts";
import { answered } from "./support/replies.ts";
import { test } from "./support/owner.ts";
import { routeWork } from "./support/route-work.ts";

type HeldRuns = ReturnType<typeof heldRuns>;
type Org = { id: string; leadId: string; api: (path: string) => string };

type Owner = Pick<TieredOwner, "step">;

async function createOrganization(
  owner: Owner,
  page: Page,
  name: string
): Promise<Org> {
  const org = await createdOrganization(page.request, { name });
  const api = (path: string) => `/api/organizations/${org.id}${path}`;
  const result = {
    id: org.id,
    leadId: org.agents.find((a) => a.role === "lead")!.id,
    api,
  };
  await settled(owner, page, result);
  return result;
}

async function settled(owner: Owner, page: Page, org: Org) {
  await organizationState(
    owner,
    "WEB_RUN_STATE",
    { request: page.request, organizationId: org.id },
    async (get) => {
      // 줄이 빈 것을 먼저 봐야, 그 메시지를 받아 새로 시작한 실행이 실행 목록에 든다.
      const queued = await get(
        "/queued-messages",
        conversationMessageListSchema
      );
      const list = await get("/runs", runSummaryListSchema);
      return { list, queued };
    },
    ({ list, queued }) =>
      list.length > 0 &&
      list.every((r) => runEnded(r.status)) &&
      queued.length === 0
  );
}

/** 대화에는 앞서 보낸 같은 문구가 남아 있을 수 있어 문구로 찾지 않고 서버의 실행 상태를 본다. */
async function holdLead(owner: Owner, page: Page, org: Org, held: HeldRuns) {
  await held.holdLead();
  await organizationState(
    owner,
    "WEB_RUN_STATE",
    { request: page.request, organizationId: org.id },
    (get) => get("/runs", runSummaryListSchema),
    ([latest]) => latest?.status === "running"
  );
}

/** 상한(20)만큼 줄 세우고 실행을 중단하면 다음 실행 시도가 그 20개를 한꺼번에 받고 답장해, 한 번에 22개 남짓이 대화에 쌓인다. */
async function seedTranscript(
  owner: Owner,
  page: Page,
  org: Org,
  held: HeldRuns,
  rounds: number
) {
  for (let round = 0; round < rounds; round++) {
    await holdLead(owner, page, org, held);
    for (let i = 1; i <= 20; i++)
      await toldLead(page.request, org.id, `기록 ${round + 1}-${i}`);
    await answered(
      page.request.post(org.api(`/agents/${org.leadId}/interrupt`), {
        data: {},
      }),
      200,
      agentDetailSchema
    );
    await settled(owner, page, org);
  }
}

/** 스크롤 영역의 위끝에서 그 메시지까지의 거리. */
const offsetIn = async (
  scroller: Locator,
  message: Locator,
  shown: AllShown
) => {
  const [outer, inner] = await settledBoxes({
    shown,
    of: [scroller, message],
  });
  return inner.y - outer.y;
};

test("the Lead chat shows the latest 50 messages and loads older ones on scroll-up or with the button, keeping the view in place", async ({
  page,
  owner,
}) => {
  const org = await createOrganization(owner, page, "긴 대화 E2E 조직");
  const leadRuns = heldRuns(owner, page.request, org.id);
  await seedTranscript(owner, page, org, leadRuns, 5);

  await openWithLiveEvents(owner, page, `/orgs/${org.id}/chat`);
  const scroller = page.getByTestId("transcript-scroller");
  const messages = scroller.locator("[data-message-id]");
  await expect(messages).toHaveCount(50);
  const older = page.getByRole("button", { name: "이전 메시지 보기" });
  await expect(older).toBeVisible();

  const routes = routeWork(owner, page, "the held older messages");
  const held = routes.hold();
  await page.route(
    (url) =>
      url.pathname === org.api("/messages") && url.searchParams.has("before"),
    routes.handler(async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      await held.released();
      await route.continue();
    })
  );
  const top = messages.first();
  const topId = await top.getAttribute("data-message-id");
  await scroller.hover();
  await page.mouse.wheel(0, -100_000);
  // 이전 메시지는 맨 위에 닿기 전에 부르기 시작한다. 응답을 붙잡은 동안 끝까지 올라간 뒤에 잰다.
  await expect(scroller).toHaveJSProperty("scrollTop", 0);
  const before = await offsetIn(
    scroller,
    scroller.locator(`[data-message-id="${topId}"]`),
    [
      {
        at: page.getByRole("list", { name: "대화" }),
        attribute: ["aria-busy", "true"],
      },
    ]
  );
  held.release();
  await expect(page.getByRole("list", { name: "대화" })).not.toHaveAttribute(
    "aria-busy"
  );
  const after = await offsetIn(
    scroller,
    scroller.locator(`[data-message-id="${topId}"]`),
    [{ at: messages, count: 100 }]
  );
  expect(Math.abs(after - before)).toBeLessThan(40);

  await older.focus();
  await page.keyboard.press("Enter");
  await expect(messages.nth(100)).toBeAttached();
  await expect(older).toHaveCount(0);
  await expect(scroller.getByText("기록 1-1", { exact: true })).toHaveCount(1);

  const toBottom = page.getByRole("button", { name: "맨 아래로" });
  await scroller.evaluate((el) => el.scrollTo(0, 0));
  await expect(toBottom).toBeVisible();
  const loaded = await messages.count();
  const arrivals = page
    .getByRole("main")
    .locator('[aria-live="polite"]')
    .filter({ hasText: /^새 메시지/ });
  await expect(arrivals).toHaveCount(0);
  await toldLead(page.request, org.id, "새 소식이 있나요?");
  const asked = scroller.locator('[data-author="owner"]').last();
  await expect(asked).toContainText("새 소식이 있나요?");
  // 새 메시지 수는 목록이 늘 때의 스크롤을 정한 뒤에 센다. 보낸 말과 Lead의 답을 모두 센 뒤에 본다.
  await expect(arrivals).toHaveText("새 메시지 2개");
  await expect(scroller).toHaveJSProperty("scrollTop", 0);
  await expect(messages).toHaveCount(loaded + 2);

  // 맨 아래에서 64px보다 멀면 `맨 아래로` 버튼이 있고 그 안이면 없다.
  await scroller.evaluate((el) =>
    el.scrollTo(0, el.scrollHeight - el.clientHeight - 30)
  );
  await expect(toBottom).toHaveCount(0);
  await expect(messages.nth(100)).not.toBeAttached();
  await expect(older).toBeVisible();
  await expect(asked).toBeInViewport();

  await scroller.evaluate((el) =>
    el.scrollTo(0, el.scrollHeight - el.clientHeight - 400)
  );
  await expect(toBottom).toBeVisible();
  await toBottom.hover();
  await expect(page.getByRole("tooltip")).toHaveText("맨 아래로");
  await toBottom.click();
  await expect(toBottom).toHaveCount(0);
  await expect(asked).toBeInViewport();
});

test("keeps only the latest window while following live messages at the bottom, and loads the trimmed ones again on scroll-up", async ({
  page,
  owner,
}) => {
  const org = await createOrganization(owner, page, "따라가는 대화 E2E 조직");
  await openWithLiveEvents(owner, page, `/orgs/${org.id}/chat`);
  const scroller = page.getByTestId("transcript-scroller");
  const messages = scroller.locator("[data-message-id]");
  const older = page.getByRole("button", { name: "이전 메시지 보기" });
  await expect(messages.first()).toBeVisible();
  await expect(older).toHaveCount(0);

  const leadRuns = heldRuns(owner, page.request, org.id);
  await seedTranscript(owner, page, org, leadRuns, 5);
  await expect(scroller.getByText("기록 5-20", { exact: true })).toHaveCount(1);
  await expect(messages.nth(100)).not.toBeAttached();
  await expect(messages.last()).toBeInViewport();
  await expect(page.getByRole("button", { name: "맨 아래로" })).toHaveCount(0);
  await expect(scroller.getByText("기록 1-1", { exact: true })).toHaveCount(0);
  await expect(older).toBeVisible();

  const trimmed = await messages.count();
  await scroller.hover();
  await page.mouse.wheel(0, -100_000);
  await expect(messages.nth(trimmed)).toBeAttached();
  // 한 번 더 받으면 첫 메시지까지 모두 있다.
  await expect(older).toHaveCount(0);
  await expect(scroller.getByText("기록 1-1", { exact: true })).toHaveCount(1);
});

test("stays at the bottom while the queue above the composer and the composer itself grow", async ({
  page,
  owner,
}) => {
  const org = await createOrganization(owner, page, "바닥 유지 E2E 조직");
  const leadRuns = heldRuns(owner, page.request, org.id);
  await seedTranscript(owner, page, org, leadRuns, 1);
  await openWithLiveEvents(owner, page, `/orgs/${org.id}/chat`);
  const scroller = page.getByTestId("transcript-scroller");
  await expect(scroller.getByText("기록 1-20", { exact: true })).toBeVisible();
  const gap = () =>
    scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect.poll(gap).toBeLessThanOrEqual(1);

  await holdLead(owner, page, org, leadRuns);
  await expect(scroller.locator('[data-author="owner"]').last()).toContainText(
    "실행 유지 연습"
  );
  for (let i = 1; i <= 5; i++) await toldLead(page.request, org.id, `줄 ${i}`);
  await expect(
    leadComposer(page).getByText("줄 세운 메시지 5/20")
  ).toBeVisible();
  await expect.poll(gap).toBeLessThanOrEqual(1);

  await page
    .getByRole("textbox", { name: "Lead에게 보낼 메시지" })
    .fill(Array.from({ length: 8 }, (_, i) => `줄 ${i + 1}`).join("\n"));
  await expect.poll(gap).toBeLessThanOrEqual(1);
  await expect(page.getByRole("button", { name: "맨 아래로" })).toHaveCount(0);
});
