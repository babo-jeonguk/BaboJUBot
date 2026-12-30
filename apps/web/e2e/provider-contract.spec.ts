import { present } from "@babojubot/contracts/testing";
import { runSummaryListSchema } from "@babojubot/contracts";
import { expect, type Page } from "@playwright/test";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { openWithLiveEvents } from "./support/live-events.ts";
import {
  createdOrganization,
  heldRuns,
  readState,
  firstRunCompleted,
} from "./support/organization.ts";
import { test } from "./support/owner.ts";
import { routeWork } from "./support/route-work.ts";

// E2E 서버의 `fake`는 끼워 넣기를 하고 준비됨이며, `fake-2`는 끼워 넣기를 못 하고 제품 로그인이 없어 준비안됨이다
// (global-setup.ts `BABOJUBOT_FAKE_PROVIDER_SETTINGS`).

async function createOrganization(
  owner: Pick<TieredOwner, "step">,
  page: Page,
  name: string,
  provider: string
) {
  const org = await createdOrganization(owner, page.request, {
    name,
    lead: { provider, model: null },
  });
  const api = (path: string) => `/api/organizations/${org.id}${path}`;
  const runList = () =>
    readState(page.request, api("/runs"), runSummaryListSchema);
  await firstRunCompleted(owner, page.request, org.id);
  return { id: org.id, api, runList };
}

test("the global settings show each connection's readiness with a recheck, and a login command only for a missing product login", async ({
  page,
  owner,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openWithLiveEvents(owner, page, "/settings");
  const providers = page.getByRole("region", { name: "프로바이더" });
  const row = (name: string) =>
    providers.getByRole("listitem", { name, exact: true });

  const fake = row("가짜 프로바이더");
  await expect(fake.getByTestId("readiness-badge")).toHaveText("✓준비됨");
  await expect(fake.getByTestId("readiness-reason")).toHaveCount(0);
  await expect(
    fake.getByRole("button", { name: "가짜 프로바이더 다시 확인" })
  ).toBeVisible();
  await expect(
    fake.getByRole("button", { name: /로그인 명령 복사/ })
  ).toHaveCount(0);

  const fake2 = row("가짜 프로바이더 2");
  await expect(fake2.getByTestId("readiness-badge")).toHaveText("!준비안됨");
  await expect(fake2.getByTestId("readiness-reason")).toHaveText(
    "제품 로그인 없음"
  );
  const copy = fake2.getByRole("button", {
    name: "가짜 프로바이더 2 로그인 명령 복사",
  });
  await expect(copy).toBeVisible();

  const routes = routeWork(owner, page, "the held readiness check");
  const held = routes.hold();
  await page.route(
    "**/api/providers/fake-2/readiness",
    routes.handler(async (route) => {
      await held.released();
      await route.continue();
    })
  );
  await fake2
    .getByRole("button", { name: "가짜 프로바이더 2 다시 확인" })
    .click();
  await expect(
    fake2.getByRole("status", {
      name: "가짜 프로바이더 2 준비 상태 확인 중",
    })
  ).toBeVisible();
  held.release();
  await expect(fake2.getByTestId("readiness-badge")).toHaveText("!준비안됨");

  const lead = providers.getByRole("combobox", {
    name: "Lead 기본 프로바이더",
    exact: true,
  });
  await lead.selectOption({ label: "가짜 프로바이더 2" });
  await expect(
    lead.locator("xpath=..").getByTestId("readiness-badge")
  ).toHaveText("!준비안됨");
});

test("the composer draws steer only for a Lead run whose provider can steer, and a steered message joins the transcript", async ({
  page,
  owner,
}) => {
  const steerless = await createOrganization(
    owner,
    page,
    "끼워 넣기 없는 조직",
    "fake-2"
  );
  await heldRuns(page.request, steerless.id).holdLead();
  await openWithLiveEvents(owner, page, `/orgs/${steerless.id}/chat`);
  const input = page.getByLabel("Lead에게 보낼 메시지");
  const interrupt = page.getByRole("button", { name: "중단하고 보내기" });
  const queue = page.getByRole("button", { name: "줄 세우기" });
  const steer = page.getByRole("button", { name: "실행 중 끼워 넣기" });
  await expect(page.getByRole("button", { name: "실행 중단" })).toBeVisible();
  await input.fill("방향 하나");
  await expect(interrupt).toBeVisible();
  await expect(queue).toBeVisible();
  await expect(steer).toHaveCount(0);

  const steering = await createOrganization(
    owner,
    page,
    "끼워 넣기 조직",
    "fake"
  );
  await heldRuns(page.request, steering.id).holdLeadUntilSteered();
  await openWithLiveEvents(owner, page, `/orgs/${steering.id}/chat`);
  await expect(page.getByRole("button", { name: "실행 중단" })).toBeVisible();
  await input.fill("이 방향으로 가 주세요");
  await expect(steer).toBeVisible();
  await steer.hover();
  await expect(page.getByRole("tooltip")).toHaveText("실행 중 끼워 넣기");
  await steer.click();
  await expect(input).toHaveValue("");
  await expect(
    page.locator('[data-author="owner"]').getByText("이 방향으로 가 주세요")
  ).toBeVisible();
  await expect(page.getByTestId("queued-message")).toHaveCount(0);
  await expect(
    page
      .locator('[data-author="agent"]')
      .getByText(/실행 중에 받은 말을 반영했습니다: “이 방향으로 가 주세요”/)
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "보내기", exact: true })
  ).toBeVisible();
});

test("the run detail shows each usage figure with units, unreported ones apart, and the cost as an estimate", async ({
  page,
  owner,
}) => {
  const org = await createOrganization(owner, page, "사용량 조직", "fake");
  const run = present((await org.runList())[0], "the first run");
  await openWithLiveEvents(owner, page, `/orgs/${org.id}/runs/${run.id}`);
  const usage = page.getByRole("region", { name: "사용량" });
  await expect(usage.getByTestId("usage-입력")).toHaveText("1,234 토큰");
  await expect(usage.getByTestId("usage-출력")).toHaveText("56 토큰");
  await expect(usage.getByTestId("usage-캐시 읽기")).toHaveText("0 토큰");
  await expect(usage.getByTestId("usage-캐시 쓰기")).toHaveText("보고 안 됨");
  await expect(usage.getByTestId("usage-비용")).toHaveText("$0.0012추정");
});
