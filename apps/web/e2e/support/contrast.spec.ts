import { expect } from "@playwright/test";
import { lowContrastTexts, type ReadAnimations } from "./contrast.ts";
import { test } from "./owner.ts";

test("text is measured only while no animation runs, even when one starts right after the page was found still", async ({
  page,
}) => {
  await page.setContent(
    '<p id="text" style="color: #000; background: #fff">Readable</p>'
  );
  // 움직임이 없다고 답한 바로 뒤(같은 읽기가 끝나자마자)에 글자를 흐리게 하는 효과가 시작한다.
  const animations = await page.evaluateHandle((): ReadAnimations => {
    let started = false;
    return () => {
      const running = document.getAnimations();
      if (!started) {
        started = true;
        queueMicrotask(() => {
          const text = document.querySelector<HTMLElement>("#text")!;
          text.animate([{ opacity: 0.1 }, { opacity: 0.1 }], {
            duration: 1_000,
          });
          text.dataset.effect = "started";
        });
      }
      return running;
    };
  });
  const shown = [{ at: page.locator("#text"), text: "Readable" }] as const;
  expect(await lowContrastTexts(page, shown, animations)).toEqual([]);
  // 움직임을 보지 않고 재면 효과가 시작하지도 않아 위 단언만으로는 갈리지 않는다.
  await expect(page.locator("#text")).toHaveAttribute("data-effect", "started");
});
