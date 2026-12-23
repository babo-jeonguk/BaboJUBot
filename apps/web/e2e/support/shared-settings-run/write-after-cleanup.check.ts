import { openWithLiveEvents } from "../live-events.ts";
import { sendFromPage, test as base } from "./fixture.ts";

// 되돌린 값까지 확인한 뒤, page가 닫히기 전에 화면이 전역 설정 변경을 보낸다. 소유자가 page에 기대므로 이 정리는 소유자의 정리 뒤에 돈다.
const test = base.extend({
  page: async ({ page }, use) => {
    await use(page);
    await sendFromPage(page);
  },
});

test("ends before the page sends a settings change", async ({
  owner,
  page,
}) => {
  await openWithLiveEvents(owner, page, "/settings");
});
