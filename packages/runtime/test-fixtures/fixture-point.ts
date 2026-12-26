import http from "node:http";
import { FakeFault } from "@babojubot/process/fake-end";
import { awaitedLater } from "@babojubot/process/test-cleanup";

export type PointAddress = { port: number; scene: string };

export function isPointAddress(value: unknown): value is PointAddress {
  if (typeof value !== "object" || value === null) return false;
  const { port, scene } = value as { port?: unknown; scene?: unknown };
  return (
    typeof port === "number" &&
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65535 &&
    typeof scene === "string" &&
    scene !== ""
  );
}

const pointsFlag = "--points=";
/** 가짜 프로그램의 인자로 지점의 주소를 넘긴다. */
export const pointsArgument = (at: PointAddress) =>
  pointsFlag + JSON.stringify(at);

/** 넘겨받은 지점의 주소와, 그 인자를 뺀 나머지 인자. */
export function takePoints(args: readonly string[]): {
  points: PointAddress | undefined;
  rest: string[];
} {
  const given = args.find((arg) => arg.startsWith(pointsFlag));
  if (given === undefined) return { points: undefined, rest: [...args] };
  const points: unknown = JSON.parse(given.slice(pointsFlag.length));
  if (!isPointAddress(points))
    throw new FakeFault({
      code: "SCENE_INVALID",
      scene: "the fixture point address is malformed",
    });
  return { points, rest: args.filter((arg) => arg !== given) };
}

/** 느린 프로그램: 시험이 제품의 시계를 옮기고 보낼 때까지 답하지 않는다. */
export async function answerLate(points: PointAddress | undefined) {
  if (points === undefined)
    throw new FakeFault({
      code: "SETTING_MISSING",
      setting: "the fixture points of a slow program",
    });
  await enterFixturePoint(points, "program:slow", "program:slow").released;
}

export type FixturePointDetail =
  | { code: "POINT_TRANSPORT"; event: string; gate?: string }
  | {
      code: "POINT_PROTOCOL";
      event: string;
      gate?: string;
      status: number | undefined;
      body?: string;
    }
  | {
      code: "POINT_REFUSED";
      reason: "malformed request" | "unknown scene";
      refused: number;
    };

function fixturePointMessage(detail: FixturePointDetail): string {
  switch (detail.code) {
    case "POINT_TRANSPORT":
      return `fixture point ${detail.event}${detail.gate === undefined ? "" : ` at gate ${detail.gate}`} did not get an answer`;
    case "POINT_PROTOCOL":
      return `fixture point ${detail.event}${detail.gate === undefined ? "" : ` at gate ${detail.gate}`} got ${detail.status === undefined ? "no status" : `status ${detail.status}`}${detail.body === undefined ? "" : ` with body ${JSON.stringify(detail.body)}`}`;
    case "POINT_REFUSED":
      return `the fixture points server refused ${detail.refused} request(s): ${detail.reason}`;
  }
}

export class FixturePointFailure extends Error {
  override readonly name = "FixturePointFailure";
  readonly code: FixturePointDetail["code"];
  readonly detail: FixturePointDetail;
  constructor(detail: FixturePointDetail, options?: ErrorOptions) {
    super(fixturePointMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

export function enterFixturePoint(
  at: PointAddress,
  event: string,
  gate?: string
): { recorded: Promise<void>; released: Promise<void> } {
  const recording = Promise.withResolvers<void>();
  const releasing = Promise.withResolvers<void>();
  const recorded = awaitedLater(recording.promise);
  const released = awaitedLater(releasing.promise);
  const fail = (failure: FixturePointFailure) => {
    recording.reject(failure);
    releasing.reject(failure);
  };
  const query = new URLSearchParams({
    scene: at.scene,
    event,
    ...(gate === undefined ? {} : { gate }),
  });
  const request = http.request({
    hostname: "127.0.0.1",
    port: at.port,
    method: "POST",
    path: `/point?${query}`,
    agent: false,
    headers: { "content-length": "0" },
  });
  request.on("error", (error) => {
    fail(
      new FixturePointFailure(
        { code: "POINT_TRANSPORT", event, gate },
        { cause: error }
      )
    );
  });
  request.on("response", (response) => {
    response.on("error", (error) => {
      fail(
        new FixturePointFailure(
          { code: "POINT_TRANSPORT", event, gate },
          { cause: error }
        )
      );
    });
    response.on("close", () => {
      if (!response.complete)
        fail(new FixturePointFailure({ code: "POINT_TRANSPORT", event, gate }));
    });
    const status = response.statusCode;
    if (status !== 200) {
      response.resume();
      fail(
        new FixturePointFailure({
          code: "POINT_PROTOCOL",
          event,
          gate,
          status,
        })
      );
      return;
    }
    recording.resolve();
    response.setEncoding("utf8");
    let body = "";
    response.on("data", (chunk: string) => {
      body += chunk;
    });
    response.on("end", () => {
      if (body === "go\n") releasing.resolve();
      else
        fail(
          new FixturePointFailure({
            code: "POINT_PROTOCOL",
            event,
            gate,
            status: 200,
            body,
          })
        );
    });
  });
  request.end();
  return { recorded, released };
}
