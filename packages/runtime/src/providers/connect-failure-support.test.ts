import net from "node:net";
import { within } from "@babojubot/process/test-support";
import { expect, it, onTestFinished, vi } from "vitest";
import { holdingConnectsDuring } from "./connect-failure-support.ts";
import { testFolders } from "./test-folders.ts";
import { awaitedLater } from "@babojubot/process/test-cleanup";

// 연결 붙잡기 대역(`holdingConnectsDuring`)이 붙잡은 연결은 그 무장을 맡은 시험 자원 소유자가 얻고 놓는다. 모듈 칸에 담아 다른
// hook(afterEach)이 끊던 것은 그 hook과 무장 끝의 순서에 기대, 끝나지 않은 무장의 늦은 연결이 다음 시험의 묶음에 들어갔다.
vi.mock("node:net", async (importOriginal) =>
  (await import("./connect-failure-support.ts")).failingNet(
    await importOriginal()
  )
);

it("hands a held connect to the owner of its arming, whose cleanup ends it and confirms its close", async () => {
  let cleanup!: () => Promise<void>;
  const owner = testFolders((run) => {
    cleanup = run;
  });
  // 본문이 정리를 부르기 전에 실패해도 얻은 것이 남지 않게 같은 정리를 시험 끝에도 건다(이미 돈 정리는 다시 돌아도 아무것도 하지 않는다).
  onTestFinished(() => cleanup());
  // 아무도 듣지 않는 포트. 붙잡은 연결은 붙지 않은 채 남는다.
  const port = 1;
  const { held } = holdingConnectsDuring(owner, port, () =>
    net.connect({ port, host: "127.0.0.1" })
  );
  const [socket] = held;
  if (!socket) throw new Error("the connect was not held");
  // 끊길 때의 오류와 닫힘을 따로 듣는다(닫힘을 기다리는 `events.once`는 그 전의 `error`로 거절된다).
  const failure = awaitedLater(
    new Promise<unknown>((resolve) => socket.once("error", resolve))
  );
  const closed = awaitedLater(
    new Promise<void>((resolve) => socket.once("close", () => resolve()))
  );
  expect(socket.destroyed).toBe(false);
  await cleanup();
  expect(socket.destroyed).toBe(true);
  await within(closed, 5_000, "the held connect did not close");
  expect(
    await within(failure, 5_000, "the held connect did not fail")
  ).toMatchObject({
    code: "ECONNABORTED",
  });
});
