import net from "node:net";
import path from "node:path";
import {
  StageTimeout,
  manualClock,
  stageTierMs,
  stagesOf,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import { expect, it, vi } from "vitest";
import {
  failingRelayCloses,
  holdingConnectsDuring,
  holdsOwner,
  withRelayClosePlan,
} from "./connect-failure-support.ts";
import { acquireListener, awaitedLater } from "@babojubot/process/test-cleanup";
import { failureOf, sameAs, testFolders } from "@babojubot/process/testing";
import { combinedFailure } from "@babojubot/contracts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 붙잡은 연결의 대역 시험 폴더가 만들어지기까지. */
    CONNECT_FAILURE_FOLDER: Record<string, never>;
  }
}

const folders = testFolders({ tier: "quick" });

// 붙잡은 연결은 그 무장을 맡은 시험 자원 소유자가 얻고 놓는다: 다른 hook이 끊으면 무장 끝과의 순서에 기대 늦은 연결이 다음 시험에 들어간다.
vi.mock("node:net", async (importOriginal) =>
  (await import("./connect-failure-support.ts")).failingNet(
    await importOriginal()
  )
);

it("binds a relay close plan to the servers made in its call across overlapping closes", async () => {
  const root = await folders.within(
    folders.make("close-plan-"),
    "CONNECT_FAILURE_FOLDER"
  );
  const atFirst = path.join(root, "first.sock");
  const atOther = path.join(root, "other.sock");
  const atSecond = path.join(root, "second.sock");
  const holding = holdsOwner(folders);
  const hold = holding.holds.gate();
  const first = withRelayClosePlan(
    folders,
    {
      matches: (address) => address === atFirst,
      hold,
      failure: { code: "EBUSY" },
    },
    async () => ({
      matched: await acquireListener(
        folders,
        () => net.createServer(),
        { path: atFirst },
        "the first relay server"
      ),
      unmatched: await acquireListener(
        folders,
        () => net.createServer(),
        { path: atOther },
        "the other relay server"
      ),
    })
  );
  const { matched, unmatched } = await first.result;
  const firstClosed = awaitedLater(
    new Promise<Error | undefined>((resolve) =>
      matched.close((error) => resolve(error))
    )
  );
  // 같은 계획 안에서도 맞지 않는 서버는 정말 열려 있다가 실제로 닫힌다.
  expect(unmatched.listening).toBe(true);
  expect(first.failedAt).toEqual([]);
  const otherClosed = new Promise<Error | undefined>((resolve) =>
    unmatched.close((error) => resolve(error))
  );
  expect(
    await folders.step("CLOSABLE_CLOSE", () => otherClosed)
  ).toBeUndefined();
  expect(unmatched.listening).toBe(false);
  expect(first.failedAt).toEqual([]);

  const second = withRelayClosePlan(
    folders,
    {
      matches: (address) => address === atFirst,
      failure: { code: "EBUSY" },
    },
    () =>
      acquireListener(
        folders,
        () => net.createServer(),
        { path: atSecond },
        "the second relay server"
      )
  );
  const secondServer = await second.result;
  expect(secondServer.listening).toBe(true);
  const secondClosed = new Promise<Error | undefined>((resolve) =>
    secondServer.close((error) => resolve(error))
  );
  expect(
    await folders.step("CLOSABLE_CLOSE", () => secondClosed)
  ).toBeUndefined();
  expect(secondServer.listening).toBe(false);
  expect(second.failedAt).toEqual([]);

  // 첫 계획으로 만든 서버의 늦은 닫기는 두 번째 계획이 아닌 첫 계획에 남는다.
  hold.open();
  expect(await folders.step("CLOSABLE_CLOSE", () => firstClosed)).toMatchObject(
    {
      code: "EBUSY",
    }
  );
  expect(first.failedAt).toEqual([atFirst]);
  expect(second.failedAt).toEqual([]);
});

it("hands a held connect to the owner of its arming, whose cleanup ends it and confirms its close", async () => {
  const rounds = testedRoundsOn(folders, manualClock(), "quick");
  // 아무도 듣지 않는 포트. 붙잡은 연결은 붙지 않은 채 남는다.
  const port = 1;
  const { held } = holdingConnectsDuring(rounds.owner, port, () =>
    net.connect({ port, host: "127.0.0.1" })
  );
  const [socket] = held;
  if (!socket) throw new Error("the connect was not held");
  // 끊길 때의 오류와 닫힘을 따로 듣는다(닫힘을 기다리는 `events.once`는 그 전의 `error`로 거절된다).
  const failure = folders.observe(socket, "error");
  const closed = folders.observe(socket, "close");
  expect(socket.destroyed).toBe(false);
  const errors = await rounds.settle();
  expect(errors).toEqual([]);
  expect(socket.destroyed).toBe(true);
  const [error] = await folders.wait(failure, "HELD_SOCKET_ERROR");
  expect({ code: (error as NodeJS.ErrnoException).code }).toEqual({
    code: "ECONNABORTED",
  });
  expect(await folders.wait(closed, "HELD_SOCKET_CLOSED")).toEqual([]);
});

// 판정 단계는 받은 중계 닫기의 거절을 기한 안의 단계 실패로 남겨, 그 뒤 기한이 지나도 그 거절이 기한 실패와 함께 드러난다.
// 이 중계(relay.ts의 파일 소켓)는 Docker 격리에만 있는데 Windows는 그 격리를 지원하지 않고, Node도 파일 소켓 경로로 듣지 않는다.
it.skipIf(process.platform === "win32")(
  "reports the relays' close failure with the deadline when a close the double caught does not end",
  async () => {
    const clock = manualClock();
    const late: Error[] = [];
    const rounds = testedRoundsOn(folders, clock, "quick", {
      lateFailure: (failure) => late.push(failure),
    });
    const judging = rounds.owner;
    const dir = await folders.within(
      folders.make("close-fault-"),
      "CONNECT_FAILURE_FOLDER"
    );
    const at = path.join(dir, "relay.sock");
    const holding = holdsOwner(folders);
    folders.atClose(() => holding.giveUp());
    const caught = folders.signal();
    const refused = new Error("the relay close failed");
    const { result: listening } = failingRelayCloses(
      judging,
      {
        matches: (address) => address === at,
        hold: holding.holds.gate(),
        onHeld: () => caught.fire(),
        failure: { code: "EBUSY" },
      },
      () =>
        acquireListener(
          judging,
          () => net.createServer(),
          { path: at },
          "the relay server"
        ),
      () => Promise.reject(refused)
    );
    // 판정하는 소유자가 서버를 얻은 뒤에 판정을 맡긴다: 닫힘 단계가 붙잡히는 순간을 여기서 기다린다.
    await listening;
    const settling = awaitedLater(rounds.settle());
    await folders.wait(caught.arrived, "CLOSABLE_CLOSE");
    await clock.whenScheduled(stageTierMs.step);
    await Promise.resolve();
    clock.advance(stageTierMs.step);
    const errors = await settling;
    expect(errors).toEqual([
      sameAs(refused),
      failureOf(StageTimeout, {
        budget: "stage",
        stage: "RELEASE",
        ms: stageTierMs.step,
        subject: {},
      }),
    ]);
    expect(combinedFailure(errors, "the test failed at its end")).toEqual(
      failureOf(AggregateError, {
        errors: [
          sameAs(refused),
          failureOf(StageTimeout, {
            budget: "stage",
            stage: "RELEASE",
            ms: stageTierMs.step,
            subject: {},
          }),
        ],
      })
    );
    const timeout = errors[1];
    if (!(timeout instanceof StageTimeout))
      throw new Error("expected the release deadline failure");
    expect(stagesOf(timeout)).toEqual({
      waiting: [{ code: "CLOSABLE_CLOSE", progress: "none" }],
      inProgress: [{ kind: "release", stage: "RELEASE", cancelled: false }],
    });
    expect(late).toEqual([]);
  }
);
