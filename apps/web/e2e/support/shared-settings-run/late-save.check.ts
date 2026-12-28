import { providerSettingsSchema } from "@babojubot/contracts";
import { neverAborted } from "@babojubot/process/test-cleanup";
import { openWithLiveEvents } from "../live-events.ts";
import { answered } from "../replies.ts";
import { record, test } from "./fixture.ts";

// 서버로 보낸 저장의 응답을 기다리지 않고 끝난 테스트. 느린 서버는 route가 화면과 상관없는 요청으로 같은 PUT을 보내 흉내 낸다.
// 그 PUT은 소유자의 정리가 시작될 때(gate가 열릴 때) 보내므로, 정리가 시작될 때 저장은 늘 오는 중이다.
// 늦은 저장의 응답과 되돌리기 PUT은 기록 파일에 차례대로 남는다.
test("ends while a released settings save is still on its way", async ({
  page,
  sharedSettings,
  owner,
}) => {
  await openWithLiveEvents(owner, page, "/settings");
  const form = page.getByRole("form", { name: "기본 프로바이더" });
  const threshold = form.getByRole("spinbutton", { name: "압축 기준" });
  await threshold.fill("600000");
  await threshold.blur();
  // 나중에 등록한 route가 먼저 돈다. 붙잡은 요청을 보내면 아래 느린 서버로 넘어간다. 이 route를 테스트 내내 두는 것은
  // page의 route가 모두 없어지면 붙잡혀 있던 요청이 곧바로 서버로 가기 때문이다(정리가 문 route를 떼어도 느린 서버는 남는다).
  let tookOver = false;
  const tookOverWrite = owner.signal();
  const bodyEnded = owner.gate();
  // 이 처리기의 일은 소유자에 맡기지 않는다: 맡기면 되돌리기가 이 저장을 기다렸는지와 상관없이 소유자가 먼저 기다린다.
  // 되돌리기가 기다리지 않으면 page가 먼저 닫혀 이 처리기가 실패하고, 그 실패가 이 시험의 실패로 남는다.
  await page.route("**/api/providers/defaults", async (route) => {
    if (tookOver || route.request().method() !== "PUT") return route.fallback();
    tookOver = true;
    tookOverWrite.fire();
    await bodyEnded.wait(neverAborted);
    const response = await page.request.put(route.request().url(), {
      data: route.request().postDataJSON(),
    });
    const saved = await answered(response, 200, providerSettingsSchema);
    record({
      step: "late write answered",
      status: response.status(),
      thresholdTokens: saved.compaction?.thresholdTokens,
    });
    await route.fulfill({ response });
  });
  const held = await sharedSettings.holdWrite(
    page,
    "**/api/providers/defaults"
  );
  await form.getByRole("button", { name: /^저장/ }).click();
  await held.arrived();
  held.send();
  await owner.wait(tookOverWrite.arrived, "WEB_ROUTE_ARRIVED");
});
