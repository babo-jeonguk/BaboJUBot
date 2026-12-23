import http from "node:http";
import net from "node:net";
import { expect, it } from "vitest";
import { acquireListener, awaitedLater } from "@babojubot/process/test-cleanup";
import {
  failureOf,
  ownedSocket,
  TestResourceFailure,
  testFolders,
} from "@babojubot/process/testing";
import { manualClock, testedRoundsOn } from "@babojubot/process/test-support";
import {
  enterFixturePoint,
  FixturePointFailure,
  type PointAddress,
} from "../../test-fixtures/fixture-point.ts";
import {
  fixturePointsShare,
  sharedFixturePoints,
} from "./fixture-points-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 지점 하나가 기록되기를 기다리는 단계. */
    FIXTURE_POINT_REACHED: Record<string, never>;
    /** 지점 요청의 기록이나 응답이 끝나기를 기다리는 단계. */
    FIXTURE_POINT_PASS: Record<string, never>;
    /** 스스로 끝나는 실행의 결과를 기다리는 단계. */
    FIXTURE_POINT_RUN: Record<string, never>;
  }
}

const folders = testFolders({ tier: "quick" });
const points = sharedFixturePoints(folders);

const stage = "FIXTURE_POINT_REACHED";
const runStage = "FIXTURE_POINT_RUN";
const sentinel = "the sentinel value";

const observed = (promise: Promise<void>, what: string) =>
  folders.wait(folders.observe(promise, what), "FIXTURE_POINT_PASS");

async function answered(address: PointAddress, event: string, gate?: string) {
  const point = enterFixturePoint(address, event, gate);
  await observed(point.recorded, `the recorded answer for ${event}`);
  await observed(point.released, `the release answer for ${event}`);
  return point;
}

async function preparedScene() {
  const share = fixturePointsShare();
  await share.prepare(folders);
  return share.begin(folders);
}

function notice(promise: Promise<void>, onResolved: () => void, what: string) {
  folders.observe(
    promise.then(() => {
      onResolved();
    }),
    what
  );
}

const endedBefore = (what: string, cause: unknown) =>
  failureOf(TestResourceFailure, {
    detail: { code: "ENDED_BEFORE_ARRIVAL", what },
    cause,
  });

const protocol = (
  event: string,
  status: number,
  body?: string,
  gate?: string
) =>
  failureOf(FixturePointFailure, {
    detail: {
      code: "POINT_PROTOCOL",
      event,
      gate,
      status,
      ...(body === undefined ? {} : { body }),
    },
  });

const transport = (event: string, gate?: string) =>
  failureOf(FixturePointFailure, {
    detail: { code: "POINT_TRANSPORT", event, gate },
  });

const refusal = (
  reason: "malformed request" | "unknown scene",
  refused: number
) =>
  failureOf(FixturePointFailure, {
    detail: { code: "POINT_REFUSED", reason, refused },
  });

function portOf(server: net.Server) {
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("a test server did not listen on a TCP port");
  return address.port;
}

it("ends all waiters on the second arrival of an event and accepts a later wait at once", async () => {
  const p = points.scene();
  const event = "repeated";
  const first = awaitedLater(p.reached(event, stage, { count: 2 }));
  const second = awaitedLater(p.reached(event, stage, { count: 2 }));
  let firstDone = false;
  let secondDone = false;
  notice(first, () => (firstDone = true), "the first waiter finished");
  notice(second, () => (secondDone = true), "the second waiter finished");
  await answered(p.address, event);
  expect(firstDone).toBe(false);
  expect(secondDone).toBe(false);
  await answered(p.address, event);
  await Promise.all([first, second]);
  expect(firstDone).toBe(true);
  expect(secondDone).toBe(true);
  await p.reached(event, stage, { count: 2 });
});

it("counts only the named event and takes neither another event nor release as an arrival", async () => {
  const p = points.scene();
  const event = "counted";
  await answered(p.address, event);
  await answered(p.address, "other");
  p.release(event);
  const run = folders.acquire(
    async () => sentinel,
    "ends by itself",
    "a run that ends after another event"
  );
  expect(await folders.within(run, runStage)).toBe(sentinel);
  await expect(
    p.reached(event, stage, { count: 2, endsWith: run })
  ).rejects.toEqual(endedBefore(stage, sentinel));
});

it("holds a gated point until its gate opens and never counts a release as an arrival", async () => {
  const p = await preparedScene();
  const gate = "g";
  const held = enterFixturePoint(p.address, "at-gate", gate);
  await observed(held.recorded, "the gated point was recorded");
  expect(p.release(gate)).toBe(1);
  await observed(held.released, "the gated point was released");

  const h = "h";
  expect(p.release(h)).toBe(0);
  expect(p.release(h)).toBe(0);
  const run = folders.acquire(
    async () => sentinel,
    "ends by itself",
    "a run that ends before h arrives"
  );
  expect(await folders.within(run, runStage)).toBe(sentinel);
  await expect(
    p.reached("at-h", stage, { count: 1, endsWith: run })
  ).rejects.toEqual(endedBefore(stage, sentinel));
  const firstH = enterFixturePoint(p.address, "at-h", h);
  const secondH = enterFixturePoint(p.address, "at-h", h);
  await observed(firstH.recorded, "the first h request was recorded");
  await observed(firstH.released, "the first h request passed");
  await observed(secondH.recorded, "the second h request was recorded");
  await observed(secondH.released, "the second h request passed");

  const k = "k";
  const firstK = enterFixturePoint(p.address, "at-k", k);
  const secondK = enterFixturePoint(p.address, "at-k", k);
  await observed(firstK.recorded, "the first k-gated point was recorded");
  await observed(secondK.recorded, "the second k-gated point was recorded");
  expect(p.release(k)).toBe(2);
  await observed(firstK.released, "the first k-gated point was released");
  await observed(secondK.released, "the second k-gated point was released");
  expect(p.release(k)).toBe(0);
});

it("succeeds when the run already arrived and ended before reached is called", async () => {
  const p = await preparedScene();
  const event = "arrived";
  const run = folders.acquire(
    async () => {
      const point = enterFixturePoint(p.address, event);
      await observed(
        point.released,
        "the point the run waits for was released"
      );
      return sentinel;
    },
    "ends by itself",
    "a run that waits for the point's release"
  );
  expect(await folders.within(run, runStage)).toBe(sentinel);
  await p.reached(event, stage, { endsWith: run });
});

it("fails with the stage and the run's value when the run ends before the point arrives", async () => {
  const p = await preparedScene();
  const run = folders.acquire(
    async () => sentinel,
    "ends by itself",
    "a run that ends without an arrival"
  );
  expect(await folders.within(run, runStage)).toBe(sentinel);
  await expect(p.reached("absent", stage, { endsWith: run })).rejects.toEqual(
    endedBefore(stage, sentinel)
  );
});

it("passes a refused run's own error through a wait and the owner's rejection", async () => {
  const p = await preparedScene();
  const error = new Error("the run refused before any arrival");
  const run = folders.acquire(
    async () => {
      throw error;
    },
    "ends by itself",
    "a run that refuses without an arrival"
  );
  expect(await folders.rejection(run, runStage)).toBe(error);
  await expect(run).rejects.toBe(error);
  await expect(p.reached("absent", stage, { endsWith: run })).rejects.toBe(
    error
  );
});

it("releases held answers on drain and lets a late request through before the scene ends", async () => {
  const share = fixturePointsShare();
  await share.prepare(folders);
  const round = testedRoundsOn(folders, manualClock(), "quick");
  const p = share.begin(round.owner);
  const held = enterFixturePoint(p.address, "held", "g");
  await observed(held.recorded, "the held point was recorded");
  let lateReleased = false;
  round.owner.acquire(
    () => undefined,
    async (_acquired, deadline) => {
      const late = enterFixturePoint(p.address, "during-close", "h");
      await deadline.within(late.released, "FIXTURE_POINT_PASS");
      lateReleased = true;
    },
    "a user that asks while the scene closes"
  );
  const failures = await round.settle();
  expect(failures).toEqual([]);
  await observed(held.released, "the held point was released by the drain");
  expect(lateReleased).toBe(true);
});

it("reports ended and unknown scenes as protocol failures and one server refusal", async () => {
  const share = fixturePointsShare();
  const serverRound = testedRoundsOn(folders, manualClock(), "quick");
  const sceneRound = testedRoundsOn(folders, manualClock(), "quick");
  await share.prepare(serverRound.owner);
  const p = share.begin(sceneRound.owner);
  expect(await sceneRound.settle()).toEqual([]);

  const stale = enterFixturePoint(p.address, "after-end");
  await Promise.all([
    expect(
      observed(stale.recorded, "the recorded answer after the scene ended")
    ).rejects.toEqual(protocol("after-end", 400)),
    expect(
      observed(stale.released, "the release answer after the scene ended")
    ).rejects.toEqual(protocol("after-end", 400)),
  ]);

  const unknownEvent = "unknown-scene";
  const unknown = enterFixturePoint(
    { port: p.address.port, scene: "the-unknown-scene" },
    unknownEvent
  );
  await Promise.all([
    expect(
      observed(unknown.recorded, "the recorded answer for an unknown scene")
    ).rejects.toEqual(protocol(unknownEvent, 400)),
    expect(
      observed(unknown.released, "the release answer for an unknown scene")
    ).rejects.toEqual(protocol(unknownEvent, 400)),
  ]);

  expect(await serverRound.settle()).toEqual([refusal("unknown scene", 2)]);
});

it("refuses a request without an event or with a body without counting it", async () => {
  const share = fixturePointsShare();
  const serverRound = testedRoundsOn(folders, manualClock(), "quick");
  const sceneRound = testedRoundsOn(folders, manualClock(), "quick");
  await share.prepare(serverRound.owner);
  const p = share.begin(sceneRound.owner);

  const nameless = enterFixturePoint(p.address, "");
  await Promise.all([
    expect(
      observed(nameless.recorded, "the recorded answer for a nameless request")
    ).rejects.toEqual(protocol("", 400)),
    expect(
      observed(nameless.released, "the release answer for a nameless request")
    ).rejects.toEqual(protocol("", 400)),
  ]);

  const run = sceneRound.owner.acquire(
    async () => sentinel,
    "ends by itself",
    "an already ended run that no malformed request is counted before"
  );
  expect(await sceneRound.owner.within(run, runStage)).toBe(sentinel);
  await expect(p.reached("", stage, { endsWith: run })).rejects.toEqual(
    endedBefore(stage, sentinel)
  );

  const raw = ownedSocket(
    folders,
    () => net.connect({ host: "127.0.0.1", port: p.address.port }),
    "the point request with a body"
  );
  await raw.connected();
  const query = new URLSearchParams({
    scene: p.address.scene,
    event: "with-body",
  });
  const status = await folders.step(
    "FIXTURE_POINT_PASS",
    () =>
      new Promise<number | undefined>((resolve, reject) => {
        const request = http.request(
          {
            method: "POST",
            path: `/point?${query}`,
            headers: { connection: "close", "content-length": "1" },
            createConnection: () => raw.socket,
          },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          }
        );
        request.on("error", reject);
        request.end("x");
      })
  );
  expect(status).toBe(400);
  await observed(raw.closed, "the point request with a body closed");

  await expect(
    p.reached("with-body", stage, { endsWith: run })
  ).rejects.toEqual(endedBefore(stage, sentinel));

  expect(await sceneRound.settle()).toEqual([]);
  expect(await serverRound.settle()).toEqual([refusal("malformed request", 2)]);
});

it("fails both promises with POINT_TRANSPORT when the peer cuts the connection", async () => {
  const server = await acquireListener(
    folders,
    () =>
      net.createServer((socket) => {
        socket.destroy();
      }),
    { host: "127.0.0.1", port: 0 },
    "the peer that cuts connections"
  );
  const event = "cut";
  const point = enterFixturePoint(
    { port: portOf(server), scene: "any-scene" },
    event
  );
  await Promise.all([
    expect(
      observed(point.recorded, "the recorded answer from the cutting peer")
    ).rejects.toEqual(transport(event)),
    expect(
      observed(point.released, "the release answer from the cutting peer")
    ).rejects.toEqual(transport(event)),
  ]);
});

it("keeps recorded and fails released with POINT_TRANSPORT when the response is cut after its headers", async () => {
  const server = await acquireListener(
    folders,
    () =>
      http.createServer((_request, response) => {
        response.writeHead(200, { "content-type": "text/plain" });
        response.flushHeaders();
        response.socket?.end();
      }),
    { host: "127.0.0.1", port: 0 },
    "the peer that cuts its response after the headers"
  );
  const event = "headers-only";
  const point = enterFixturePoint(
    { port: portOf(server), scene: "any-scene" },
    event
  );
  await observed(
    point.recorded,
    "the recorded answer from the headers-only peer"
  );
  await expect(
    observed(point.released, "the release answer from the headers-only peer")
  ).rejects.toEqual(transport(event));
});

it("fails released with POINT_PROTOCOL and the body when the answer is not go", async () => {
  const server = await acquireListener(
    folders,
    () =>
      http.createServer((_request, response) => {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("no\n");
      }),
    { host: "127.0.0.1", port: 0 },
    "the peer that answers with another body"
  );
  const event = "wrong-body";
  const point = enterFixturePoint(
    { port: portOf(server), scene: "any-scene" },
    event
  );
  await observed(
    point.recorded,
    "the recorded answer from the peer with another body"
  );
  await expect(
    observed(
      point.released,
      "the release answer from the peer with another body"
    )
  ).rejects.toEqual(protocol(event, 200, "no\n"));
});

it("does not count a request cut off in its headers and reports no cleanup failure", async () => {
  const round = testedRoundsOn(folders, manualClock(), "quick");
  const share = fixturePointsShare();
  await share.prepare(round.owner);
  const p = share.begin(round.owner);
  const raw = ownedSocket(
    folders,
    () => net.connect({ host: "127.0.0.1", port: p.address.port }),
    "the raw point request"
  );
  await raw.connected();
  const query = new URLSearchParams({
    scene: p.address.scene,
    event: "incomplete",
  });
  await raw.send(`POST /point?${query} HTTP/1.1\r\nHost: 127.0.0.1\r\n`);
  raw.socket.destroy();
  await observed(raw.closed, "the raw point request socket closed");
  await answered(p.address, "barrier");
  const run = round.owner.acquire(
    async () => sentinel,
    "ends by itself",
    "a run that ends after the cut request"
  );
  expect(await round.owner.within(run, runStage)).toBe(sentinel);
  await expect(
    p.reached("incomplete", stage, { endsWith: run })
  ).rejects.toEqual(endedBefore(stage, sentinel));
  expect(await round.settle()).toEqual([]);
});

it("keeps arrivals and gates apart between two scenes of one server", async () => {
  const share = fixturePointsShare();
  await share.prepare(folders);
  const outer = share.begin(folders);
  const round = testedRoundsOn(folders, manualClock(), "quick");
  const inner = share.begin(round.owner);
  const event = "shared";
  const gate = "shared-gate";

  await answered(outer.address, event);
  await outer.reached(event, stage);
  const outerEnded = folders.acquire(
    async () => sentinel,
    "ends by itself",
    "a run that ends while two scenes are checked"
  );
  expect(await folders.within(outerEnded, runStage)).toBe(sentinel);
  const innerEnded = round.owner.acquire(
    async () => sentinel,
    "ends by itself",
    "a run on the inner scene's owner that ends while the scenes are checked"
  );
  expect(await round.owner.within(innerEnded, runStage)).toBe(sentinel);
  await expect(
    inner.reached(event, stage, { endsWith: innerEnded })
  ).rejects.toEqual(endedBefore(stage, sentinel));
  await answered(inner.address, event);
  await inner.reached(event, stage);
  await expect(
    outer.reached(event, stage, { count: 2, endsWith: outerEnded })
  ).rejects.toEqual(endedBefore(stage, sentinel));

  const held = enterFixturePoint(inner.address, "held", gate);
  await observed(held.recorded, "the inner gated point was recorded");
  expect(outer.release(gate)).toBe(0);
  expect(inner.release(gate)).toBe(1);
  await observed(held.released, "the inner gated point was released");
  expect(await round.settle()).toEqual([]);
});
