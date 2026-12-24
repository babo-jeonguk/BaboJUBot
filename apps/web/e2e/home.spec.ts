import { expect, type Page } from "@playwright/test";
import { openWithLiveEvents } from "./support/live-events.ts";
import { expectNoHorizontalOverflow, settled } from "./support/layout.ts";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import {
  createSettledOrganization,
  firstApprovalId,
  heldRuns,
  initialTasksCompleted,
  messageAnswered,
  organizationState,
  readState,
  sentMessage,
} from "./support/organization.ts";
import { test } from "./support/owner.ts";

type Agent = { id: string; name: string; role: string };

/** 다른 spec이 남긴 조직이 있으므로 화면 확인은 이 조직들의 방으로 좁힌다. */
async function createOrganization(
  owner: TieredOwner,
  page: Page,
  name: string
) {
  const { id } = await createSettledOrganization(owner, page, name, {
    goal: `${name} 목표`,
    completionCriteria: "근거 메모",
  });
  const api = (path: string) => `/api/organizations/${id}${path}`;
  const get = <T>(path: string) => readState<T>(page.request, api(path));
  const say = async (body: string) =>
    sentMessage(await page.request.post(api("/messages"), { data: { body } }));
  const approvalId = await firstApprovalId(owner, page.request, id);
  return {
    id,
    name,
    api,
    get,
    say,
    agents: async () => (await get<{ agents: Agent[] }>("")).agents,
    async approve() {
      expect(
        (
          await page.request.post(api(`/approvals/${approvalId}/decision`), {
            data: { decision: "approve" },
          })
        ).ok()
      ).toBe(true);
      await reportsHandled(owner, page, id);
    },
    /** 이어서 부르면 부탁이 앞의 실행에 묶이지 않도록, 부탁을 받은 실행이 끝난 뒤에 돌아온다. */
    async addWorker() {
      const before = (await this.agents()).length;
      await messageAnswered(owner, page.request, id, await say("작업자 추가"));
      expect(await this.agents()).toHaveLength(before + 1);
    },
  };
}

/**
 * 초기 작업 둘의 완료를 전달받은 Lead의 실행이 모두 끝나기를 기다린다. 그 전에는 Lead가 아직 일하거나 곧 일을 시작하므로, 쉬는 자리와
 * 뒤에 시킨 일의 마지막 실행이 시험이 보려는 것이 아니다.
 */
async function reportsHandled(
  owner: TieredOwner,
  page: Page,
  organizationId: string
) {
  const at = { request: page.request, organizationId };
  const tasks = await initialTasksCompleted(owner, at.request, organizationId);
  type Handled = {
    id: string;
    status: string;
    wakeReasons: { kind: string; taskId?: string }[];
  };
  await organizationState(
    owner,
    "WEB_RUN_STATE",
    at,
    async (read) => {
      const runs: Handled[] = [];
      for (const { id } of await read<{ id: string }[]>("/runs"))
        runs.push(await read<Handled>(`/runs/${id}`));
      return runs;
    },
    (runs) =>
      tasks.every((task) =>
        runs.some(
          (run) =>
            run.status === "completed" &&
            run.wakeReasons.some(
              (r) => r.kind === "task_completed" && r.taskId === task.id
            )
        )
      )
  );
}
type Org = Awaited<ReturnType<typeof createOrganization>>;

test("the home is a lobby of rooms in creation order: attention shows in place, resting agents sit in the lounge, a working agent tells its task on hover, and big teams take the full width", async ({
  page,
  owner,
}) => {
  const first = await createOrganization(owner, page, "홈 E2E 먼저 만든 방");
  await first.approve();
  const second = await createOrganization(owner, page, "홈 E2E 다음 방");
  await second.approve();
  const later = await createOrganization(
    owner,
    page,
    "홈 E2E 승인 기다리는 방"
  );
  const closed = await createOrganization(owner, page, "홈 E2E 중단한 방");
  expect(
    (await page.request.post(closed.api("/stop"), { data: {} })).ok()
  ).toBe(true);

  await page.setViewportSize({ width: 1440, height: 900 });
  await openWithLiveEvents(owner, page, "/");
  const main = page.getByRole("main");
  const room = (org: Org) => main.locator(`section[data-org-id="${org.id}"]`);
  const order = async () => {
    const ids = await main
      .locator("section[data-org-id]")
      .evaluateAll((s) => s.map((e) => e.getAttribute("data-org-id")));
    return [first, second, later].map((o) => ids.indexOf(o.id));
  };

  await expect(room(later)).toBeVisible();
  const [a, b, c] = await order();
  expect(a).toBeGreaterThanOrEqual(0);
  expect(a).toBeLessThan(b!);
  expect(b).toBeLessThan(c!);
  await expect(room(later).getByTestId("decision-bubble")).toHaveText(
    "?계획 승인"
  );
  await expect(room(later).getByTestId("organization-attention")).toHaveText(
    "주의 1"
  );
  await expect(room(later)).toContainText("승인 대기");
  await expect(room(later)).toContainText(`${later.name} 목표`);
  await expect(
    room(later).getByRole("link", { name: /계획 승인 기다림$/ })
  ).toBeVisible();
  await expect(room(first).getByTestId("decision-bubble")).toHaveCount(0);
  await expect(room(first).getByTestId("organization-attention")).toHaveCount(
    0
  );
  await expect(
    room(first).getByTestId("organization-last-activity")
  ).toHaveText(/방금|분 전/);

  const workers = (await first.agents()).filter((w) => w.role === "worker");
  const lounge = room(first).getByRole("group", { name: "라운지" });
  for (const w of workers)
    await expect(
      lounge.getByRole("link", { name: `${w.name} · 쉬는 중` })
    ).toBeVisible();
  await expect(room(first).getByTestId("room-headcount")).toHaveText(
    new RegExp(`^작업 중 0\\s*/ ${workers.length + 1}명$`)
  );

  const [task] =
    await first.get<{ id: string; title: string; assigneeAgentId: string }[]>(
      "/tasks"
    );
  const worker = workers.find((w) => w.id === task!.assigneeAgentId)!;
  await heldRuns(owner, page.request, first.id).holdTask(task!.id);
  const seat = room(first).getByRole("link", {
    name: `${worker.name} · 작업 중`,
  });
  await expect(seat).toBeVisible();
  await expect(
    lounge.getByRole("link", { name: `${worker.name} · 쉬는 중` })
  ).toHaveCount(0);
  await expect(room(first).getByTestId("room-headcount")).toHaveText(
    /^작업 중 1/
  );
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await seat.hover();
  await expect(page.getByRole("tooltip")).toHaveText(task!.title);
  await main.getByTestId("organization-count").hover();
  await expect(page.getByRole("tooltip", { name: task!.title })).toHaveCount(0);
  await seat.focus();
  await expect(page.getByRole("tooltip")).toHaveText(task!.title);
  await seat.blur();

  await second.say("실패 연습");
  await expect(room(second).getByTestId("organization-attention")).toHaveText(
    "주의 1"
  );
  await expect(
    room(second).getByRole("link", { name: /· 마지막 실행 실패$/ })
  ).toBeVisible();
  expect(await order()).toEqual([a, b, c]);

  // 여섯 명(Lead 포함)까지는 반 폭에 한 줄로 앉고, 일곱 명이 되면 한 줄 전체를 쓴다.
  for (let n = workers.length + 1; n < 6; n++) await first.addWorker();
  const grid = main.locator(".room-grid").first();
  const widthOf = async () => {
    const [box, all] = await Promise.all([
      room(first).boundingBox(),
      grid.boundingBox(),
    ]);
    return box!.width / all!.width;
  };
  await expect(room(first).getByTestId("room-headcount")).toHaveText(/ 6명$/);
  // 새 자리는 다음 그리기에서 놓인다. 7명일 때처럼 자리 잡을 때까지 다시 잰다.
  await expect.poll(widthOf).toBeLessThan(0.55);
  const tops = await settled(() =>
    room(first)
      .locator(".room-desks .seat")
      .evaluateAll((seats) =>
        seats.map((s) => Math.round(s.getBoundingClientRect().top))
      )
  );
  expect(tops).toHaveLength(5);
  expect(new Set(tops).size).toBe(1);
  await first.addWorker();
  await expect(room(first).getByTestId("room-headcount")).toHaveText(/ 7명$/);
  await expect.poll(widthOf).toBeGreaterThan(0.95);
  expect(await order()).toEqual([a, b, c]);

  const closedToggle = main.locator("summary", { hasText: "끝난 조직" });
  await expect(room(closed)).toBeHidden();
  await expect(
    closedToggle.getByTestId("closed-organization-count")
  ).toHaveText(/^[1-9]\d*$/);
  await closedToggle.click();
  await expect(room(closed)).toBeVisible();
  await expect(room(closed)).toContainText("중단됨");
  await expect(room(closed)).toHaveAttribute("data-mode", "closed");

  await main.getByRole("button", { name: /^주의 필요 \d+개/ }).click();
  const inbox = page.getByRole("complementary", { name: "Inbox" });
  await expect(inbox).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  // 붙은 Inbox 닫힘과 좁은 화면 배치는 다음 frame의 media query 변화로 그려진다. 닫힌 뒤에 잰다.
  await expect(inbox).toBeHidden();
  await expect(room(later)).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.setViewportSize({ width: 1440, height: 900 });

  await room(first)
    .getByRole("link", { name: /홈 E2E 먼저 만든 방/ })
    .click();
  await expect(page).toHaveURL(new RegExp(`/orgs/${first.id}$`));
  await page.goBack();
  await room(first)
    .getByRole("link", { name: `${worker.name} · 작업 중` })
    .click();
  await expect(page).toHaveURL(
    new RegExp(`/orgs/${first.id}/agents/${worker.id}$`)
  );
});
