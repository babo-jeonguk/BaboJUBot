import { expect, it } from "vitest";
import { heardActivities } from "./test-support.ts";

// 제품은 활동 기록의 실패를 삼키므로, 읽히지 않는 활동은 `emit`이 아니라 본문이 부르는 `progress`가 알린다.
it("tells of an activity that does not read when the test looks, not when it is emitted", async () => {
  const signalled: string[] = [];
  const activities = heardActivities(({ type }) => signalled.push(type));
  await activities.emit({ type: "progress", text: "시작" });
  expect(await activities.progress()).toEqual(["시작"]);
  await activities.emit({ type: "progress", text: 1 });
  expect(signalled).toEqual(["progress"]);
  await expect(activities.progress()).rejects.toEqual(
    expect.objectContaining({
      issues: [expect.objectContaining({ path: ["text"] })],
    })
  );
});

it("tells of work that failed on hearing an activity when the test looks, not when it is emitted", async () => {
  const refused = new Error("the steer was refused");
  const activities = heardActivities(async () => {
    throw refused;
  });
  await activities.emit({ type: "progress", text: "시작" });
  await expect(activities.progress()).rejects.toBe(refused);
});
