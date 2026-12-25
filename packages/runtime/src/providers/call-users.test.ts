import { assert, expect, it } from "vitest";
import { InvariantBroken } from "@babojubot/contracts";
import { awaitedLater, neverAborted } from "@babojubot/process/test-cleanup";
import { testFolders } from "@babojubot/process/testing";
import {
  callUsers,
  callUsersEnded,
  trackProbeUsers,
  usersEndedOf,
} from "./users-ended.ts";
import type { OpenRelay } from "./relay.ts";
import { sharedRelayHub } from "./shared-relay-hub-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 호출의 쓰는 쪽이 끝나기까지. */
    CALL_USERS_END: Record<string, never>;
    /** 단 신호가 끝나기까지. */
    CALL_USERS_ADDED: Record<string, never>;
    /** 시험 호출의 중계를 닫기까지. */
    CALL_USERS_RELAY_CLOSE: Record<string, never>;
    /** 격리 검사의 쓰는 쪽 끝이 오기까지. */
    CALL_USERS_PROBE_END: Record<string, never>;
    /** 격리 검사 호출이 끝나기까지. */
    CALL_USERS_PROBE_DONE: Record<string, never>;
  }
}

const folders = testFolders({ tier: "quick" });
const relayHub = sharedRelayHub(folders);
const identity = { organizationId: "organization", agentId: "agent" };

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
  expect(() => users.add(Promise.resolve())).toThrow(InvariantBroken);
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

// Windows는 Docker 격리를 지원하지 않는다(docs/providers.md 격리 실행): 격리 검사와 그 중계는 Linux·macOS에서만 연다.
it.skipIf(process.platform === "win32")(
  "refuses a second registration of the probe's relay, and the first evidence still decides the end",
  async () => {
    const relay = relayHub.open({ identity, required: [] });
    await folders.step("CALL_USERS_RELAY_CLOSE", () => relay.close());
    const gate = folders.gate();
    const running = trackProbeUsers((opened) => {
      opened(relay, Promise.resolve(true));
      expect(() => opened(relay, Promise.resolve(false))).toThrow(
        InvariantBroken
      );
      return gate.wait(neverAborted).then(() => "probed");
    });
    const ended = usersEndedOf(running);
    assert(ended, "the probe has no users' record");
    const seen = { ended: false, callEnded: false };
    const ending = folders.observe(
      ended.then(() => {
        seen.ended = true;
      }),
      "the probe's users ending"
    );
    const calling = folders.observe(
      running.then((value) => {
        seen.callEnded = true;
        return value;
      }),
      "the probe call ending"
    );
    await folders.wait(ending, "CALL_USERS_PROBE_END");
    expect(seen.ended).toBe(true);
    expect(seen.callEnded).toBe(false);
    gate.open();
    expect(await folders.wait(calling, "CALL_USERS_PROBE_DONE")).toBe("probed");
    expect(seen.callEnded).toBe(true);
  }
);

// Windows는 Docker 격리를 지원하지 않는다(docs/providers.md 격리 실행): 격리 검사와 그 중계는 Linux·macOS에서만 연다.
it.skipIf(process.platform === "win32")(
  "refuses a registration after the probe ended, and the end is the probe's end",
  async () => {
    const relay = relayHub.open({ identity, required: [] });
    await folders.step("CALL_USERS_RELAY_CLOSE", () => relay.close());
    const finish = Promise.withResolvers<string>();
    let opened!: (relay: OpenRelay, clientStopped: Promise<boolean>) => void;
    const running = trackProbeUsers((publish) => {
      opened = publish;
      return finish.promise;
    });
    const calling = folders.observe(
      running.then((value) => value),
      "the probe call ending"
    );
    finish.resolve("probed");
    expect(await folders.wait(calling, "CALL_USERS_PROBE_DONE")).toBe("probed");
    const ended = usersEndedOf(running);
    assert(ended, "the probe has no users' record");
    expect(() => opened(relay, Promise.resolve(true))).toThrow(InvariantBroken);
    await folders.wait(
      folders.observe(
        ended.then(() => undefined),
        "the probe's users ending"
      ),
      "CALL_USERS_PROBE_END"
    );
  }
);

it("a probe that never published its relay ends its users with the probe's end", async () => {
  const gate = folders.gate();
  const order: string[] = [];
  const running = trackProbeUsers(() =>
    gate.wait(neverAborted).then(() => "probed")
  );
  const callEnded = running.then(() => {
    order.push("call");
  });
  const ended = usersEndedOf(running);
  assert(ended, "the probe has no users' record");
  const usersEnded = ended.then(() => {
    order.push("users");
  });
  const observed = folders.observe(
    Promise.all([callEnded, usersEnded]),
    "the probe's users ending"
  );
  gate.open();
  await folders.wait(observed, "CALL_USERS_PROBE_END");
  expect(order).toEqual(["call", "users"]);
});
