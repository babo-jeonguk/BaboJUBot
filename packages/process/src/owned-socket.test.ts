import { listeningAddress } from "./listening-address.ts";
import net from "node:net";
import { expect, it } from "vitest";
import { failureOf, sameAs } from "./failure-of-support.ts";
import { TestResourceFailure } from "./resource-owner-failure-support.ts";
import { StageTimeout } from "./stage-timeout-support.ts";
import { TestAcquireFailure } from "./test-cleanup-failure.ts";
import { acquireListener, awaitedLater } from "./test-cleanup.ts";
import { ownedSocket } from "./test-connect.ts";
import { testFolders } from "./test-folders.ts";
import { manualClock } from "./test-support.ts";
import { stageTierMs } from "./test-tiers.ts";
import { testedRoundsOn } from "./tiered-owner-support.ts";
import { realMonotonicClock } from "./within-support.ts";

// 실제 폴더가 필요한 시험이 아니므로 바깥 소유자는 정리만 맡는다: 시험 대상 회차의 실패는 본문이 직접 본다.
const outer = testFolders({ tier: "process" });
const opened = (
  clock: Parameters<typeof testedRoundsOn>[1] = realMonotonicClock
) => testedRoundsOn(outer, clock, "process");

it("destroys a socket that never connects at its owner's cleanup", async () => {
  const rounds = opened();
  const connection = ownedSocket(
    rounds.owner,
    () => new net.Socket(),
    "a socket that never connects"
  );
  expect(connection.socket.destroyed).toBe(false);
  await rounds.finish("passed");
  expect(connection.socket.destroyed).toBe(true);
});

it("fails the cleanup with an error the socket emitted after it connected", async () => {
  const rounds = opened();
  const server = await acquireListener(
    rounds.owner,
    () => net.createServer(),
    { port: 0, host: "127.0.0.1" },
    "the socket listener"
  );
  const { port } = listeningAddress(server);
  const connection = ownedSocket(
    rounds.owner,
    () => net.connect(port, "127.0.0.1"),
    "the connected socket"
  );
  await connection.connected();
  const boom = Object.assign(new Error("boom"), { code: "EPROTO" });
  connection.socket.emit("error", boom);
  await expect(rounds.finish("passed")).rejects.toBeDefined();
  expect(rounds.ended().failures).toEqual([sameAs(boom)]);
});

it("keeps the disconnect error as the cause when a socket closes before it connected", async () => {
  const rounds = opened();
  const what = "a socket reset before it connected";
  const connection = ownedSocket(
    rounds.owner,
    () => {
      const socket = new net.Socket();
      socket.destroy(
        Object.assign(new Error("the connection reset before connecting"), {
          code: "ECONNRESET",
        })
      );
      return socket;
    },
    what
  );
  await expect(connection.connected()).rejects.toEqual(
    failureOf(TestAcquireFailure, {
      code: "CLOSED_BEFORE_CONNECT",
      detail: { code: "CLOSED_BEFORE_CONNECT", what },
      cause: expect.objectContaining({ code: "ECONNRESET" }),
    })
  );
  await expect(rounds.finish("failed")).rejects.toEqual(
    failureOf(TestResourceFailure, {
      code: "UNRECEIVED_FAILURE",
      detail: { code: "UNRECEIVED_FAILURE", what: "SOCKET_CONNECT" },
      cause: failureOf(TestAcquireFailure, {
        code: "CLOSED_BEFORE_CONNECT",
        detail: { code: "CLOSED_BEFORE_CONNECT", what },
        cause: expect.objectContaining({ code: "ECONNRESET" }),
      }),
    })
  );
});

it("fails a connection that never finishes by its stage and destroys the socket", async () => {
  const clock = manualClock();
  const rounds = opened(clock);
  const connection = ownedSocket(
    rounds.owner,
    () => new net.Socket(),
    "a socket that never connects"
  );
  // 소켓의 놓기도 끊으므로, 놓기 전 정리 단계에서 abort가 끊었는지 본다.
  rounds.owner.own(async () => {
    expect(connection.socket.destroyed).toBe(true);
  }, "checking the stalled socket");
  const connected = awaitedLater(connection.connected());
  clock.advance(stageTierMs.step);
  await expect(connected).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "SOCKET_CONNECT",
      ms: stageTierMs.step,
    })
  );
  await rounds.finish("failed");
  expect(connection.socket.destroyed).toBe(true);
});
