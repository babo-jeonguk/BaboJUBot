import type { Page } from "@playwright/test";
import { TestEvidenceFailure } from "@babojubot/contracts/testing";

type CountsListeners = { listenerCount(event: string): number };
/** Playwright `Page`는 EventEmitter지만 타입에 `listenerCount`를 드러내지 않는다. */
const countsListeners = (page: Page): page is Page & CountsListeners =>
  "listenerCount" in page && typeof page.listenerCount === "function";

/** page에 남은 듣기 수를 Event마다 센다. */
export function listenersOn(page: Page, events: readonly string[]): number[] {
  if (!countsListeners(page))
    throw new TestEvidenceFailure({
      code: "VALUE_MISSING",
      what: "the page's listenerCount",
    });
  return events.map((event) => page.listenerCount(event));
}
