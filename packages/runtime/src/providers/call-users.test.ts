import { assert, expect, it } from "vitest";
import { awaitedLater, neverAborted } from "@babojubot/process/test-cleanup";
import { testFolders } from "@babojubot/process/testing";
import { callUsers, callUsersEnded } from "./users-ended.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 호출의 쓰는 쪽이 끝나기까지. */
    CALL_USERS_END: Record<string, never>;
    /** 단 신호가 끝나기까지. */
    CALL_USERS_ADDED: Record<string, never>;
  }
}

const folders = testFolders({ tier: "quick" });

function tracked(control: object) {
  const ended = callUsersEnded(control);
  if (!ended) throw new Error("the call has no users' record");
  const seen = { ended: false };
  const observed = folders.observe(
    ended.then(() => {
      seen.ended = true;
    }),
    "the call's users ending"
  );
  return {
    seen,
    wait: () => folders.wait(observed, "CALL_USERS_END"),
  };
}

it("tells a call's users ended once it is closed and every user it added has ended", async () => {
  const control = {};
  const users = callUsers(control);
  const run = Promise.withResolvers<void>();
  const grant = folders.gate();
  users.add(run.promise);
  const end = tracked(control);
  users.add(grant.wait(neverAborted));
  run.resolve();
  await folders.wait(
    folders.observe(run.promise, "the run's users"),
    "CALL_USERS_ADDED"
  );
  users.close();
  // 닫혔지만 권한이 아직 쓰인다.
  expect(end.seen.ended).toBe(false);
  grant.open();
  await end.wait();
  expect(end.seen.ended).toBe(true);
});

it("does not tell a call's users ended before it is closed, even when every user it added has ended", async () => {
  const control = {};
  const users = callUsers(control);
  const end = tracked(control);
  const added = Promise.resolve();
  users.add(added);
  await folders.wait(
    folders.observe(added, "the added user"),
    "CALL_USERS_ADDED"
  );
  expect(end.seen.ended).toBe(false);
  users.close();
  await end.wait();
});

it("ends the users of a call closed with nothing added, refuses a user added after, and keeps one record per control", async () => {
  const control = {};
  const users = callUsers(control);
  users.close();
  const ended = callUsersEnded(control);
  assert(ended, "the closed call has no users' record");
  await folders.wait(
    folders.observe(
      ended.then(() => undefined),
      "the closed call's users"
    ),
    "CALL_USERS_END"
  );
  expect(() => users.add(Promise.resolve())).toThrow(TypeError);
  expect(callUsers(control)).toBe(users);
  expect(callUsersEnded({})).toBeUndefined();
});

it("fails a call's users' end with the cause when a user it added fails", async () => {
  const control = {};
  const users = callUsers(control);
  const broken = new Error("the signal broke");
  users.add(Promise.reject(broken));
  users.close();
  const record = callUsersEnded(control);
  assert(record, "the closed call has no users' record");
  const ended = awaitedLater(record);
  const ending = folders.acquire(
    () => ended,
    "ends by itself",
    "the call's users"
  );
  expect(await folders.rejection(ending, "CALL_USERS_END")).toBe(broken);
});
