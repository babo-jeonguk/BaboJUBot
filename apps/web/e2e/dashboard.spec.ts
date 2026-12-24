import { expect, type APIRequestContext, type Locator } from "@playwright/test";
import { withServerClock } from "./support/isolated-server.ts";
import {
  goalInput,
  readState,
  firstRunCompleted,
} from "./support/organization.ts";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { openWithLiveEvents } from "./support/live-events.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

// 기록 시각과 대시보드 기준 시각은 모두 멈춘 서버 시계이고, 브라우저 시간대는 서버가 자르는 시간대와 같게 정한다.
// 날짜·오늘은 서버 응답(`days`)이 정하고 브라우저 시계는 쓰지 않으므로 브라우저 시계는 고정하지 않는다(apps/web/src/dashboard-query.test.ts).
const timeZone = "Asia/Seoul";
const dayBefore = "2026-03-09";
const day = "2026-03-10";
const nextDay = "2026-03-11";
const beforeMidnight = "2026-03-10T14:59:00.000Z"; // 서울 3/10 23:59:00
const afterMidnight = "2026-03-10T15:00:01.000Z"; // 서울 3/11 00:00:01, UTC로는 아직 3/10
const test = withServerClock(beforeMidnight);
test.use({ timezoneId: timeZone });

const bar = (chart: Locator, date: string) =>
  chart.locator(`[data-date="${date}"]`);
const label = (date: string) =>
  `${Number(date.slice(5, 7))}/${Number(date.slice(8))}`;
const started = (
  date: string,
  { completed = 0, failed = 0, cancelled = 0, running = 0 }
) =>
  `${label(date)}: 완료 ${completed}, 실패 ${failed}, 취소됨 ${cancelled}, 서버 재시작 0, 실행 중 ${running}`;
const rate = (completed: number, total: number, cancelled = 0) =>
  total
    ? `${Math.round((completed / total) * 100)}% (완료 ${completed} / ${total}, 취소 ${cancelled} · 서버 재시작 0 제외)`
    : `— (완료·실패 없음, 취소 ${cancelled} · 서버 재시작 0 제외)`;

async function createOrganization(
  owner: TieredOwner,
  request: APIRequestContext,
  name: string
) {
  const created = await request.post("/api/organizations", {
    data: { name, ...goalInput },
  });
  expect(created.status()).toBe(201);
  const org = (await created.json()) as {
    id: string;
    agents: { id: string; role: string }[];
  };
  const leadId = org.agents.find((a) => a.role === "lead")!.id;
  const api = (path: string) => `/api/organizations/${org.id}${path}`;
  await firstRunCompleted(owner, request, org.id);
  const say = async (body: string) =>
    expect(
      (await request.post(api("/messages"), { data: { body } })).status()
    ).toBe(201);
  return { id: org.id, name, leadId, api, say };
}

test("the dashboard and home follow a running agent, metrics and the 14 days live across midnight, and the activity filters by agent", async ({
  page,
  context,
  server,
  owner,
}) => {
  const at = (path: string) => new URL(path, server.url).href;
  const org = await createOrganization(
    owner,
    server.request,
    "대시보드 E2E 조직"
  );
  const other = await createOrganization(
    owner,
    server.request,
    "옆 대시보드 E2E 조직"
  );
  await openWithLiveEvents(owner, page, at(`/orgs/${org.id}/dashboard`));
  const home = await context.newPage();
  await home.setViewportSize({ width: 390, height: 844 });
  await openWithLiveEvents(owner, home, at("/"));

  const running = page.getByRole("region", { name: "실행 중인 에이전트" });
  await expect(running).toContainText("지금 실행 중인 에이전트가 없습니다");
  await expect(page.getByTestId("metric-success")).toContainText("100%");
  await expect(page.getByTestId("metric-success")).toContainText(
    "완료 1 · 실패 0"
  );
  const runChart = page.getByRole("figure", { name: "실행 시도" });
  const rateChart = page.getByRole("figure", { name: "실행 성공률" });
  const serverDays = async () =>
    (
      await readState<{ timeZone: string; days: { date: string }[] }>(
        server.request,
        org.api(`/dashboard?timeZone=${encodeURIComponent(timeZone)}`)
      )
    ).days.map((d) => d.date);
  const shownDays = (chart: Locator) =>
    chart
      .locator("[data-date]")
      .evaluateAll((bars) => bars.map((b) => b.getAttribute("data-date")));
  const daysBeforeMidnight = await serverDays();
  expect(daysBeforeMidnight).toHaveLength(14);
  expect(daysBeforeMidnight.at(-1)).toBe(day);
  await expect.poll(() => shownDays(runChart)).toEqual(daysBeforeMidnight);
  await expect.poll(() => shownDays(rateChart)).toEqual(daysBeforeMidnight);

  // 가짜 Lead는 `실행 유지 연습` 부탁을 받으면 취소될 때까지 실행 시도를 끝내지 않는다.
  await org.say("실행 유지 연습");
  const card = running.locator(`[data-agent-id="${org.leadId}"]`);
  await expect(card).toContainText("Research Lead");
  await expect(card).toContainText("실행 중");
  await expect(running.getByTestId("running-agent-counts")).toHaveText(
    "실행 중 1"
  );
  await expect(page.getByTestId("metric-runs")).toContainText("실행 중 1");
  await expect(bar(runChart, day)).toHaveAttribute(
    "aria-label",
    started(day, { completed: 1, running: 1 })
  );
  // 키보드는 막대를 들르지 않고 `숫자로 보기` 표에서 같은 값을 읽는다(keyboard-a11y.spec.ts).
  await bar(runChart, day).hover();
  await expect(runChart.getByRole("tooltip")).toContainText(
    `${label(day)} (오늘)`
  );
  await expect(
    page
      .getByRole("region", { name: "최근 활동" })
      .locator('[data-event-type="run.started"]')
      .first()
  ).toBeVisible();

  const orgCard = (id: string) =>
    home.getByRole("main").locator(`section[data-org-id="${id}"]`);
  const homeCard = orgCard(org.id);
  await expect(homeCard.getByTestId("room-headcount")).toHaveText(/^작업 중 1/);
  await expect(orgCard(other.id).getByTestId("room-headcount")).toHaveText(
    /^작업 중 0/
  );
  const overview = await readState<{
    runs: { running: number; cancelling: number };
  }>(server.request, "/api/overview");
  await expect(home.getByTestId("running-run-count")).toHaveText(
    String(overview.runs.running - overview.runs.cancelling)
  );

  const otherTab = await context.newPage();
  await otherTab.goto(at(`/orgs/${other.id}/dashboard`));
  await expect(
    otherTab.getByRole("region", { name: "실행 중인 에이전트" })
  ).toContainText("지금 실행 중인 에이전트가 없습니다");
  await otherTab.close();

  // 조직 생성 Event는 에이전트에 귀속되지 않아 에이전트 필터에서 빠진다.
  await card.getByRole("link", { name: "활동 보기" }).click();
  await expect(page).toHaveURL(new RegExp(`/activity\\?agent=${org.leadId}$`));
  await expect(page.getByLabel("에이전트")).toHaveValue(org.leadId);
  const stream = page.getByRole("list", { name: "활동 stream" });
  // 생성으로 깨어난 첫 실행 시도와 지금 실행 중인 실행 시도다.
  await expect(stream.locator('[data-event-type="run.started"]')).toHaveCount(
    2
  );
  await expect(
    stream.locator('[data-event-type="organization.created"]')
  ).toHaveCount(0);
  await page.getByLabel("에이전트").selectOption("");
  await expect(page).toHaveURL(new RegExp(`/orgs/${org.id}/activity$`));
  await expect(
    stream.locator('[data-event-type="organization.created"]')
  ).toHaveCount(1);
  await page.goBack();
  await page.goto(at(`/orgs/${org.id}/dashboard`));

  expect(
    (
      await server.request.post(org.api(`/agents/${org.leadId}/pause`), {
        data: {},
      })
    ).status()
  ).toBe(200);
  await expect(running).toContainText("지금 실행 중인 에이전트가 없습니다");
  await expect(page.getByTestId("metric-runs")).toContainText("취소됨 1");
  await expect(homeCard.getByTestId("room-headcount")).toHaveText(/^작업 중 0/);
  await server.request.post(org.api(`/agents/${org.leadId}/resume`), {
    data: {},
  });

  await expect(page.getByTestId("metric-success")).toContainText("100%");
  await expect(bar(rateChart, day)).toHaveAttribute(
    "aria-label",
    `${label(day)}: ${rate(1, 1, 1)}`
  );
  await expect(bar(rateChart, dayBefore)).toHaveAttribute(
    "aria-label",
    `${label(dayBefore)}: ${rate(0, 0)}`
  );

  // 자정 뒤 끝난 실패·완료는 3/11에 든다. 자정 전(3/10)의 결과를 오늘(3/11)에 합치면 3/11 막대가 틀린다.
  await server.setNow(afterMidnight);
  await org.say("실패 연습");
  await expect(page.getByTestId("metric-success")).toContainText("50%");
  await expect(page.getByTestId("metric-success")).toContainText(
    "완료 1 · 실패 1"
  );
  const daysAfterMidnight = await serverDays();
  expect(daysAfterMidnight).toEqual([...daysBeforeMidnight.slice(1), nextDay]);
  await expect.poll(() => shownDays(rateChart)).toEqual(daysAfterMidnight);
  await expect(bar(rateChart, nextDay)).toHaveAttribute(
    "aria-label",
    `${label(nextDay)}: ${rate(0, 1)}`
  );
  await org.say("안녕하세요");
  await expect(page.getByTestId("metric-success")).toContainText("67%");
  await expect(page.getByTestId("metric-success")).toContainText(
    "완료 2 · 실패 1"
  );
  await expect(bar(rateChart, nextDay)).toHaveAttribute(
    "aria-label",
    `${label(nextDay)}: ${rate(1, 2)}`
  );
  await expect(bar(rateChart, day)).toHaveAttribute(
    "aria-label",
    `${label(day)}: ${rate(1, 1, 1)}`
  );
  await expect(bar(rateChart, dayBefore)).toHaveAttribute(
    "aria-label",
    `${label(dayBefore)}: ${rate(0, 0)}`
  );
  await expect(bar(runChart, day)).toHaveAttribute(
    "aria-label",
    started(day, { completed: 1, cancelled: 1 })
  );
  await expect(bar(runChart, nextDay)).toHaveAttribute(
    "aria-label",
    started(nextDay, { completed: 1, failed: 1 })
  );
  await bar(runChart, nextDay).hover();
  await expect(runChart.getByRole("tooltip")).toContainText(
    `${label(nextDay)} (오늘)`
  );
  await rateChart.getByText("숫자로 보기").click();
  const rateRow = (date: string) =>
    rateChart.getByRole("row").filter({ hasText: date });
  await expect(rateChart.getByRole("row").nth(1)).toContainText(nextDay);
  await expect(rateRow(nextDay)).toContainText(rate(1, 2));
  await expect(rateRow(day)).toContainText(rate(1, 1, 1));
  await expect(rateRow(dayBefore)).toContainText(rate(0, 0));

  // UTC로는 서울 자정 전후의 기록이 모두 3/10이다.
  const unknownZone = await context.newPage();
  await unknownZone.route(
    (url) =>
      url.pathname === org.api("/dashboard") &&
      url.searchParams.has("timeZone") &&
      url.searchParams.get("timeZone") !== "UTC",
    (route) =>
      route.request().method() === "GET"
        ? route.fulfill({
            status: 422,
            contentType: "application/json",
            body: JSON.stringify({ error: { code: "invalid_time_zone" } }),
          })
        : route.fallback()
  );
  await unknownZone.goto(at(`/orgs/${org.id}/dashboard`));
  await expect(
    unknownZone.getByRole("region", { name: "14일 차트" })
  ).toContainText("UTC 기준");
  await expect(unknownZone.getByTestId("metric-success")).toContainText("67%");
  const utcRate = unknownZone.getByRole("figure", { name: "실행 성공률" });
  await expect(utcRate.locator("[data-date]").last()).toHaveAttribute(
    "data-date",
    day
  );
  await expect(bar(utcRate, day)).toHaveAttribute(
    "aria-label",
    `${label(day)}: ${rate(2, 3, 1)}`
  );
  await unknownZone.close();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId("metric-runs")).toBeVisible();
  await expectNoHorizontalOverflow(page);
});
