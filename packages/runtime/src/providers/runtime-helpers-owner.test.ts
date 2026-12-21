import { hasErrorCode } from "@babojubot/contracts";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { manualClock, testedRoundsOn } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import {
  acpWorkspace,
  runOwnedAcpSession,
  testAcpSessionOptions,
  writeRecordingAcpPeer,
} from "./acp-test-support.ts";
import { attachedRelayHub, request } from "./test-support.ts";

const owner = testFolders({ tier: "process" });

it("closes the relay hub the tiered face acquired before the round ends", async () => {
  const rounds = testedRoundsOn(owner, manualClock(), "process");
  const hub = attachedRelayHub(rounds.owner);
  expect(await rounds.settle()).toEqual([]);
  // 닫힌 hub는 새 중계를 열지 않는다: 닫기가 연결 처리기를 뗀 상태의 거절이다.
  let refused: unknown;
  try {
    hub.open({
      identity: { organizationId: "organization", agentId: "agent" },
      required: [],
    });
  } catch (error) {
    refused = error;
  }
  expect(hasErrorCode("relay_not_ready")(refused)).toBe(true);
});

it("stops an ACP session left running and confirms its end before the round closes", async () => {
  const rounds = testedRoundsOn(owner, manualClock(), "process");
  const root = await rounds.owner.within(
    rounds.owner.make("runtime-helpers-owner-"),
    "ACP_FOLDER"
  );
  const { script } = await writeRecordingAcpPeer(rounds.owner, root, {
    expectedArgs: ["acp"],
    body: [
      "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
      "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 's-running' } });",
    ].join("\n"),
  });
  const run = awaitedLater(
    runOwnedAcpSession(
      rounds.owner,
      testAcpSessionOptions(root, [process.execPath, script]),
      { ...request(), workspace: acpWorkspace(root) }
    )
  );
  expect(await rounds.settle()).toEqual([]);
  const { result } = await run;
  expect(result).toEqual({
    stopReason: "cancelled",
    error: null,
    summary: null,
    usage: null,
    nextSession: null,
  });
});
