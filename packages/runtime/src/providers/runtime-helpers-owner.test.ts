import http from "node:http";
import { hasErrorCode } from "@babojubot/contracts";
import { acquireListener, awaitedLater } from "@babojubot/process/test-cleanup";
import { manualClock, testedRoundsOn } from "@babojubot/process/test-support";
import {
  failureOf,
  testFolders,
  TestResourceFailure,
} from "@babojubot/process/testing";
import { expect, it } from "vitest";
import {
  acpWorkspace,
  runOwnedAcpSession,
  testAcpSessionOptions,
  writeRecordingAcpPeer,
} from "./acp-test-support.ts";
import { attachedRelayHub, request } from "./test-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 가짜 peer가 세션에 들어가 프롬프트를 받기까지. */
    ACP_PEER_ENTERED: Record<string, never>;
    /** 시험 대상 회차에서 실제 폴더가 만들어지기까지. */
    ACP_FOLDER_READY: Record<string, never>;
    /** 실제 ACP 세션 입구 서버가 듣기 시작하기까지. */
    ACP_LISTENER_READY: Record<string, never>;
    /** 실제 ACP peer 파일이 쓰이기까지. */
    ACP_FILE_WRITTEN: Record<string, never>;
  }
}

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
  const root = await owner.wait(
    owner.observe(
      rounds.owner.within(
        rounds.owner.make("runtime-helpers-owner-"),
        "ACP_FOLDER"
      ),
      "the session folder being made"
    ),
    "ACP_FOLDER_READY"
  );
  const entered = owner.signal();
  const entry = await owner.wait(
    owner.observe(
      acquireListener(
        rounds.owner,
        () =>
          http.createServer((_req, res) => {
            entered.fire();
            res.writeHead(200);
            res.end("ok");
          }),
        { port: 0, host: "127.0.0.1" },
        "the ACP session entry"
      ),
      "the ACP session entry listening"
    ),
    "ACP_LISTENER_READY"
  );
  const address = entry.address();
  if (!address || typeof address === "string")
    throw new Error("the ACP session entry has no port");
  const { script } = await owner.wait(
    owner.observe(
      writeRecordingAcpPeer(rounds.owner, root, {
        expectedArgs: ["acp"],
        body: [
          "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
          "  else if (msg.method === 'session/new') out({ id: msg.id, result: { sessionId: 's-running' } });",
          `  else if (msg.method === 'session/prompt') await fetch(${JSON.stringify(`http://127.0.0.1:${address.port}/`)});`,
        ].join("\n"),
      }),
      "the recording ACP peer file being written"
    ),
    "ACP_FILE_WRITTEN"
  );
  let ended = false;
  const run = awaitedLater(
    runOwnedAcpSession(
      rounds.owner,
      testAcpSessionOptions(root, [process.execPath, script]),
      { ...request(), workspace: acpWorkspace(root) }
    ).then((value) => {
      ended = true;
      return value;
    })
  );
  await owner.wait(entered.arrived, "ACP_PEER_ENTERED", {
    unless: owner.observe(run, "the ACP session run"),
  });
  expect(await rounds.settle()).toEqual([]);
  expect(ended).toBe(true);
  const { result } = await run;
  expect(result).toEqual({
    stopReason: "cancelled",
    error: null,
    summary: null,
    usage: null,
    nextSession: null,
  });
});

it("fails waiting for the peer by name when the session ends before the peer enters", async () => {
  const rounds = testedRoundsOn(owner, manualClock(), "process");
  const root = await owner.wait(
    owner.observe(
      rounds.owner.within(
        rounds.owner.make("runtime-helpers-owner-"),
        "ACP_FOLDER"
      ),
      "the session folder being made"
    ),
    "ACP_FOLDER_READY"
  );
  const entered = owner.signal();
  const { script } = await owner.wait(
    owner.observe(
      writeRecordingAcpPeer(rounds.owner, root, {
        expectedArgs: ["acp"],
        body: [
          "  if (msg.method === 'initialize') out({ id: msg.id, result: { protocolVersion: 1 } });",
          "  else if (msg.method === 'session/new') out({ id: msg.id, error: { code: -32000, message: 'refused' } });",
        ].join("\n"),
      }),
      "the recording ACP peer file being written"
    ),
    "ACP_FILE_WRITTEN"
  );
  const run = awaitedLater(
    runOwnedAcpSession(
      rounds.owner,
      testAcpSessionOptions(root, [process.execPath, script]),
      { ...request(), workspace: acpWorkspace(root) }
    )
  );
  await expect(
    owner.wait(entered.arrived, "ACP_PEER_ENTERED", {
      unless: owner.observe(run, "the ACP session run"),
    })
  ).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "ENDED_BEFORE_ARRIVAL", what: "ACP_PEER_ENTERED" },
    })
  );
  await run;
  expect(await rounds.settle()).toEqual([]);
});
