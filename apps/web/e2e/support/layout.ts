import { TestEvidenceFailure } from "@babojubot/contracts/testing";
import assert from "node:assert/strict";
import {
  expect as playwrightExpect,
  type Expect,
  type Locator,
  type Page,
} from "@playwright/test";

// 레이아웃 값(위치, 크기, 선 경로, scrollWidth)은 요소가 보인 직후 최종이 아니다. 응답은 늦게 그려지고, 한눈에 맞추기(`fitView`)는
// 다음 frame에 돌며, 들어오는 효과는 자리를 옮긴다. 그래서 이번 동작의 결과가 화면에 나타난 뒤에 읽기를 시작한다
// (docs/agents/CODING_STANDARDS.md#ui). 신호가 정말 이번 동작의 것인지는 형이 가리지 못한다.

export type Box = { x: number; y: number; width: number; height: number };

/** 이번 동작이 끝났을 때만 참인 화면의 사실. 숨은 요소는 없는 것으로 친다. */
export type Shown = { at: Locator } & (
  | { count: number }
  | { text: string | RegExp }
  | { attribute: readonly [name: string, value: string | RegExp] }
);
export type AllShown = readonly [Shown, ...Shown[]];

/** 신호는 왔지만 아직 재지 못하는 까닭. */
type Unread = "absent" | "unrendered" | "moving" | "no canvas";
/** 화면 안에서 한 번에 읽은 결과. */
export type Reading<T> = { value: T } | { unread: Unread };

export type LayoutFailureDetail =
  | { code: "NOT_SHOWN"; at: string }
  /** 한 번도 읽기를 마치지 못했으면 `unanswered`다. */
  | { code: "UNREADABLE"; unread: Unread | "unanswered" }
  | { code: "NOT_HELD"; last: unknown };

function layoutReason(detail: LayoutFailureDetail) {
  switch (detail.code) {
    case "NOT_SHOWN":
      return `the action's result did not appear at ${detail.at}`;
    case "UNREADABLE":
      return `the layout could not be read: ${detail.unread}`;
    case "NOT_HELD":
      return `the layout never came to the expected relation; last read ${JSON.stringify(detail.last)}`;
  }
}

export class LayoutFailure extends Error {
  override readonly name = "LayoutFailure";
  readonly detail: LayoutFailureDetail;
  constructor(detail: LayoutFailureDetail, options?: ErrorOptions) {
    super(layoutReason(detail), options);
    this.detail = detail;
  }
}

/** 단언이 제 상한 안에 이루어지지 않은 오류. page가 닫힌 것 같은 다른 오류에는 `matcherResult`가 없다. */
const unmet = (error: unknown) =>
  error instanceof Error && "matcherResult" in error;

function seen(expect: Expect, fact: Shown): Promise<void> {
  const it = expect(fact.at.filter({ visible: true }));
  if ("count" in fact) return it.toHaveCount(fact.count);
  if ("text" in fact) return it.toHaveText(fact.text);
  return it.toHaveAttribute(...fact.attribute);
}

/**
 * 신호(`shown`)를 모두 확인한 뒤에 읽기를 시작해, `holds`가 참인 첫 값을 돌려준다. 신호와 같은 그리기에서 자리가 정해지지 않으면
 * `holds`에 최종 배치에서만 참인 관계를 적는다.
 */
export async function settled<T>(
  {
    shown,
    read,
    holds = () => true,
  }: {
    shown: AllShown;
    read: () => Promise<Reading<T>>;
    holds?: ((value: T) => boolean) | undefined;
  },
  expect: Expect = playwrightExpect
): Promise<T> {
  for (const fact of shown)
    try {
      await seen(expect, fact);
    } catch (error) {
      if (!unmet(error)) throw error;
      throw new LayoutFailure(
        { code: "NOT_SHOWN", at: String(fact.at) },
        { cause: error }
      );
    }
  const got: { last?: Reading<T> } = {};
  try {
    await expect
      .poll(async () => {
        got.last = await read();
        return "value" in got.last && holds(got.last.value);
      })
      .toBe(true);
  } catch (error) {
    if (!unmet(error)) throw error;
    throw new LayoutFailure(
      got.last !== undefined && "value" in got.last
        ? { code: "NOT_HELD", last: got.last.value }
        : { code: "UNREADABLE", unread: got.last?.unread ?? "unanswered" },
      { cause: error }
    );
  }
  assert(got.last !== undefined && "value" in got.last);
  return got.last.value;
}

/** 읽는 요소(없으면 화면 전체)를 옮길 수 있는 유한한 효과가 도는지. 끝없는 효과와 멈춰 둔 효과는 치지 않는다. */
type Moving = (elements?: readonly Element[]) => boolean;
const movingIn = (page: Page) =>
  page.evaluateHandle((): Moving => {
    const running = ({ playState }: Animation) => {
      switch (playState) {
        case "running":
          return true;
        case "idle":
        case "paused":
        case "finished":
          return false;
      }
    };
    return (elements) =>
      document.getAnimations().some((animation) => {
        const { effect } = animation;
        if (
          !running(animation) ||
          effect === null ||
          effect.getComputedTiming().endTime === Infinity
        )
          return false;
        if (elements === undefined) return true;
        const target = effect instanceof KeyframeEffect ? effect.target : null;
        return elements.some((element) => target?.contains(element) ?? true);
      });
  });

/** 화면 안에서 돈다. 도는 효과를 보는 것과 상자를 재는 것이 한 번의 읽기라, 그 사이에 시작한 효과의 중간 자리를 재지 않는다. */
function measuredBoxes({
  found,
  moving,
}: {
  found: Node[][];
  moving: Moving;
}): Reading<Box[][]> {
  const groups = found.map((group) =>
    group.filter((node) => node instanceof Element)
  );
  const elements = groups.flat();
  if (elements.some((element) => !element.isConnected))
    return { unread: "absent" };
  if (elements.some((element) => element.getClientRects().length === 0))
    return { unread: "unrendered" };
  if (moving(elements)) return { unread: "moving" };
  const boxOf = (element: Element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x, y, width, height };
  };
  return { value: groups.map((group) => group.map(boxOf)) };
}

/** locator마다 하나씩, 준 차례대로. */
type PerLocator<L extends readonly Locator[], T> = {
  -readonly [K in keyof L]: T;
};
const onePerLocator = <const L extends readonly Locator[], T>(
  of: L,
  values: T[]
): values is T[] & PerLocator<L, T> => values.length === of.length;

/** 화면 안에서 읽은 값을 locator마다의 값으로 준다. 수가 다르면 읽기가 틀린 것이다. */
function eachOf<const L extends readonly Locator[], T>(
  of: L,
  values: T[]
): PerLocator<L, T> {
  if (onePerLocator(of, values)) return values;
  throw new TestEvidenceFailure({
    code: "WRONG_COUNT",
    what: "what was read for each locator",
    expected: of.length,
    actual: values.length,
  });
}

/** locator마다 맞는 요소 모두의 상자. 모두 한 배치에서 잰 값이다. */
export async function settledGroups<const L extends readonly Locator[]>(
  {
    shown,
    of,
    holds,
  }: {
    shown: AllShown;
    of: L;
    holds?: (groups: PerLocator<L, Box[]>) => boolean;
  },
  expect?: Expect
) {
  const page = shown[0].at.page();
  const moving = await movingIn(page);
  const read = async (): Promise<Reading<PerLocator<L, Box[]>>> => {
    const found = await Promise.all(of.map((at) => at.elementHandles()));
    const reading = await page.evaluate(measuredBoxes, { found, moving });
    if ("unread" in reading) return reading;
    return { value: eachOf(of, reading.value) };
  };
  return settled({ shown, read, holds }, expect);
}

/** locator마다 맞는 요소 하나의 상자. 모두 한 배치에서 잰 값이다. */
export async function settledBoxes<const L extends readonly Locator[]>(
  {
    shown,
    of,
    holds = () => true,
  }: {
    shown: AllShown;
    of: L;
    holds?: (boxes: PerLocator<L, Box>) => boolean;
  },
  expect?: Expect
) {
  const single = (groups: Box[][]) => eachOf(of, groups.flat());
  const settledOnce = await settledGroups(
    {
      shown,
      of,
      holds: (groups) =>
        groups.every((group) => group.length === 1) && holds(single(groups)),
    },
    expect
  );
  return single(settledOnce);
}

/** 들어오는 효과나 전환이 끝나기를 기다린다. 끝없는 반복(spin·pulse)과 멈춰 둔 효과는 기다리지 않는다. */
export async function animationsEnded(page: Page) {
  const moving = await movingIn(page);
  await playwrightExpect
    .poll(() => moving.evaluate((isMoving) => isMoving()), {
      message: "the animations did not end",
    })
    .toBe(false);
}

export async function expectNoHorizontalOverflow(
  page: Page,
  shown: AllShown,
  expect?: Expect
) {
  const moving = await movingIn(page);
  await settled(
    {
      shown,
      read: () =>
        moving.evaluate(
          (isMoving): Reading<{ drawn: number; window: number }> =>
            isMoving()
              ? { unread: "moving" }
              : {
                  value: {
                    drawn: document.documentElement.scrollWidth,
                    window: window.innerWidth,
                  },
                }
        ),
      holds: ({ drawn, window }) => drawn <= window,
    },
    expect
  );
}
