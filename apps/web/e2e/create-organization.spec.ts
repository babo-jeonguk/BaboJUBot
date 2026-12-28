import { expect, type Page } from "@playwright/test";
import { test } from "./support/isolated-server.ts";
import { openWithLiveEvents } from "./support/live-events.ts";
import { createdOnScreen, firstRunCompleted } from "./support/organization.ts";
import type { TieredOwner } from "@babojubot/process/test-cleanup";

/** 화면을 열고, 그 뒤로 새로 불러오지 않았는지 묻는 함수를 준다. 새로 불러왔으면 처음 문서가 사라져 물음 자체가 실패한다. */
async function openWatched(owner: TieredOwner, page: Page, path: string) {
  await openWithLiveEvents(owner, page, path);
  const opened = await page.evaluateHandle(() => document);
  return () => opened.evaluate((first) => first === document);
}

test("creating an organization with a goal opens its Lead chat, wakes the Lead and shows up everywhere without reload", async ({
  page,
  context,
  server,
  owner,
}) => {
  const watcher = await context.newPage();
  const home = new URL("/", server.url).href;
  const watcherKept = await openWatched(owner, watcher, home);
  const pageKept = await openWatched(owner, page, home);

  await expect(
    page.getByRole("main").getByText("아직 연구 조직이 없습니다")
  ).toBeVisible();
  await page.getByRole("button", { name: "＋ 새 연구 조직" }).click();
  const dialog = page.getByRole("dialog", { name: "새 연구 조직" });
  const create = dialog.getByRole("button", { name: "만들기" });
  await expect(create).toBeDisabled();
  await dialog.getByLabel("조직 이름").fill("  음성 인식 오류 분석 ");
  await expect(create).toBeDisabled();
  await dialog
    .getByLabel("연구 목표")
    .fill("한국어 음성 인식 오류율을\n절반으로 줄인다");
  await expect(dialog.getByLabel(/완료 기준/)).toHaveAttribute(
    "placeholder",
    "비워 두면 Lead가 제안합니다"
  );
  await dialog.getByLabel(/완료 기준/).fill("공개 평가셋 WER 10% 이하");
  const { id } = await createdOnScreen(owner, page, () => create.click());

  await expect(page).toHaveURL(new URL(`/orgs/${id}/chat`, server.url).href);
  await expect(dialog).toBeHidden();
  await expect(
    page
      .getByRole("main")
      .getByRole("link", { name: "Research Lead", exact: true })
  ).toBeVisible();
  await firstRunCompleted(owner, server.request, id);
  await expect(
    page.getByRole("list", { name: "대화" }).locator('[data-author="agent"]')
  ).toContainText("초기 연구 승인을 요청했습니다");
  const rail = page.getByRole("navigation", { name: "연구 조직" });
  await expect(
    rail.getByRole("link", { name: "음성 인식 오류 분석 · 승인 대기" })
  ).toBeVisible();

  const room = watcher.getByRole("region", { name: "음성 인식 오류 분석" });
  await expect(room).toBeVisible();
  await expect(room.getByTestId("decision-bubble")).toHaveText("?계획 승인");
  await expect(
    watcher
      .getByRole("navigation", { name: "연구 조직" })
      .getByRole("link", { name: "음성 인식 오류 분석 · 승인 대기" })
  ).toBeVisible();

  await page
    .getByRole("navigation", { name: "조직 화면" })
    .getByRole("link", { name: "대시보드" })
    .click();
  await expect(page.getByTestId("goal")).toHaveText(
    "한국어 음성 인식 오류율을\n절반으로 줄인다"
  );
  await expect(page.getByTestId("completion-criteria")).toHaveText(
    "공개 평가셋 WER 10% 이하"
  );

  await page
    .getByRole("navigation", { name: "조직 화면" })
    .getByRole("link", { name: "활동" })
    .click();
  await expect(page.getByRole("main")).toContainText(
    "사용자가 조직 “음성 인식 오류 분석”을 만들고 연구 목표를 정했습니다"
  );

  await rail.getByRole("button", { name: "새 연구 조직" }).click();
  await dialog.getByLabel("조직 이름").fill("두 번째 연구");
  await dialog.getByLabel("연구 목표").fill("두 번째 목표");
  await create.click();
  await expect(
    page
      .getByRole("navigation", { name: "조직 화면" })
      .getByText("두 번째 연구")
  ).toBeVisible();
  await expect(page).toHaveURL(/\/chat$/);

  // 자기만 쓰는 빈 서버(support/isolated-server.ts)에서 둘을 만들었으므로 전체 조직 수는 2다.
  await rail.getByRole("link", { name: /홈/ }).click();
  await expect(page.getByTestId("organization-count")).toHaveText("2");
  await expect(watcher.getByTestId("organization-count")).toHaveText("2");

  expect(await pageKept()).toBe(true);
  expect(await watcherKept()).toBe(true);
});
