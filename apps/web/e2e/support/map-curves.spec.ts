import { only } from "@babojubot/contracts/testing";
import { expect, type Page } from "@playwright/test";
import {
  drawnTogether,
  expectDrawnTogether,
  readCurves,
} from "./map-curves.ts";
import { test } from "./owner.ts";

const faint = '<path data-id="a" d="M 0,0 L 10,20"></path>';
const strong =
  '<g class="react-flow__edge" data-id="a"><path class="react-flow__edge-path" d="M 0,0 L 10,20"></path></g>';
const mapOf = (...layer: string[]) =>
  `<svg class="rm-layer">${layer.join("")}</svg><svg>${strong}</svg>`;

const curvesNow = async (page: Page) =>
  only(await readCurves(page, "rm-layer", ["a"]), "the link's curves");

test("a link is drawn only when each layer has exactly one path for it", async ({
  page,
}) => {
  const curvesOf = async (...layer: string[]) => {
    await page.setContent(mapOf(...layer));
    return curvesNow(page);
  };
  const one = await curvesOf(faint);
  const none = await curvesOf();
  const two = await curvesOf(faint, faint);
  expect([one, none, two].map(drawnTogether)).toEqual([true, false, false]);
  // 기다림이 끝내 실패하면 몇 개였는지가 남는다.
  expect([one, none, two].map((curves) => curves.faint.paths)).toEqual([
    1, 0, 2,
  ]);
});

test("the wait for a link to be drawn reads again until each layer has its path", async ({
  page,
}) => {
  await page.setContent(mapOf());
  const reads: boolean[] = [];
  // 첫 읽기는 그리기 전의 화면을 받고, 그 읽기가 끝난 뒤에 그려진다.
  await expectDrawnTogether(async () => {
    const curves = await curvesNow(page);
    reads.push(drawnTogether(curves));
    await page.setContent(mapOf(faint));
    return curves;
  });
  expect(reads).toEqual([false, true]);
});
