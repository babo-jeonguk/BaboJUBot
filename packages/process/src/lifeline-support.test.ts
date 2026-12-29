import { listeningAddress } from "./listening-address.ts";
import { present } from "@babojubot/contracts/testing";
import type { TieredOwner } from "./tiered-owner-support.ts";
import { failureOf, sameAs } from "./failure-of-support.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import { createInterface } from "node:readline";
import { Duplex } from "node:stream";
import { isDisconnect } from "@babojubot/contracts";
import { beforeEach, expect, test, vi } from "vitest";
import type { Clock } from "./clock.ts";
import {
  acquireLifelines,
  LifelineFailure,
  watchLifelines,
  type TieredLifelineWatch,
} from "./lifeline-support.ts";
import { manualClock } from "./test-support.ts";
import {
  acquireClosable,
  acquireListener,
  awaitedLater,
  lifelineClosed,
} from "./test-cleanup.ts";
import {
  TestResourceFailure,
  TestResourceMisuse,
} from "./resource-owner-failure-support.ts";
import { realMonotonicClock } from "./within-support.ts";
import { GatedListen } from "./gated-listen-support.ts";
import { testFolders } from "./test-folders.ts";
import { StageTimeout } from "./stage-timeout-support.ts";
import { stageTierMs } from "./test-tiers.ts";
import { testedRoundsOn } from "./tiered-owner-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 생명선 소켓이 연결되기까지. */
    LIFELINE_SOCKET_CONNECT: Record<string, never>;
    /** 생명선 소켓의 연결이 닫히기까지. */
    LIFELINE_SOCKET_CLOSE: Record<string, never>;
    /** 생명선 소켓이 그 말을 듣기까지. */
    LIFELINE_SOCKET_HEARD: Record<string, never>;
    /** 생명선을 쥔 프로그램이 끝나기까지. */
    LIFELINE_PROGRAM_EXIT: Record<string, never>;
    /** 늦게 듣기 시작한 생명선 서버가 듣기 시작할 때까지. */
    LIFELINE_LATE_LISTEN: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

/** lifelines 서버는 인수 없이 만들므로 대역은 인수를 받으면 던진다. 공용 prototype·전역은 바꾸지 않는다. */
const gating = vi.hoisted(() => ({
  next: undefined as import("node:net").Server | undefined,
}));
vi.mock("node:net", async (original) => {
  const actual = await original<typeof import("node:net")>();
  const { TestEvidenceFailure } = await import("@babojubot/contracts/testing");
  const createServer = new Proxy(actual.createServer, {
    apply(real, receiver, given: unknown[]) {
      const next = gating.next;
      gating.next = undefined;
      if (next && given.length > 0)
        throw new TestEvidenceFailure({
          code: "UNEXPECTED_CALL",
          what: "an argument for the armed server",
        });
      const made: unknown = next ?? Reflect.apply(real, receiver, given);
      return made;
    },
  });
  return { ...actual, createServer, default: { ...actual, createServer } };
});
beforeEach(() => {
  owner.own(async () => {
    gating.next = undefined;
  }, "disarming the gated listen");
});

/** 소켓과 그 연결의 `connecting`을 만든다. 성공까지는 부른 쪽이 `within`으로 기다린다. */
function connection(resources: TieredOwner, port: number) {
  const socket = acquireClosable(
    resources,
    () => net.connect(port, "127.0.0.1"),
    "the connection to the lifeline server"
  );
  const connecting = resources.acquire(
    () => once(socket, "connect"),
    "ends by itself",
    "a lifeline socket connect"
  );
  // 연결의 끝은 처음부터 거절 없이 값으로 기록하고 판정은 `closed`가 그때 한다: 연결이 실패해도 아무도 받지 않는 거절이 남지 않는다.
  let failure: Error | undefined;
  socket.on("error", (error) => (failure = error));
  const ended = resources.observe(socket, "close");
  // 서버의 답(`ok`)을 읽어 둔다. 읽지 않은 데이터가 남으면 서버가 끊어도 이쪽의 끝(`end`)과 닫힘이 오지 않는다.
  socket.resume();
  return {
    socket,
    connecting,
    /** 연결이 닫히면 이행한다. 상대가 끊어 생긴 끊김(재설정 등)은 닫힘이고, 그 밖의 오류로 끝났으면 그 오류로 거절한다. */
    closed: async () => {
      await resources.wait(ended, "LIFELINE_SOCKET_CLOSE");
      if (failure !== undefined && !isDisconnect(failure)) throw failure;
    },
  };
}

async function connect(resources: TieredOwner, port: number) {
  const made = connection(resources, port);
  await resources.within(made.connecting, "LIFELINE_SOCKET_CONNECT");
  return made;
}

/** 생명선의 말을 시험이 직접 하는 상대. 받은 말은 `said`에 모인다. */
async function peer(resources: TieredOwner, port: number) {
  const { socket, closed } = await connect(resources, port);
  const reader = createInterface({ input: socket });
  const said: string[] = [];
  reader.on("line", (line) => said.push(line));
  return {
    socket,
    closed,
    said,
    say: (message: string) => socket.write(`${message}\n`),
    /** 그 말을 들을 때까지. */
    hears: (message: string) =>
      said.includes(message)
        ? Promise.resolve()
        : resources
            .wait(
              resources.observe(reader, "line", {
                until: ([line]) => line === message,
              }),
              "LIFELINE_SOCKET_HEARD"
            )
            .then(() => undefined),
  };
}

/** 시험이 직접 정리해 그 실패를 보는 회차의 생명선. 정리의 결과는 `finish`가 준다. */
async function watchedRound(clock: Clock = realMonotonicClock) {
  const rounds = testedRoundsOn(owner, clock, "process");
  const lifelines = await acquireLifelines(rounds.owner);
  return {
    lifelines,
    owner: rounds.owner,
    port: lifelines.holdEach("the port").port,
    finish: () =>
      rounds.finish("passed").then(
        () => "passed",
        (failure: unknown) => failure
      ),
  };
}

// 이름을 보내기 전에 멈춘 프로그램의 연결도 정리 대상이다: 이름을 받은 연결만 끊으면 서버 닫기가 그 프로그램이 끝날 때까지 기다린다.
test("closing the lifelines also closes a connection that never sent its name", async () => {
  const round = await watchedRound();
  round.lifelines.hold("named");
  // 서버는 연결을 온 차례대로 받는다. 뒤에 연 연결의 이름이 닿았으면 앞의 연결도 이미 받은 것이다.
  const silent = await connect(owner, round.port);
  const named = await peer(owner, round.port);
  named.say("hello named");
  await round.lifelines.connected("named");
  expect(await round.finish()).toBe("passed");
  await silent.closed();
  await named.closed();
});

// 연결을 직접 쥔 프로그램은 살아 있는 채로 닫을 수 있다. 공용 holder의 인사를 하지 않은 연결은 그 이름의 것이 되지 않는다.
test("does not take a connection without the shared holder's greeting as the program's", async () => {
  const round = await watchedRound();
  round.lifelines.hold("program");
  const program = await peer(owner, round.port);
  program.say("program");
  await program.closed();
  expect(round.lifelines.arrivedAs("program")).toEqual([]);
  expect(await round.finish()).toEqual(
    failureOf(LifelineFailure, {
      detail: { code: "BROKEN_MESSAGE", message: "program" },
    })
  );
});

test("fails the round for a name it did not reserve, and cuts that program off", async () => {
  const round = await watchedRound();
  const stranger = await peer(owner, round.port);
  stranger.say("hello stranger");
  await stranger.closed();
  expect(await round.finish()).toEqual(
    failureOf(LifelineFailure, {
      detail: { code: "UNKNOWN_NAME", name: "stranger" },
    })
  );
});

test("keeps the first program of a name and fails the round when a second one comes", async () => {
  const round = await watchedRound();
  round.lifelines.hold("program");
  const first = await peer(owner, round.port);
  first.say("hello program");
  await first.hears("ok");
  const second = await peer(owner, round.port);
  second.say("hello program");
  await second.closed();
  const answered = awaitedLater(round.lifelines.answers("program"));
  await first.hears("ping 1");
  first.say("pong 1");
  await answered;
  expect(await round.finish()).toEqual(
    failureOf(LifelineFailure, {
      detail: { code: "DUPLICATE_NAME", name: "program" },
    })
  );
});

test("refuses to reserve one name twice", async () => {
  const lifelines = await acquireLifelines(owner);
  lifelines.hold("program");
  expect(() => lifelines.hold("program")).toThrow(
    failureOf(TestResourceMisuse, {
      detail: { code: "LIFELINE_NAME_TAKEN", name: "program" },
    })
  );
});

// `holdEach`가 온 차례를 붙여 만드는 이름을 따로 예약하면, 두 프로그램이 한 이름이 된다.
test("refuses to reserve a name it gives to one of many, whichever comes first", async () => {
  const lifelines = await acquireLifelines(owner);
  const refused = failureOf(TestResourceMisuse, {
    detail: { code: "LIFELINE_NAME_NUMBERED", name: "worker#1" },
  });
  expect(() => lifelines.hold("worker#1")).toThrow(refused);
  lifelines.holdEach("worker");
  expect(() => lifelines.hold("worker#1")).toThrow(refused);
});

// 제품이 몇 번이고 띄우는 프로그램은 온 것마다 따로 본다: 하나가 끝난 것이 다른 하나의 끝이 되지 않는다.
test("follows each program that shares a name reserved for many", async () => {
  const lifelines = await acquireLifelines(owner);
  const { port } = lifelines.holdEach("server");
  const first = await peer(owner, port);
  first.say("hello server");
  await first.hears("ok");
  const second = await peer(owner, port);
  second.say("hello server");
  await second.hears("ok");
  const [one, two] = lifelines.arrivedAs("server");
  first.socket.end();
  await lifelines.closed(present(one, "the name of the first program"));
  const answered = awaitedLater(
    lifelines.answers(present(two, "the name of the second program"))
  );
  await second.hears("ping 1");
  second.say("pong 1");
  await answered;
});

// 실제 소켓은 두 번 쓴 것을 한 조각으로 전할 수 있어, 조각마다 따로 전하는 연결을 직접 준다.
test("reads a name and an answer that arrive in pieces", async () => {
  const server = net.createServer();
  const watch = watchLifelines(server);
  watch.reserve("구성원", false);
  const said: string[] = [];
  const socket = new Duplex({
    read: () => {},
    write: (chunk: Buffer, _encoding, written) => {
      said.push(chunk.toString());
      written();
    },
  });
  server.emit("connection", socket);
  let pieces = 0;
  socket.on("data", () => (pieces += 1));
  /** 조각 하나를 전하고 받는 쪽이 그것을 처리한 뒤 돌아온다. */
  const send = async (piece: Buffer | string) => {
    const taken = owner.observe(socket, "data");
    socket.push(piece);
    await owner.wait(taken, "LIFELINE_SOCKET_HEARD");
  };
  // 한글 한 글자의 바이트 가운데와 `pong` 가운데를 자른다.
  const hello = Buffer.from("hello 구성원\n");
  await send(hello.subarray(0, 8));
  expect(said).toEqual([]);
  await send(hello.subarray(8));
  expect(said).toEqual(["ok\n"]);
  const ask = watch.ask("구성원");
  await send("po");
  expect(watch.answered("구성원", ask)).toBe(false);
  await send("ng 1\n");
  expect(watch.answered("구성원", ask)).toBe(true);
  expect(pieces).toBe(4);
  expect(watch.faults()).toEqual([]);
});

// 줄을 마치지 못한 말도 깨진 말이다: 버리면 그 연결의 끝이 정상으로 읽힌다.
test.each([
  { when: "after its name", first: "hello program\n", name: "program" },
  { when: "before its name", first: "", name: undefined },
])(
  "fails the round for a line a program left unfinished $when",
  async ({ first, name }) => {
    const round = await watchedRound();
    round.lifelines.hold("program");
    const program = await peer(owner, round.port);
    program.socket.end(`${first}bogus`);
    await program.closed();
    const broken = failureOf(LifelineFailure, {
      detail: {
        code: "BROKEN_MESSAGE",
        ...(name && { name }),
        message: "bogus",
      },
    });
    if (name !== undefined)
      await expect(round.lifelines.closed(name)).rejects.toEqual(broken);
    expect(await round.finish()).toEqual(broken);
  }
);

// 살아 있음은 물은 뒤의 답으로만 안다: 앞 물음에 늦게 온 답이 새 물음의 답이 되지 않는다.
test("does not take a late answer to an earlier question as the answer to a new one", async () => {
  const clock = manualClock();
  const round = await watchedRound(clock);
  round.lifelines.hold("program");
  const program = await peer(owner, round.port);
  program.say("hello program");
  await program.hears("ok");
  const unanswered = awaitedLater(round.lifelines.answers("program"));
  await program.hears("ping 1");
  clock.advance(stageTierMs.step);
  await expect(unanswered).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "LIFELINE_ANSWER",
      ms: stageTierMs.step,
    })
  );
  const again = awaitedLater(round.lifelines.answers("program"));
  await program.hears("ping 2");
  program.say("pong 1");
  program.socket.end();
  await expect(again).rejects.toEqual(
    failureOf(LifelineFailure, {
      detail: { code: "PEER_ENDED", name: "program" },
    })
  );
});

test("fails the round for an answer to a question it never asked", async () => {
  const round = await watchedRound();
  round.lifelines.hold("program");
  const program = await peer(owner, round.port);
  program.say("hello program");
  await program.hears("ok");
  program.say("pong 1");
  await program.closed();
  const broken = failureOf(LifelineFailure, {
    detail: { code: "BROKEN_MESSAGE", name: "program", message: "pong 1" },
  });
  await expect(round.lifelines.closed("program")).rejects.toEqual(broken);
  expect(await round.finish()).toEqual(broken);
});

// 정리가 이 연결을 끊은 것은 그 프로그램의 끝이 아니다: 끝을 기다리던 단계는 확인하지 못했다고 실패한다.
test("does not take a connection the test cut as the program's end", async () => {
  const rounds = testedRoundsOn(owner, realMonotonicClock, "process");
  const watched: { lifelines?: TieredLifelineWatch } = {};
  let seen: unknown;
  rounds.owner.own(async (deadline) => {
    seen = await lifelineClosed(
      present(watched.lifelines, "the lifelines of the round"),
      "program",
      deadline
    ).then(
      () => "ended",
      (failure: unknown) => failure
    );
  }, "looking at the program after the lifelines closed");
  const lifelines = await acquireLifelines(rounds.owner);
  watched.lifelines = lifelines;
  lifelines.hold("program");
  const { port } = lifelines.holdEach("the port");
  const program = await peer(owner, port);
  program.say("hello program");
  await lifelines.connected("program");
  await rounds.finish("passed");
  expect(seen).toEqual(
    failureOf(LifelineFailure, {
      detail: { code: "CUT_BY_TEST", name: "program" },
    })
  );
});

test("carries any other connection error to the one waiting for the end", async () => {
  const taken = Promise.withResolvers<net.Socket>();
  const server = net.createServer(taken.resolve);
  gating.next = server;
  const round = await watchedRound();
  round.lifelines.hold("program");
  const program = await peer(owner, round.port);
  program.say("hello program");
  await program.hears("ok");
  const broken = new Error("injected: the connection broke");
  const socket = await owner.wait(
    owner.observe(taken.promise, "the taken connection"),
    "LIFELINE_SOCKET_CONNECT"
  );
  socket.destroy(broken);
  const failed = failureOf(LifelineFailure, {
    detail: { code: "CONNECTION_FAILED", name: "program" },
    cause: sameAs(broken),
  });
  await expect(round.lifelines.closed("program")).rejects.toEqual(failed);
  expect(await round.finish()).toEqual(failed);
});

// 공용 holder는 연결을 돌려주지 않고, 시험 쪽이 끊으면 스스로 끝난다.
test("tells a program that ended by the time it was asked from one that still answers", async () => {
  const { lifelines, owner: resources } = await watchedRound();
  const program = resources.ownChild(() =>
    spawn(process.execPath, ["-e", lifelines.hold("program")], {
      stdio: "ignore",
    })
  );
  await expect(lifelines.endedWhenAsked("program")).rejects.toEqual(
    failureOf(LifelineFailure, {
      detail: { code: "STILL_RUNNING", name: "program" },
    })
  );
  const exit = resources.observe(program, "exit");
  program.kill("SIGKILL");
  await resources.wait(exit, "LIFELINE_PROGRAM_EXIT");
  await lifelines.endedWhenAsked("program");
});

test("gives the program nothing to close, answers for it, and ends it when the test lets go", async () => {
  const round = await watchedRound();
  const program = owner.ownChild(() =>
    spawn(
      process.execPath,
      [
        "-e",
        `const given = (${JSON.stringify(round.lifelines.holdEach("program"))}); const { hold } = require(given.module); const held = hold(given.port, given.name, () => { if (held !== undefined) process.exit(3); }); setInterval(() => {}, 1000);`,
      ],
      { stdio: "ignore" }
    )
  );
  const exit = owner.observe(program, "exit");
  await round.lifelines.connected("program#1");
  await round.lifelines.answers("program#1");
  expect(await round.finish()).toBe("passed");
  expect(await owner.wait(exit, "LIFELINE_PROGRAM_EXIT")).toEqual([1, null]);
});

// 듣기를 기다리는 상한이 먼저 끝난 뒤에 듣기 시작한 lifelines 서버도 정리가 닫는다.
test("closes a lifeline server that began listening only after the wait for it ended", async () => {
  const clock = manualClock();
  const rounds = testedRoundsOn(owner, clock, "process");
  const server = new GatedListen();
  gating.next = server;
  const listening = acquireLifelines(rounds.owner);
  clock.advance(stageTierMs.step);
  await expect(listening).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "LISTEN",
      ms: stageTierMs.step,
    })
  );
  // lifelines가 그 서버를 가져갔다. 듣기를 청받지 않았으면 열기가 던진다.
  expect(gating.next).toBeUndefined();
  const started = owner.observe(server, "listening");
  server.open();
  await owner.wait(started, "LIFELINE_LATE_LISTEN");
  await rounds.finish("passed");
  expect(server.listening).toBe(false);
});

// 소유자가 거절하면 서버를 만들지 않는다. 만든 서버는 맡은 이가 없어 정리가 닫지 못한다.
test("makes no lifeline server for a round that already ended", async () => {
  const rounds = testedRoundsOn(owner, manualClock(), "process");
  await rounds.finish("passed");
  const server = new GatedListen();
  gating.next = server;
  await expect(acquireLifelines(rounds.owner)).rejects.toEqual(
    failureOf(TestResourceFailure, { detail: { code: "CLOSED" } })
  );
  expect(gating.next).toBe(server);
});

/** 아무것도 듣지 않는 127.0.0.1의 포트. 운영체제가 고른 빈 포트를 잠깐 들은 뒤 닫는다. */
async function refusingPort(resources: TieredOwner) {
  const server = await acquireListener(
    resources,
    () => net.createServer(),
    { port: 0, host: "127.0.0.1" },
    "the probe server"
  );
  const { port } = listeningAddress(server);
  await resources.end(server);
  return port;
}

// 시험의 연결 도움 자체: 연결이 거절되면 그 거절로 실패하고, 처리되지 않은 거절을 남기지 않는다(남기면 러너가 시험 밖의 오류로 알린다).
test("the test's connection fails with a refused connection and leaves no unhandled rejection", async () => {
  const refused = connection(owner, await refusingPort(owner));
  const reason = await owner.rejection(
    refused.connecting,
    "LIFELINE_SOCKET_CONNECT"
  );
  expect(reason).toMatchObject({
    code: "ECONNREFUSED",
  });
});
