import { expect, type Locator, type Page } from "@playwright/test";

// 레이아웃 값(위치, 크기, 선 경로, scrollWidth)은 보인 직후 최종이 아니다. 한눈에 맞추기(`fitView`)와 React Flow의 이름표
// 자리는 다음 frame에 잡히고, 지도 배치는 따로 오는 지도 질의를 다시 받은 뒤 바뀌며, 좁은 화면 배치는 media query가 바뀐
// 다음 그리기에서 바뀐다. 한 번만 읽으면 서로 다른 배치에서 잰 값을 비교한다(CODING_STANDARDS.md › UI).

export type Box = { x: number; y: number; width: number; height: number };

/** `read`가 `undefined`(아직 그려지지 않음)를 돌려주면 같은 값으로 치지 않는다. */
export async function settled<T>(
  read: () => Promise<T | undefined>
): Promise<T> {
  let value: T | undefined;
  let last: string | undefined;
  await expect
    .poll(
      async () => {
        value = await read();
        const now = value === undefined ? undefined : JSON.stringify(value);
        const same = now !== undefined && now === last;
        last = now;
        return same;
      },
      { message: "the layout did not settle" }
    )
    .toBe(true);
  return value!;
}

/** 상자마다 따로 잴 때와 달리 모두 한 배치에서 잰 값이다. */
export async function settledBoxes<L extends Locator[]>(locators: [...L]) {
  const boxes = await settled(async () => {
    const all = await Promise.all(locators.map((l) => l.boundingBox()));
    return all.every((box) => box !== null) ? (all as Box[]) : undefined;
  });
  return boxes as { [K in keyof L]: Box };
}

/** 들어오는 효과나 전환이 끝나기를 기다린다. 끝없는 반복(spin·pulse)과 멈춰 둔 효과는 기다리지 않는다. */
export async function animationsEnded(page: Page) {
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          document
            .getAnimations()
            .filter((a) => a.playState === "running")
            .every((a) => a.effect?.getComputedTiming().iterations === Infinity)
        ),
      { message: "the animations did not end" }
    )
    .toBe(true);
}

export async function expectNoHorizontalOverflow(page: Page, message?: string) {
  await expect
    .poll(
      () =>
        page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth
        ),
      { message }
    )
    .toBe(true);
}
