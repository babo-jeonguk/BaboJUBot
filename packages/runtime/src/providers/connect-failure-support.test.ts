import net from "node:net";
import path from "node:path";
import { outerMarginMs, within } from "@babojubot/process/test-support";
import { expect, it, vi } from "vitest";
import {
  failingRelayCloses,
  holdingConnectsDuring,
  holdsOwner,
  resetServerFaults,
  serverFaults,
} from "./connect-failure-support.ts";
import {
  acquireListener,
  awaitedLater,
  folderMakeMs,
} from "@babojubot/process/test-cleanup";
import { drivenTestFolders, testFolders } from "@babojubot/process/testing";

/** 시험마다의 자원(폴더·서버)과 대역 되돌리기의 소유자. */
const folders = testFolders();

// 연결 붙잡기 대역(`holdingConnectsDuring`)이 붙잡은 연결은 그 무장을 맡은 시험 자원 소유자가 얻고 놓는다. 모듈 칸에 담아 다른
// hook(afterEach)이 끊던 것은 그 hook과 무장 끝의 순서에 기대, 끝나지 않은 무장의 늦은 연결이 다음 시험의 묶음에 들어갔다.
vi.mock("node:net", async (importOriginal) =>
  (await import("./connect-failure-support.ts")).failingNet(
    await importOriginal()
  )
);

it("hands a held connect to the owner of its arming, whose cleanup ends it and confirms its close", async () => {
  // 정리를 시험이 직접 부르는 소유자(본문이 부르기 전에 실패해도 시험 끝에 같은 정리가 돈다).
  const owner = drivenTestFolders();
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
  await owner.cleanup();
  expect(socket.destroyed).toBe(true);
  // 정리가 닫힘을 이미 확인했다: 두 사건은 이미 왔고, 상한은 여유뿐이다.
  await within(closed, outerMarginMs, "the held connect did not close");
  expect(
    await within(failure, outerMarginMs, "the held connect did not fail")
  ).toMatchObject({
    code: "ECONNABORTED",
  });
});

/** 대역이 잡은 닫기가 끝나지 않는 장면에서 판정 단계가 받는 기한. 짧을수록 시험이 빨리 끝나고, 결과(기한 실패)는 길이와 무관하다. */
const heldCloseMs = 200;

// 닫기 결함의 판정 단계는 받은 중계 닫기의 거절을 그 기한 안의 단계 실패로 남긴다: 그 뒤 대역이 잡은 닫기를 기다리다 기한이 지나도
// 그 거절이 기한 실패와 함께 드러난다(#270 기록 7333373901). 거절을 값으로 바꾼 뒤 단계에 넘기면 단계는 이행으로 남아 거절이 사라졌다.
// 이 단계가 판정하는 중계(relay.ts의 egress·tools·inbound 파일 소켓)는 격리 실행에만 있고, Windows는 Docker 격리를 지원하지 않아
// (docs/providers.md 「격리 실행」) 그 중계가 없다. Windows의 Node는 파일 소켓 경로로 듣지도 않는다(named pipe만).
it.skipIf(process.platform === "win32")(
  "reports the relays' close failure with the deadline when a close the double caught does not end",
  async () => {
    // 대역 결함은 모듈 칸이라 이 시험의 끝에 되돌린다(맨 먼저 맡겨 맨 나중에).
    folders.own(async () => resetServerFaults(), "resetting the server faults");
    // 판정하는 소유자: 기한이 지난 뒤에도 도는 판정의 실패는 그 기한 실패가 이미 알렸으므로 모아만 둔다.
    const late: Error[] = [];
    const judging = drivenTestFolders({
      stopTimeoutMs: heldCloseMs,
      lateFailure: (failure) => late.push(failure),
    });
    const dir = await folders.within(
      folders.make("close-fault-"),
      folderMakeMs,
      "the socket folder was not made"
    );
    const at = path.join(dir, "relay.sock");
    // 판정하는 소유자가 서버를 얻어 그 정리가 닫기의 결과를 받는다.
    await acquireListener(
      judging,
      () => net.createServer(),
      { path: at },
      "the relay server"
    );
    // 이 시험의 닫기를 붙잡는 문은 판정하는 소유자 밖의 것이라 그 정리가 열지 않는다. 시험의 소유자가 정리 첫 단계에서 연다.
    const holding = holdsOwner(folders);
    folders.atClose(() => holding.giveUp());
    serverFaults.holdClose = {
      at: (address) => address === at,
      held: holding.holds.gate(),
    };
    const refused = new Error("the relay close failed");
    failingRelayCloses(
      judging,
      (address) => address === at,
      () => {
        // 붙잡힌 닫기는 결함에 잡혀 판정이 그 끝을 기다린다. 닫기의 결과는 시험의 소유자가 서버를 놓을 때 받는다.
        return Promise.reject(refused);
      }
    );
    await expect(judging.cleanup()).rejects.toThrow(refused.message);
    expect(late).toEqual([]);
  }
);
