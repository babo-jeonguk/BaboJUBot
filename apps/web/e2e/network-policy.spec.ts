import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { eventListSchema, networkPolicySchema } from "@babojubot/contracts";
import { expect, type Page } from "@playwright/test";
import { createdOrganization, readState } from "./support/organization.ts";
import { test } from "./support/owner.ts";
import { answered, fulfillFailure } from "./support/replies.ts";
import { routeWork } from "./support/route-work.ts";

type Owner = Pick<TieredOwner, "step">;

const allowed = { host: "api.example.com", port: 443 };

/** 허용한 곳이 하나 있는 조직. */
async function withAllowed(owner: Owner, page: Page, name: string) {
  const { id } = await createdOrganization(owner, page.request, { name });
  const policy = `/api/organizations/${id}/network-policy`;
  await answered(
    page.request.put(policy, { data: { destinations: [allowed] } }),
    200,
    networkPolicySchema
  );
  return { settings: `/orgs/${id}/settings`, policy };
}

test("the owner adds and removes an allowed destination in settings, and a vague name is not saved", async ({
  page,
  owner,
}) => {
  const org = await createdOrganization(owner, page.request, {
    name: "허용 목록 E2E 조직",
  });
  const saved = async () =>
    (
      await readState(
        page.request,
        `/api/organizations/${org.id}/network-policy`,
        networkPolicySchema
      )
    ).destinations;

  await page.goto(`/orgs/${org.id}/settings`);
  const section = page.getByRole("region", { name: "외부 연결 허용 목록" });
  await expect(section.getByText("허용한 곳이 없습니다")).toBeVisible();

  await section.getByLabel("이름").fill("*.com");
  await section.getByRole("button", { name: "추가" }).click();
  await expect(section.getByRole("alert")).toContainText(
    "이름·포트·주소를 확인해 주세요"
  );
  expect(await saved()).toEqual([]);

  await section.getByLabel("이름").fill("API.Example.com");
  await section.getByLabel("포트").fill("443");
  await section.getByRole("button", { name: "추가" }).click();
  await expect(section.getByText("api.example.com:443")).toBeVisible();
  await expect(section.getByLabel("이름")).toHaveValue("");
  expect(await saved()).toEqual([{ host: "api.example.com", port: 443 }]);

  await section.getByLabel("이름").fill("models.lan");
  await section.getByLabel("포트").fill("8000");
  await section.getByLabel("허용할 내부 주소(선택)").fill("10.0.0.5");
  await section.getByRole("button", { name: "추가" }).click();
  await expect(section.getByText("내부 주소 허용: 10.0.0.5")).toBeVisible();

  await section
    .getByRole("button", { name: "api.example.com:443 삭제" })
    .click();
  await expect(section.getByText("api.example.com:443")).toHaveCount(0);
  expect(await saved()).toEqual([
    { host: "models.lan", port: 8000, addresses: ["10.0.0.5"] },
  ]);

  const events = await readState(
    page.request,
    `/api/organizations/${org.id}/events`,
    eventListSchema
  );
  expect(
    events.filter((e) => e.type === "organization.network_policy_changed")
  ).toHaveLength(3);
});

// 저장은 목록 전체를 바꾼다. 읽지 못한 목록을 빈 목록으로 보고 더하면 이미 허용한 곳이 사라진다.
test("a list that has not come yet is neither called empty nor open to changes", async ({
  page,
  owner,
}) => {
  const org = await withAllowed(owner, page, "허용 목록 읽는 중 E2E 조직");
  const routes = routeWork(owner, page, "the held allow list");
  const held = routes.hold();
  await page.route(
    `**${org.policy}`,
    routes.handler(async (route) => {
      await held.released();
      await route.continue();
    })
  );

  await page.goto(org.settings);
  const section = page.getByRole("region", { name: "외부 연결 허용 목록" });
  await expect(section.getByText("불러오는 중…")).toBeVisible();
  await expect(section.getByText("허용한 곳이 없습니다")).toHaveCount(0);
  await expect(section.getByRole("button", { name: "추가" })).toHaveCount(0);

  held.release();
  await expect(section.getByText("api.example.com:443")).toBeVisible();
  await expect(section.getByRole("button", { name: "추가" })).toBeEnabled();
});

test("a list that could not be read says so, and opens to changes once it is read", async ({
  page,
  owner,
}) => {
  const org = await withAllowed(owner, page, "허용 목록 읽기 실패 E2E 조직");
  const broken = { on: true };
  const routes = routeWork(owner, page, "the unreadable allow list");
  await page.route(
    `**${org.policy}`,
    routes.handler((route) =>
      broken.on ? fulfillFailure(route, 500, "internal") : route.continue()
    )
  );

  await page.goto(org.settings);
  const section = page.getByRole("region", { name: "외부 연결 허용 목록" });
  const alert = section.getByRole("alert");
  await expect(alert).toContainText(
    "외부 연결 허용 목록을 불러오지 못했습니다"
  );
  await expect(section.getByText("허용한 곳이 없습니다")).toHaveCount(0);
  await expect(section.getByRole("button", { name: "추가" })).toHaveCount(0);

  broken.on = false;
  await alert.getByRole("button", { name: "다시 시도" }).click();
  await expect(section.getByText("api.example.com:443")).toBeVisible();
  await section.getByLabel("이름").fill("models.example.com");
  await section.getByRole("button", { name: "추가" }).click();
  await expect(section.getByText("models.example.com:443")).toBeVisible();
  expect(
    await readState(page.request, org.policy, networkPolicySchema)
  ).toMatchObject({
    destinations: [allowed, { host: "models.example.com", port: 443 }],
  });
});

// 화면을 띄워 둔 사이 다른 곳에서 목록이 바뀌고 다시 읽기는 실패했다. 옛 목록에 더해 저장하면 그 사이의 변경이 사라진다.
test("a list that could not be read again closes to changes until it is read", async ({
  page,
  owner,
}) => {
  const org = await withAllowed(
    owner,
    page,
    "허용 목록 다시 읽기 실패 E2E 조직"
  );
  const broken = { on: false };
  const routes = routeWork(owner, page, "the allow list that breaks later");
  await page.route(
    `**${org.policy}`,
    routes.handler((route) =>
      broken.on && route.request().method() === "GET"
        ? fulfillFailure(route, 500, "internal")
        : route.continue()
    )
  );
  await page.goto(org.settings);
  const section = page.getByRole("region", { name: "외부 연결 허용 목록" });
  await expect(section.getByRole("button", { name: "추가" })).toBeEnabled();

  broken.on = true;
  const elsewhere = { host: "elsewhere.example.com", port: 443 };
  await answered(
    page.request.put(org.policy, {
      data: { destinations: [allowed, elsewhere] },
    }),
    200,
    networkPolicySchema
  );
  // 사용자가 다른 창에 갔다 돌아오면 화면이 목록을 다시 읽는다.
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange"))
  );
  const alert = section.getByRole("alert");
  await expect(alert).toContainText(
    "외부 연결 허용 목록을 불러오지 못했습니다"
  );
  await expect(section.getByRole("button", { name: "추가" })).toHaveCount(0);

  broken.on = false;
  await alert.getByRole("button", { name: "다시 시도" }).click();
  await expect(section.getByText("elsewhere.example.com:443")).toBeVisible();
  await section.getByLabel("이름").fill("models.example.com");
  await section.getByRole("button", { name: "추가" }).click();
  await expect(section.getByText("models.example.com:443")).toBeVisible();
  expect(
    await readState(page.request, org.policy, networkPolicySchema)
  ).toMatchObject({
    destinations: [
      allowed,
      elsewhere,
      { host: "models.example.com", port: 443 },
    ],
  });
});
