import { expect, type Page } from "@playwright/test";

/**
 * 앞선 그리기가 예약한 effect가 모두 돈 뒤에 돌아온다. 초점을 옮기는 effect는 글이 나타난 뒤에 돌아서, 초점이 옮겨 가지 않았음은 이 뒤에 본다.
 * 초점을 건드리지 않는 tooltip을 새로 열어 그다음 그리기를 만든다. React는 새 그리기를 시작하기 전에 남은 effect를 모두 돌린다.
 */
export async function effectsRan(page: Page) {
  const tooltip = page.getByRole("tooltip");
  await page.mouse.move(0, 0);
  await expect(tooltip).toHaveCount(0);
  await page
    .getByRole("navigation", { name: "연구 조직" })
    .getByRole("link", { name: "⌂ 홈", exact: true })
    .hover();
  await expect(tooltip).toHaveText("홈");
}
