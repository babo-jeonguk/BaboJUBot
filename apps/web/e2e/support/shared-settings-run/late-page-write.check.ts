import { openWithLiveEvents } from "../live-events.ts";
import { sendFromPage, test as base } from "./fixture.ts";

// 테스트 본문이 끝난 뒤 화면이 전역 설정 변경을 새로 보낸다. 정리가 기다리는 요청은 본문이 보낸 것뿐이라, 끊지 않으면 그 변경이
// 되돌린 값을 덮는다. 화면의 변경은 정리가 되돌리기 PUT을 보낸 뒤 처음 하는 조회(되돌린 값의 확인) 때 보낸다. 본문은 PUT을 보내지
// 않으므로 그 조회는 늘 되돌리기 뒤다. 바깥 시험이 그 변경이 서버에 닿지 않았는지와 정리 뒤 설정을 본다.
const test = base.extend({
  settingsRequest: async ({ page, settingsRequest }, use) => {
    let restoring = false;
    let sentFromPage = false;
    await use({
      put: (...args) => {
        restoring = true;
        return settingsRequest.put(...args);
      },
      get: async (...args) => {
        const response = await settingsRequest.get(...args);
        if (restoring && !sentFromPage) {
          sentFromPage = true;
          await sendFromPage(page);
        }
        return response;
      },
    });
  },
});

test("ends while the page still sends a settings change", async ({
  owner,
  page,
}) => {
  // 본문은 설정을 바꾸지 않는다. 시작 전 값은 fixture가 읽어 두었다.
  await openWithLiveEvents(owner, page, "/settings");
});
