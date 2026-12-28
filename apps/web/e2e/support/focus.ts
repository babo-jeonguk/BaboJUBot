import { expect, type Page } from "@playwright/test";

/**
 * 이미 화면에 알려진 변화가 모두 그려지고 그 effect까지 돈 뒤에 돌아온다. 초점을 옮기는 effect는 글이 나타난 뒤에 돌아서, 초점이나 내용이
 * 그대로임은 이 뒤에 본다. 초점을 건드리지 않는 tooltip을 여는 그리기에는 앞서 알려진 변화가 늦어도 함께 그려지고, 닫는 그리기를
 * 시작하기 전에 React가 그때까지 남은 effect를 모두 돌린다.
 */
export async function effectsRan(page: Page) {
  const tooltip = page.getByRole("tooltip");
  // tooltip은 포인터가 제 글로 건너오는지 보며 열려 있으므로, 벗어난 뒤 한 번 더 멀어져야 닫힌다.
  const closed = async () => {
    await page.mouse.move(0, 0);
    await page.mouse.move(0, 400);
    await expect(tooltip).toHaveCount(0);
  };
  await closed();
  await page
    .getByRole("navigation", { name: "연구 조직" })
    .getByRole("link", { name: "⌂ 홈", exact: true })
    .hover();
  await expect(tooltip).toHaveText("홈");
  await closed();
}
