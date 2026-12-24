import { expect, type Page } from "@playwright/test";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import {
  createSettledOrganization,
  heldRuns,
  leadComposer,
  readState,
  sentMessage,
  organizationState,
} from "./support/organization.ts";
import { openWithLiveEvents } from "./support/live-events.ts";
import { test } from "./support/owner.ts";
import { routeWork } from "./support/route-work.ts";

async function createOrganization(
  owner: Pick<TieredOwner, "step">,
  page: Page,
  name: string
) {
  const org = await createSettledOrganization(owner, page, name);
  const leadId = org.agents.find((a) => a.role === "lead")!.id;
  const api = (path: string) => `/api/organizations/${org.id}${path}`;
  /** 그 메시지가 전달된 실행 시도(대화의 가장 최근 쪽에 있는 것). 아직이면 null. */
  const delivered = async (messageId: string) => {
    const { messages } = await readState<{
      messages: { id: string; deliveredToRunId: string | null }[];
    }>(page.request, api("/messages"));
    return messages.find((m) => m.id === messageId)?.deliveredToRunId ?? null;
  };
  return { id: org.id, leadId, api, delivered };
}

/** 그 메시지가 어느 실행 시도에 전달될 때까지 기다린다. */
async function messageDelivered(
  owner: Pick<TieredOwner, "step">,
  page: Page,
  organizationId: string,
  messageId: string
) {
  await organizationState(
    owner,
    "WEB_MESSAGE_STATE",
    { request: page.request, organizationId },
    (get) =>
      get<{
        messages: { id: string; deliveredToRunId: string | null }[];
      }>("/messages"),
    ({ messages }) =>
      (messages.find((m) => m.id === messageId)?.deliveredToRunId ?? null) !==
      null
  );
}

test("the owner pauses the organization from the dashboard, sees it in another tab, and resumes it to deliver what waited", async ({
  page,
  context,
  owner,
}) => {
  const org = await createOrganization(owner, page, "일시정지 E2E 조직");
  await openWithLiveEvents(owner, page, `/orgs/${org.id}/dashboard`);
  const other = await context.newPage();
  await other.setViewportSize({ width: 390, height: 844 });
  await openWithLiveEvents(owner, other, `/orgs/${org.id}/dashboard`);
  const controls = (p: Page) => p.getByRole("region", { name: "조직 제어" });

  await controls(page)
    .getByRole("button", { name: /일시정지/ })
    .click();
  for (const p of [page, other]) {
    await expect(
      controls(p).getByRole("button", { name: /재개/ })
    ).toBeVisible();
    await expect(p.getByTestId("org-stage")).toHaveAttribute(
      "title",
      "승인 대기에서 멈춤"
    );
  }

  const waiting = await sentMessage(
    await page.request.post(org.api("/messages"), {
      data: { body: "멈춘 동안 보낸 메시지" },
    })
  );
  await other.goto(`/orgs/${org.id}/chat`);
  await expect(
    leadComposer(other).getByText("조직이 일시정지 중입니다")
  ).toBeVisible();
  await expect(other.getByTestId("queued-message")).toHaveText([
    "멈춘 동안 보낸 메시지",
  ]);
  expect(await org.delivered(waiting.id)).toBeNull();

  await controls(page).getByRole("button", { name: /재개/ }).click();
  await expect(page.getByTestId("org-stage")).toHaveText("승인 대기");
  await expect(
    other.locator('[data-author="owner"]').getByRole("link", {
      name: "✓ 전달됨",
    })
  ).toBeVisible();
  await expect(other.getByTestId("queued-message")).toHaveCount(0);
});

test("stopping asks once more and then leaves every control disabled", async ({
  page,
  owner,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const org = await createOrganization(owner, page, "중단 E2E 조직");
  await openWithLiveEvents(owner, page, `/orgs/${org.id}/dashboard`);
  const controls = page.getByRole("region", { name: "조직 제어" });

  await controls.getByRole("button", { name: /중단/ }).click();
  const confirm = controls.getByRole("group", { name: "조직을 중단할까요?" });
  await expect(confirm).toContainText("되돌릴 수 없습니다");
  await expect(confirm.getByRole("button", { name: "취소" })).toBeFocused();
  await confirm.getByRole("button", { name: "취소" }).click();
  await expect(confirm).toHaveCount(0);

  await controls.getByRole("button", { name: /중단/ }).click();
  await confirm.getByRole("button", { name: "중단", exact: true }).click();
  await expect(page.getByTestId("org-stage")).toHaveText("중단됨");
  await expect(
    controls.getByRole("button", { name: /일시정지/ })
  ).toBeDisabled();
  await expect(controls.getByRole("button", { name: /중단/ })).toBeDisabled();

  await page.goto(`/orgs/${org.id}/agents/${org.leadId}`);
  await expect(
    page.getByRole("button", { name: /에이전트 일시정지/ })
  ).toBeDisabled();
});

test("pausing one agent from its detail page holds its messages until it resumes", async ({
  page,
  owner,
}) => {
  const org = await createOrganization(
    owner,
    page,
    "에이전트 일시정지 E2E 조직"
  );
  await openWithLiveEvents(owner, page, `/orgs/${org.id}/agents/${org.leadId}`);
  const control = page.getByRole("region", { name: "에이전트 제어" });

  await control.getByRole("button", { name: /에이전트 일시정지/ }).click();
  await expect(
    control.getByRole("button", { name: /에이전트 재개/ })
  ).toBeVisible();
  // 레일에는 다른 spec이 멈춰 둔 조직의 `일시정지`도 보이므로 본문에서 찾는다.
  await expect(
    page.getByRole("main").getByText("일시정지", { exact: true })
  ).toBeVisible();
  const waiting = await sentMessage(
    await page.request.post(org.api("/messages"), {
      data: { body: "Lead가 멈춘 동안 보낸 메시지" },
    })
  );
  const detail = await readState<{ stage: string }>(page.request, org.api(""));
  expect(detail.stage).toBe("awaiting_approval");
  expect(await org.delivered(waiting.id)).toBeNull();

  await control.getByRole("button", { name: /에이전트 재개/ }).click();
  await expect(
    control.getByRole("button", { name: /에이전트 일시정지/ })
  ).toBeVisible();
  await messageDelivered(owner, page, org.id, waiting.id);
});

type ListedRun = {
  id: string;
  status: string;
  cancelReason: string | null;
};

const latestRun = async (page: Page, org: { api: (path: string) => string }) =>
  (await readState<ListedRun[]>(page.request, org.api("/runs")))[0];

test("the Lead chat composer follows the Lead: send when idle, stop while running, interrupt-and-send or queue with text", async ({
  page,
  owner,
}) => {
  const org = await createOrganization(owner, page, "입력창 버튼 E2E 조직");
  await openWithLiveEvents(owner, page, `/orgs/${org.id}/chat`);
  const input = page.getByLabel("Lead에게 보낼 메시지");
  const send = page.getByRole("button", { name: "보내기", exact: true });
  const stop = page.getByRole("button", { name: "실행 중단" });
  const interrupt = page.getByRole("button", { name: "중단하고 보내기" });
  const queue = page.getByRole("button", { name: "줄 세우기" });
  const ownerMessages = page.locator('[data-author="owner"]');

  await expect(send).toBeDisabled();
  await expect(stop).toHaveCount(0);
  await expect(queue).toHaveCount(0);

  const held = heldRuns(owner, page.request, org.id);
  await held.holdLead();
  await expect(stop).toBeVisible();
  await expect(send).toHaveCount(0);
  await expect(ownerMessages.getByText("실행 유지 연습")).toHaveCount(1);
  const messagesBefore = await ownerMessages.count();
  const stopping = await latestRun(page, org);
  expect(stopping).toMatchObject({ status: "running" });
  await stop.click();
  await expect(send).toBeVisible();
  await organizationState(
    owner,
    "WEB_RUN_STATE",
    { request: page.request, organizationId: org.id },
    (get) => get<ListedRun>(`/runs/${stopping!.id}`),
    (run) =>
      run.status === "cancelled" && run.cancelReason === "owner_interrupt"
  );
  await expect(ownerMessages).toHaveCount(messagesBefore);
  const events = (await (
    await page.request.get(org.api("/events"))
  ).json()) as { type: string; payload: { messageId?: string | null } }[];
  expect(
    events.filter((e) => e.type === "agent.interrupted").map((e) => e.payload)
  ).toMatchObject([{ messageId: null }]);
  // 일시정지가 아니므로 다음 부탁은 평소처럼 실행 시도를 시작한다.
  await held.holdLead();
  await expect(stop).toBeVisible();

  const queued = page.getByTestId("queued-message");
  await input.fill("다음에 할 일 하나");
  await expect(interrupt).toBeVisible();
  await expect(queue).toBeVisible();
  await expect(stop).toHaveCount(0);
  await input.press("Enter");
  await expect(queued.getByText("다음에 할 일 하나")).toBeVisible();
  await expect(input).toHaveValue("");
  await input.fill("다음에 할 일 둘");
  await queue.click();
  await expect(queued.getByText("다음에 할 일 둘")).toBeVisible();
  await expect(ownerMessages.getByText(/다음에 할 일/)).toHaveCount(0);
  await expect(stop).toBeVisible();
  await expect(ownerMessages.getByText("중단하고 보냄")).toHaveCount(0);
  expect(await latestRun(page, org)).toMatchObject({
    status: "running",
    cancelReason: null,
  });

  const isMessages = (url: URL) =>
    url.pathname === `/api/organizations/${org.id}/messages`;
  await page.route(isMessages, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 500, body: "{}" })
      : route.continue()
  );
  await input.fill("방향을 바꿔 주세요");
  await interrupt.click();
  await expect(leadComposer(page).getByRole("alert")).toContainText(
    "보내지 못했습니다"
  );
  await expect(input).toHaveValue("방향을 바꿔 주세요");
  await page.unroute(isMessages);

  await interrupt.click();
  await expect(ownerMessages.getByText("중단하고 보냄")).toHaveCount(1);
  await expect(input).toHaveValue("");
  // 더해지는 넷은 두 번째 실행 유지 부탁, 줄 선 메시지 둘, 중단하고 보낸 메시지다.
  await expect(
    ownerMessages.getByRole("link", { name: "✓ 전달됨" })
  ).toHaveCount(messagesBefore + 4);
  await expect(queued).toHaveCount(0);
  await expect(send).toBeVisible();
  const order = await deliveryOrder(page, org);
  expect(order("방향을 바꿔 주세요")).toBeLessThan(order("다음에 할 일 하나"));
  expect(order("다음에 할 일 하나")).toBe(order("다음에 할 일 둘"));
});

/** 메시지 본문 → 그 메시지를 받은 실행 시도의 순서 번호. 먼저 시작한 실행 시도가 작다. 실행 시도 목록은 최근 것부터이므로 뒤집어 센다. */
async function deliveryOrder(
  page: Page,
  org: { api: (path: string) => string }
) {
  const { messages } = (await (
    await page.request.get(org.api("/messages"))
  ).json()) as {
    messages: { body: string; deliveredToRunId: string | null }[];
  };
  const runIds = (
    (await (await page.request.get(org.api("/runs"))).json()) as {
      id: string;
    }[]
  )
    .map((r) => r.id)
    .reverse();
  return (body: string) => {
    const runId = messages.find((m) => m.body === body)?.deliveredToRunId;
    expect(runId, body).toBeTruthy();
    return runIds.indexOf(runId!);
  };
}

test("queued messages wait above the composer where the owner can edit one in place, pull one back, cancel one, or send one now", async ({
  page,
  owner,
}) => {
  const org = await createOrganization(owner, page, "줄 세운 메시지 E2E 조직");
  await openWithLiveEvents(owner, page, `/orgs/${org.id}/chat`);
  const input = page.getByLabel("Lead에게 보낼 메시지");
  const list = page.getByRole("region", { name: /줄 세운 메시지/ });
  const queued = list.getByTestId("queued-message");
  const item = (body: string) => queued.filter({ hasText: body });
  const ownerMessages = page.locator('[data-author="owner"]');
  await heldRuns(owner, page.request, org.id).holdLead();
  await expect(page.getByRole("button", { name: "실행 중단" })).toBeVisible();

  for (const body of ["첫 번째 줄", "두 번째 줄", "세 번째 줄"]) {
    await input.fill(body);
    await input.press("Enter");
    // 보내기가 끝나야 입력창이 비고 다음 보내기를 받는다.
    await expect(input).toHaveValue("");
  }
  await expect(list.getByRole("heading")).toHaveText("줄 세운 메시지 3/20");
  await expect(queued).toHaveText(["첫 번째 줄", "두 번째 줄", "세 번째 줄"]);
  await expect(ownerMessages.getByText(/번째 줄/)).toHaveCount(0);

  await item("세 번째 줄").hover();
  const edit = item("세 번째 줄").getByRole("button", { name: "고치기" });
  await expect(edit).toBeVisible();
  await edit.hover();
  await expect(page.getByRole("tooltip", { name: "고치기" })).toBeVisible();
  // tooltip이 위 항목의 버튼을 가리지 않게 닫는다.
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip")).toHaveCount(0);

  await item("두 번째 줄").hover();
  await item("두 번째 줄").getByRole("button", { name: "고치기" }).click();
  const editor = list.getByLabel("줄 세운 메시지 고치기");
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("두 번째 줄");
  await editor.fill("");
  await expect(list.getByRole("button", { name: "저장" })).toBeDisabled();
  await editor.press("Escape");
  await expect(editor).toHaveCount(0);
  await expect(queued).toHaveText(["첫 번째 줄", "두 번째 줄", "세 번째 줄"]);
  await item("두 번째 줄").hover();
  await item("두 번째 줄").getByRole("button", { name: "고치기" }).click();
  await editor.fill("두 번째 줄 고침");
  await editor.press("Shift+Enter");
  await editor.pressSequentially("둘째 줄");
  await editor.press("Enter");
  await expect(editor).toHaveCount(0);
  await expect(queued).toHaveText([
    "첫 번째 줄",
    "두 번째 줄 고침\n둘째 줄",
    "세 번째 줄",
  ]);

  await input.fill("쓰던 글");
  await input.press("ArrowUp");
  // 줄 수는 원래 3개라 그것만으로는 아무 일도 없었는지 모른다. 되돌리면 입력창이 바로 바뀌므로 입력창을 본다.
  await expect(input).toHaveValue("쓰던 글");
  await expect(queued).toHaveCount(3);
  await input.fill("");
  await input.press("ArrowUp");
  await expect(input).toHaveValue("세 번째 줄");
  await expect(queued).toHaveText(["첫 번째 줄", "두 번째 줄 고침\n둘째 줄"]);
  await input.press("Enter");
  await expect(input).toHaveValue("");

  await item("첫 번째 줄").hover();
  await item("첫 번째 줄").getByRole("button", { name: "취소" }).click();
  await expect(queued).toHaveText(["두 번째 줄 고침\n둘째 줄", "세 번째 줄"]);
  await input.fill("네 번째 줄");
  await input.press("Enter");
  await expect(input).toHaveValue("");
  await expect(queued).toHaveText([
    "두 번째 줄 고침\n둘째 줄",
    "세 번째 줄",
    "네 번째 줄",
  ]);

  await item("세 번째 줄").hover();
  await item("세 번째 줄").getByRole("button", { name: "지금 보내기" }).click();
  await expect(ownerMessages.filter({ hasText: "세 번째 줄" })).toContainText(
    "중단하고 보냄"
  );
  for (const body of ["두 번째 줄 고침", "네 번째 줄"])
    await expect(
      ownerMessages
        .filter({ hasText: body })
        .getByRole("link", { name: "✓ 전달됨" })
    ).toBeVisible();
  await expect(list).toHaveCount(0);
  const order = await deliveryOrder(page, org);
  expect(order("세 번째 줄")).toBeLessThan(order("두 번째 줄 고침\n둘째 줄"));
  expect(order("두 번째 줄 고침\n둘째 줄")).toBe(order("네 번째 줄"));
  await expect(ownerMessages.getByTestId("message-body")).toHaveText([
    "실행 유지 연습",
    "세 번째 줄",
    /^두 번째 줄 고침\s*둘째 줄$/,
    "네 번째 줄",
  ]);
  await expect(ownerMessages.getByText("첫 번째 줄")).toHaveCount(0);
  const events = (await (
    await page.request.get(org.api("/events"))
  ).json()) as { type: string }[];
  expect(events.filter((e) => e.type === "message.edited")).toHaveLength(1);
  expect(events.filter((e) => e.type === "message.withdrawn")).toHaveLength(2);
  expect(events.filter((e) => e.type === "message.sent_now")).toHaveLength(1);
});

test("messages held by a paused organization wait in the queue, can be edited, withdrawn, or sent now to be delivered first after resuming", async ({
  page,
  owner,
}) => {
  const org = await createOrganization(owner, page, "일시정지 줄 E2E 조직");
  await openWithLiveEvents(owner, page, `/orgs/${org.id}/chat`);
  expect(
    (await page.request.post(org.api("/pause"), { data: {} })).status()
  ).toBe(200);
  const input = page.getByLabel("Lead에게 보낼 메시지");
  const queued = page
    .getByRole("region", { name: /줄 세운 메시지/ })
    .getByTestId("queued-message");
  for (const body of ["멈춘 동안 하나", "멈춘 동안 둘", "멈춘 동안 셋"]) {
    await input.fill(body);
    await input.press("Enter");
    await expect(input).toHaveValue("");
  }
  await expect(queued).toHaveText([
    "멈춘 동안 하나",
    "멈춘 동안 둘",
    "멈춘 동안 셋",
  ]);
  await expect(
    leadComposer(page).getByText("조직이 일시정지 중입니다")
  ).toBeVisible();
  await input.fill("쓰는 중");
  await expect(
    page.getByRole("button", { name: "중단하고 보내기" })
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "보내기", exact: true })
  ).toBeVisible();
  await input.fill("");
  const listed = await readState<{ id: string; body: string }[]>(
    page.request,
    org.api("/queued-messages")
  );
  const queuedId = (body: string) => {
    const found = listed.find((m) => m.body === body);
    expect(found, body).toBeDefined();
    return found!.id;
  };
  const firstId = queuedId("멈춘 동안 하나");
  const secondId = queuedId("멈춘 동안 둘");
  await queued.first().hover();
  await queued.first().getByRole("button", { name: "취소" }).click();
  await expect(queued).toHaveText(["멈춘 동안 둘", "멈춘 동안 셋"]);

  await queued.last().hover();
  const sendNow = queued.last().getByRole("button", { name: "지금 보내기" });
  await expect(sendNow).toHaveAccessibleDescription("");
  await expect(queued.last().locator("p svg")).toHaveCount(0);
  await sendNow.click();
  await expect(queued.last().locator("p svg")).toBeVisible();
  await expect(sendNow).toHaveCount(0);
  await expect(
    queued.first().getByRole("button", { name: "지금 보내기" })
  ).toHaveCount(1);

  // 고치기를 저장하는 사이 재개로 실행 시도가 먼저 그 메시지를 받는 경우다.
  await queued.first().hover();
  await queued.first().getByRole("button", { name: "고치기" }).click();
  const editor = page.getByLabel("줄 세운 메시지 고치기");
  await editor.fill("멈춘 동안 둘 고침");
  const editPath = org.api(`/messages/${secondId}/edit`);
  const isEdit = (url: URL) => url.pathname === editPath;
  await page.route(
    isEdit,
    routeWork(owner, page, "the edit that loses to delivery").handler(
      async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        expect(
          (await page.request.post(org.api("/resume"), { data: {} })).status()
        ).toBe(200);
        await messageDelivered(owner, page, org.id, secondId);
        await route.continue();
      }
    )
  );
  await editor.press("Enter");
  await expect(
    page.getByTestId("toast").filter({ hasText: "이미 전달된 메시지입니다" })
  ).toBeVisible();
  await expect(queued).toHaveCount(0);
  // 재개 뒤 지금 보낸 메시지를 먼저 받으므로 대화에서 먼저 줄 세운 메시지보다 앞에 놓인다.
  await expect(
    page
      .locator('[data-author="owner"]')
      .filter({ hasText: /멈춘 동안 (둘|셋)/ })
      .getByTestId("message-body")
  ).toHaveText(["멈춘 동안 셋", "멈춘 동안 둘"]);
  expect(await org.delivered(firstId)).toBeNull();
  await page.unroute(isEdit);
});

test("a full queue shows its count against the cap and disables sending until one is withdrawn", async ({
  page,
  owner,
}) => {
  const org = await createOrganization(owner, page, "가득 찬 줄 E2E 조직");
  expect(
    (await page.request.post(org.api("/pause"), { data: {} })).status()
  ).toBe(200);
  for (let i = 1; i <= 20; i++)
    expect(
      (
        await page.request.post(org.api("/messages"), {
          data: { body: `줄 ${i}` },
        })
      ).status()
    ).toBe(201);
  await openWithLiveEvents(owner, page, `/orgs/${org.id}/chat`);
  const list = page.getByRole("region", { name: /줄 세운 메시지/ });
  const queued = list.getByTestId("queued-message");
  await expect(list.getByRole("heading")).toHaveText("줄 세운 메시지 20/20");
  await expect(queued).toHaveCount(20);
  const input = page.getByLabel("Lead에게 보낼 메시지");
  await input.fill("하나 더");
  const send = page.getByRole("button", { name: "보내기", exact: true });
  await expect(send).toBeDisabled();
  await input.press("Enter");
  await expect(input).toHaveValue("하나 더");

  await queued.first().hover();
  await queued.first().getByRole("button", { name: "취소" }).click();
  await expect(list.getByRole("heading")).toHaveText("줄 세운 메시지 19/20");
  await send.click();
  await expect(input).toHaveValue("");
  await expect(queued.last()).toHaveText("하나 더");
});

test("a conversation with nothing queued says the queue is full when other conversations filled the Lead's cap", async ({
  page,
  owner,
}) => {
  const org = await createOrganization(
    owner,
    page,
    "다른 대화로 찬 줄 E2E 조직"
  );
  expect(
    (await page.request.post(org.api("/pause"), { data: {} })).status()
  ).toBe(200);
  const started = await page.request.post(org.api("/conversations"), {
    data: { body: "새 대화의 첫 메시지" },
  });
  expect(started.status()).toBe(201);
  const { conversation, message } = (await started.json()) as {
    conversation: { id: string };
    message: { id: string };
  };
  expect(
    (
      await page.request.post(org.api(`/messages/${message.id}/withdraw`), {
        data: {},
      })
    ).status()
  ).toBe(200);
  for (let i = 1; i <= 20; i++)
    expect(
      (
        await page.request.post(org.api("/messages"), {
          data: { body: `줄 ${i}` },
        })
      ).status()
    ).toBe(201);

  await openWithLiveEvents(
    owner,
    page,
    `/orgs/${org.id}/chat/${conversation.id}`
  );
  await expect(page.getByTestId("queued-message")).toHaveCount(0);
  await expect(
    leadComposer(page).getByText(
      "다른 대화에 줄 세운 메시지가 가득 찼습니다 · 20/20"
    )
  ).toBeVisible();
  await page.getByLabel("Lead에게 보낼 메시지").fill("하나 더");
  await expect(
    page.getByRole("button", { name: "보내기", exact: true })
  ).toBeDisabled();
});

test("the Lead chat stops taking messages when another tab stops the organization, but queued ones can still be cancelled", async ({
  page,
  owner,
}) => {
  const org = await createOrganization(owner, page, "다른 탭 중단 E2E 조직");
  await openWithLiveEvents(owner, page, `/orgs/${org.id}/chat`);
  const input = page.getByLabel("Lead에게 보낼 메시지");
  await heldRuns(owner, page.request, org.id).holdLead();
  await input.fill("중단 전에 줄 세운 메시지");
  await expect(
    page.getByRole("button", { name: "중단하고 보내기" })
  ).toBeVisible();
  await input.press("Enter");
  await expect(input).toHaveValue("");
  const queued = page.getByTestId("queued-message");
  await expect(queued).toHaveText(["중단 전에 줄 세운 메시지"]);

  expect(
    (await page.request.post(org.api("/stop"), { data: {} })).status()
  ).toBe(200);
  await expect(page.getByTestId("composer-closed")).toHaveText("중단된 조직");
  await expect(input).toHaveCount(0);
  await expect(page.getByRole("button", { name: "새 대화" })).toBeDisabled();
  expect(
    (
      await page.request.post(org.api("/messages"), {
        data: { body: "끝난 뒤" },
      })
    ).status()
  ).toBe(409);

  await queued.hover();
  await expect(queued.getByRole("button", { name: "취소" })).toBeVisible();
  await expect(queued.getByRole("button", { name: "고치기" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "지금 보내기" })).toHaveCount(
    0
  );
  await queued.getByRole("button", { name: "취소" }).click();
  await expect(queued).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
});
