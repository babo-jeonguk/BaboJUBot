import {
  cleanupRecheckSchema,
  providerSettingsSchema,
  type CleanupNotice,
} from "@babojubot/contracts";
import { expect, type Page } from "@playwright/test";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { openWithLiveEvents } from "./support/live-events.ts";
import { readState } from "./support/organization.ts";
import { answered, fulfillJson, fulfillFailure } from "./support/replies.ts";
import { routeWork } from "./support/route-work.ts";
import { test } from "./support/shared-settings.ts";

// 안내는 서버가 만들어, 이 화면 시험은 설정 응답에 네 종류를 싣는다. 서버가 싣고 내리는 일은 서버 시험이 본다(apps/server/test/cleanup.test.ts).
const programs: CleanupNotice = {
  kind: "programs",
  id: "programs",
  total: 20,
  programs: [{ pid: 4312, name: "node" }, { pid: 4320 }],
};
const supervisor: CleanupNotice = {
  kind: "supervisor",
  id: "supervisor",
  problem: "not_built",
};
const record: CleanupNotice = {
  kind: "record",
  id: "record",
  path: "/home/owner/.babojubot/providers/codex/processes/4312.json",
  problem: "invalid",
};
const container: CleanupNotice = {
  kind: "container",
  id: "container",
  container: "3f2a9c41b7de",
};

/** 설정 응답의 안내를 `shown`으로 바꾼다. 다시 확인의 답은 시험이 정한다. */
async function withNotices(
  owner: TieredOwner,
  page: Page,
  notices: CleanupNotice[]
) {
  const routes = routeWork(owner, page, "the settings with notices");
  const shown = { notices, unconfirmed: [] as string[], fails: false };
  await page.route(
    "**/api/providers",
    routes.handler(async (route) => {
      const response = await route.fetch();
      const settings = await answered(response, 200, providerSettingsSchema);
      await fulfillJson(
        route,
        providerSettingsSchema,
        { ...settings, cleanup: shown.notices },
        { response }
      );
    })
  );
  await page.route(
    "**/api/providers/cleanup/recheck",
    routes.handler(async (route) => {
      if (shown.fails) return fulfillFailure(route, 500, "internal");
      const settings = await readState(
        page.request,
        "/api/providers",
        providerSettingsSchema
      );
      await fulfillJson(route, cleanupRecheckSchema, {
        settings: { ...settings, cleanup: shown.notices },
        unconfirmed: shown.unconfirmed,
      });
    })
  );
  return shown;
}

const settingsLink = (page: Page) =>
  page
    .getByRole("navigation", { name: "연구 조직" })
    .getByRole("link", { name: /^전역 설정/ });
const list = (page: Page) =>
  page.getByRole("region", { name: "해결이 필요한 항목" });
const recheck = (page: Page) =>
  list(page).getByRole("button", { name: "다시 확인" });

test("the owner sees what is left with what to do, and only a check takes it away", async ({
  page,
  owner,
}) => {
  const shown = await withNotices(owner, page, [
    programs,
    supervisor,
    record,
    container,
  ]);
  await openWithLiveEvents(owner, page, "/settings");
  await expect(settingsLink(page)).toHaveAccessibleName(
    "전역 설정 · 해결이 필요한 항목 4개"
  );
  await expect(settingsLink(page)).toContainText("4");
  const items = list(page).getByRole("listitem");
  await expect(items).toHaveCount(4);
  await expect(items.nth(0)).toContainText("node(4312)");
  await expect(items.nth(0)).toContainText("모두 20개");
  await expect(items.nth(1)).toContainText(
    "pnpm --filter @babojubot/process run build"
  );
  await expect(items.nth(2)).toContainText(record.path);
  await expect(items.nth(3)).toContainText(container.container);

  shown.notices = [programs, container];
  shown.unconfirmed = [container.id];
  await recheck(page).click();
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toContainText("아직 해결되지 않았습니다");
  await expect(items.nth(1)).toContainText("확인하지 못했습니다");
  await expect(items.nth(1)).not.toContainText("아직 해결되지 않았습니다");
  await expect(settingsLink(page)).toHaveAccessibleName(
    "전역 설정 · 해결이 필요한 항목 2개"
  );

  shown.fails = true;
  await recheck(page).click();
  await expect(list(page).getByRole("alert")).toContainText(
    "다시 확인하지 못했습니다"
  );
  await expect(items).toHaveCount(2);
  await expect(list(page)).not.toContainText("아직 해결되지 않았습니다");

  shown.fails = false;
  shown.notices = [];
  await recheck(page).click();
  await expect(list(page).getByRole("status")).toHaveText(
    "모두 해결되었습니다."
  );
  await expect(items).toHaveCount(0);
  await expect(settingsLink(page)).toHaveAccessibleName("전역 설정");
});

test("nothing is shown when nothing is left", async ({ page, owner }) => {
  await withNotices(owner, page, []);
  await openWithLiveEvents(owner, page, "/settings");
  await expect(page.getByRole("switch", { name: "격리 실행" })).toBeVisible();
  await expect(list(page)).toHaveCount(0);
  await expect(settingsLink(page)).toHaveAccessibleName("전역 설정");
});
