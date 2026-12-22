import net from "node:net";
import { expect, it } from "vitest";
import { sameAs } from "./failure-of-support.ts";
import { acquireListener } from "./test-cleanup.ts";
import { ownedSocket } from "./test-connect.ts";
import { testFolders } from "./test-folders.ts";
import { testedRoundsOn } from "./tiered-owner-support.ts";
import { realMonotonicClock } from "./within-support.ts";

// 실제 폴더가 필요한 시험이 아니므로 바깥 소유자는 정리만 맡는다: 시험 대상 회차의 실패는 본문이 직접 본다.
const outer = testFolders({ tier: "process" });
const opened = () => testedRoundsOn(outer, realMonotonicClock, "process");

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
  const { port } = server.address() as net.AddressInfo;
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
