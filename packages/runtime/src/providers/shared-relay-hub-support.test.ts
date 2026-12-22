import { manualClock, testedRoundsOn } from "@babojubot/process/test-support";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import {
  SharedRelayHubFailure,
  relayHubShare,
} from "./shared-relay-hub-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 빌린 hub로 연 중계가 듣기 시작하기까지. */
    SHARED_RELAY_READY: Record<string, never>;
    /** 빌린 hub로 연 중계를 닫기까지. */
    SHARED_RELAY_CLOSE: Record<string, never>;
  }
}

const folders = testFolders({ tier: "quick" });
const identity = { organizationId: "organization", agentId: "agent" };

/** 파일 수명의 hub를 이 시험의 소유자가 쥐게 준비한다(시험이 끝나면 닫힌다). */
async function prepared() {
  const share = relayHubShare();
  await share.prepare(folders);
  return share;
}

// Windows는 Docker 격리를 지원하지 않는다(docs/providers.md 격리 실행).
it.skipIf(process.platform === "win32")(
  "lends a test the shared hub and passes its end when every relay it opened was closed",
  async () => {
    const share = await prepared();
    const first = testedRoundsOn(folders, manualClock(), "quick");
    share.begin(first.owner);
    const relay = share.hub.open({ identity, required: [] });
    await folders.step("SHARED_RELAY_READY", () => relay.ready);
    await folders.step("SHARED_RELAY_CLOSE", () => relay.close());
    expect(await first.settle()).toEqual([]);
    // 다음 시험도 같은 hub를 빌린다.
    const next = testedRoundsOn(folders, manualClock(), "quick");
    share.begin(next.owner);
    const again = share.hub.open({ identity, required: [] });
    await folders.step("SHARED_RELAY_CLOSE", () => again.close());
    expect(await next.settle()).toEqual([]);
  }
);

// Windows는 Docker 격리를 지원하지 않는다(docs/providers.md 격리 실행).
it.skipIf(process.platform === "win32")(
  "fails the test that leaves a relay open and refuses every later test the shared hub",
  async () => {
    const share = await prepared();
    const leaving = testedRoundsOn(folders, manualClock(), "quick");
    share.begin(leaving.owner);
    const left = share.hub.open({ identity, required: [] });
    await folders.step("SHARED_RELAY_READY", () => left.ready);
    expect(await leaving.settle()).toEqual([
      failureOf(SharedRelayHubFailure, { code: "LEFT_OPEN", open: 1 }),
    ]);
    const later = testedRoundsOn(folders, manualClock(), "quick");
    expect(() => share.begin(later.owner)).toThrow(
      failureOf(SharedRelayHubFailure, { code: "EARLIER_TEST_LEFT_OPEN" })
    );
    expect(await later.settle()).toEqual([]);
  }
);

// Windows는 Docker 격리를 지원하지 않는다(docs/providers.md 격리 실행).
it.skipIf(process.platform === "win32")(
  "counts a relay still closing when its test ends as left open",
  async () => {
    const share = await prepared();
    const failing = testedRoundsOn(folders, manualClock(), "quick");
    share.begin(failing.owner);
    const relay = share.hub.open({ identity, required: [] });
    await folders.step("SHARED_RELAY_READY", () => relay.ready);
    const closed = awaitedLater(relay.close());
    // 닫기가 끝나기 전에 시험이 끝나면 그 중계는 아직 열린 것이다.
    expect(await failing.settle()).toEqual([
      failureOf(SharedRelayHubFailure, { code: "LEFT_OPEN", open: 1 }),
    ]);
    await folders.step("SHARED_RELAY_CLOSE", () => closed);
  }
);

it("refuses to change the shared hub's fixed policy or to close it from a test", async () => {
  const share = await prepared();
  const rounds = testedRoundsOn(folders, manualClock(), "quick");
  share.begin(rounds.owner);
  const fixed = failureOf(SharedRelayHubFailure, { code: "FIXED_POLICY" });
  expect(() =>
    share.hub.attach({
      research: async () => [],
      tools: () => {},
      protectedPorts: () => [],
    })
  ).toThrow(fixed);
  await expect(share.hub.close()).rejects.toEqual(fixed);
  await expect(share.hub.revalidate()).rejects.toEqual(fixed);
  expect(await rounds.settle()).toEqual([]);
});

it("refuses a relay outside a test that borrowed the hub, and before the hub is prepared", async () => {
  const unprepared = relayHubShare();
  const rounds = testedRoundsOn(folders, manualClock(), "quick");
  unprepared.begin(rounds.owner);
  expect(() => unprepared.hub.open({ identity, required: [] })).toThrow(
    failureOf(SharedRelayHubFailure, { code: "NOT_PREPARED" })
  );
  expect(await rounds.settle()).toEqual([]);
  const share = await prepared();
  expect(() => share.hub.open({ identity, required: [] })).toThrow(
    failureOf(SharedRelayHubFailure, { code: "OUTSIDE_TEST" })
  );
});
