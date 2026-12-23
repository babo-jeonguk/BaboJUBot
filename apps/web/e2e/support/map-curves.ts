import { expect, type Page } from "@playwright/test";

/** `paths`는 그 연결에 맞는 경로의 수다. 정확히 하나일 때만 그 좌표를 읽는다. */
type Curve = { paths: number; points: number[] };
export type Curves = { faint: Curve; strong: Curve };

/** 연결 하나를 그린 두 경로(정적 레이어의 연한 것, 그 위의 진한 것)를 한 번에 읽는다. */
export const readCurves = (
  page: Page,
  layer: string,
  ids: string[]
): Promise<Curves[]> =>
  page.evaluate(
    ({ layer, ids }) =>
      ids.map((id) => {
        const curve = (selector: string) => {
          const found = [...document.querySelectorAll(selector)];
          const drawn = found.length === 1 ? found[0]!.getAttribute("d") : null;
          return {
            paths: found.length,
            points: (drawn ?? "").match(/-?[\d.]+/g)?.map(Number) ?? [],
          };
        };
        return {
          faint: curve(`svg.${layer} path[data-id="${id}"]`),
          strong: curve(
            `.react-flow__edge[data-id="${id}"] path.react-flow__edge-path`
          ),
        };
      }),
    { layer, ids }
  );

/** 두 경로가 하나씩 그려졌고 좌표마다 반 픽셀 안에서 같다. */
export const drawnTogether = ({ faint, strong }: Curves) =>
  strong.points.length > 0 &&
  faint.points.length === strong.points.length &&
  faint.points.every((value, i) => Math.abs(value - strong.points[i]!) < 0.5);

/** 두 경로가 함께 그려진 때의 좌표. 그리는 때가 달라 자리 잡을 때까지 둘 다 다시 읽는다. */
export async function drawnPath(read: () => Promise<Curves>) {
  let last: Curves | undefined;
  await expect
    .poll(async () => {
      last = await read();
      return drawnTogether(last) ? "drawn together" : last;
    })
    .toBe("drawn together");
  return last!.faint.points;
}
