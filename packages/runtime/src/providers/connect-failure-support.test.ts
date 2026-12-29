import net from "node:net";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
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
  RelayCloseFailure,
  failingRelayCloses,
  holdingConnectsDuring,
  holdsOwner,
  withRelayClosePlan,
} from "./connect-failure-support.ts";
import { acquireListener, awaitedLater } from "@babojubot/process/test-cleanup";
import {
  failureOf,
  sameAs,
  testFolders,
  needs,
} from "@babojubot/process/testing";
import { combinedFailure, hasErrorCode } from "@babojubot/contracts";
import { listenAttempt } from "@babojubot/process";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 붙잡은 연결의 대역 시험 폴더가 만들어지기까지. */
    CONNECT_FAILURE_FOLDER: Record<string, never>;
    /** 대역 시험이 폴더에 파일을 쓰는 단계. */
    CONNECT_FAILURE_IO: Record<string, never>;
    /** 듣기를 시작하지 못한 서버가 그 실패를 알리기까지. */
    CONNECT_FAILURE_LISTEN: Record<string, never>;
    /** 실제 중계 서버가 듣기 시작하기까지. */
    CONNECT_FAILURE_LISTEN_READY: Record<string, never>;
    /** 판정 정리의 놓기 단계 상한이 걸리기까지. */
    CONNECT_FAILURE_RELEASE_LIMIT: Record<string, never>;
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
  const id = randomUUID();
  let root: string | undefined;
  const socketPath = async (name: string) => {
    if (process.platform === "win32") {
      return `\\\\.\\pipe\\close-plan-${id}-${name}`;
    }
    root ??= await folders.within(
      folders.make("close-plan-"),
      "CONNECT_FAILURE_FOLDER"
    );
    return path.join(root, `${name}.sock`);
  };
  const atFirst = await socketPath("first");
  const atOther = await socketPath("other");
  const atSecond = await socketPath("second");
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
      matched: await folders.within(
        folders.acquire(
          async () => {
            const server = net.createServer();
            await listenAttempt(server, () => server.listen(atFirst));
            return server;
          },
          (server) =>
            new Promise<void>((resolve, reject) =>
              server.close((error) => (error ? reject(error) : resolve()))
            ),
          "the first relay server",
          {
            // 계획이 넣은 실패만 받는다: 그 서버는 실제로 닫혔다.
            failedRelease: async (failure, server) => {
              if (server.listening || !hasErrorCode("EBUSY")(failure))
                throw failure;
            },
          }
        ),
        "CONNECT_FAILURE_LISTEN_READY"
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
  const firstClosed = awaitedLater(folders.end(matched));
  // 같은 계획 안에서도 맞지 않는 서버는 정말 열려 있다가 실제로 닫힌다.
  expect(unmatched.listening).toBe(true);
  expect(first.failedAt).toEqual([]);
  await folders.end(unmatched);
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
  await folders.end(secondServer);
  expect(secondServer.listening).toBe(false);
  expect(second.failedAt).toEqual([]);

  // 첫 계획으로 만든 서버의 늦은 닫기는 두 번째 계획이 아닌 첫 계획에 남는다.
  hold.open();
  await expect(firstClosed).rejects.toMatchObject({ code: "EBUSY" });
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
it(
  "reports the relays' close failure with the deadline when a close the double caught does not end",
  needs("file-path-socket"),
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
    // 판정하는 소유자가 서버를 얻은 뒤에 판정을 맡긴다: 닫힘 단계가 붙잡히는 순간을 여기서 기다린다.
    await folders.wait(
      folders.observe(
        failingRelayCloses(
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
        ).result,
        "the relay server listening"
      ),
      "CONNECT_FAILURE_LISTEN_READY"
    );
    const settling = awaitedLater(rounds.settle());
    await folders.wait(caught.arrived, "CLOSABLE_CLOSE");
    await folders.step("CONNECT_FAILURE_RELEASE_LIMIT", () =>
      clock.whenOnlyScheduled(stageTierMs.step)
    );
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

// 제품이 실제 닫기의 실패를 삼키고 이행해도, 판정은 대역이 본 실제 닫기의 실패로 그 정리를 실패시킨다.
it("fails the judgement when a real relay close failed though the product's close fulfilled", async () => {
  const rounds = testedRoundsOn(folders, manualClock(), "quick", {
    lateFailure: vi.fn<(failure: Error) => void>(),
  });
  const judging = rounds.owner;
  const dir = await folders.within(
    folders.make("close-real-failure-"),
    "CONNECT_FAILURE_FOLDER"
  );
  const at = path.join(dir, "relay.sock");
  // 자리에 파일이 있어 듣기가 실패한 서버는 닫기도 실제로 실패한다(듣지 않는 서버).
  await folders.step("CONNECT_FAILURE_IO", () => writeFile(at, ""));
  const { result: server } = failingRelayCloses(
    judging,
    { matches: (address) => address === at },
    () => net.createServer(),
    // 닫기의 거절을 삼키고 이행하는 제품.
    (made) =>
      Promise.allSettled([
        new Promise<void>((resolve, reject) =>
          made.close((error) => (error ? reject(error) : resolve()))
        ),
      ])
  );
  const refused = folders.observe(server, "error");
  server.listen(at);
  await folders.wait(refused, "CONNECT_FAILURE_LISTEN");
  expect(await rounds.settle()).toEqual([
    failureOf(RelayCloseFailure, {
      detail: { code: "REAL_CLOSE_FAILED", address: at },
    }),
  ]);
});
