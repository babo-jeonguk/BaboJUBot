import type { Browser } from "@playwright/test";
import type { TieredOwner } from "@babojubot/process/test-cleanup";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 다른 브라우저 문맥의 페이지를 열기까지. */
    WEB_OTHER_PAGE: Record<string, never>;
  }
}

/** 시험의 페이지와 저장소·쿠키를 나누지 않는 페이지 하나. 정리는 `owner`가 닫는다. */
export function otherPage(
  owner: Pick<TieredOwner, "acquire" | "within">,
  browser: Browser
) {
  return owner.within(
    owner.acquire(
      () => browser.newPage(),
      (opened) => opened.close(),
      "the other page"
    ),
    "WEB_OTHER_PAGE"
  );
}
