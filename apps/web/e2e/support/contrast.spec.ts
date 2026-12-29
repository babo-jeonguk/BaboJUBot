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
  const text = page.locator("#text");
  const animations = await text.evaluateHandle((el): ReadAnimations => {
    let started = false;
    return () => {
      const running = document.getAnimations();
      if (!started) {
        started = true;
        queueMicrotask(() => {
          el.animate([{ opacity: 0.1 }, { opacity: 0.1 }], {
            duration: 1_000,
          });
          el.dataset.effect = "started";
        });
      }
      return running;
    };
  });
  const shown = [{ at: text, text: "Readable" }] as const;
  expect(await lowContrastTexts(page, shown, animations)).toEqual([]);
  // 움직임을 보지 않고 재면 효과가 시작하지도 않아 위 단언만으로는 갈리지 않는다.
  await expect(text).toHaveAttribute("data-effect", "started");
});

test("text cut away for screen readers only is not measured, and faint text that shows is", async ({
  page,
}) => {
  // Radix의 VisuallyHidden과 같은 모양이다. 안의 글자는 1px보다 넓다.
  await page.setContent(
    `<div style="color: #ddd; background: #fff">
      <span style="position: absolute; width: 1px; height: 1px; overflow: hidden"><b>Heard only</b></span>
      <p>Faint</p>
    </div>`
  );
  const shown = [{ at: page.locator("p"), text: "Faint" }] as const;
  expect((await lowContrastTexts(page, shown)).map(({ text }) => text)).toEqual(
    ["Faint"]
  );
});
