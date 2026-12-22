import { randomUUID } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { combinedFailure } from "@babojubot/contracts/failure";
import {
  acquireListener,
  type Acquiring,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { runSuiteSetup } from "@babojubot/process/testing";
import {
  FixturePointFailure,
  type PointAddress,
} from "../../test-fixtures/fixture-point.ts";

type PointStage = Parameters<TieredOwner["wait"]>[1];
type SceneOwner = Pick<TieredOwner, "atClose" | "restore" | "signal" | "wait">;

export type FixturePoints = {
  readonly address: PointAddress;
  /** 이 장면에서 event가 count번(기본 1) 기록될 때까지 기다린다. endsWith가 먼저 끝나면 그 끝으로 실패한다. */
  reached(
    event: string,
    stage: PointStage,
    options?: { count?: number; endsWith?: Acquiring<unknown> }
  ): Promise<void>;
  /** 이 장면의 gate를 연다: 지금 붙든 응답과 앞으로 올 같은 gate 응답 모두 곧바로 go. */
  release(gate: string): void;
};

type SceneState = "open" | "draining" | "ended";
type RefusalReason = "malformed request" | "unknown scene";
type Waiter = { readonly count: number; readonly fire: () => void };
type Scene = {
  state: SceneState;
  readonly counts: Map<string, number>;
  readonly waiters: Map<string, Set<Waiter>>;
  readonly held: Map<string, Set<ServerResponse>>;
  readonly released: Set<string>;
  readonly sockets: Set<Socket>;
};

export function fixturePointsShare(): {
  prepare(
    owner: Pick<TieredOwner, "acquire" | "within" | "restore">
  ): Promise<void>;
  begin(owner: SceneOwner): FixturePoints;
} {
  const scenes = new Map<string, Scene>();
  let refusal: { reason: RefusalReason; refused: number } | undefined;
  let serverErrors: unknown[] = [];
  let port: number | undefined;

  const refuse = (reason: RefusalReason, response: ServerResponse) => {
    if (refusal === undefined) refusal = { reason, refused: 0 };
    refusal.refused += 1;
    response.writeHead(400).end();
  };

  const handle = (request: IncomingMessage, response: ServerResponse) => {
    // 프로그램이 스스로 끝나 자기 소켓이 끊긴 것은 서버 고장이 아니다.
    request.on("error", () => {});
    response.on("error", () => {});
    const url = new URL(request.url ?? "", "http://127.0.0.1");
    const sceneId = url.searchParams.get("scene");
    const event = url.searchParams.get("event");
    const gate = url.searchParams.get("gate");
    if (
      request.method !== "POST" ||
      url.pathname !== "/point" ||
      sceneId === null ||
      sceneId === "" ||
      event === null ||
      event === "" ||
      gate === ""
    ) {
      refuse("malformed request", response);
      return;
    }
    const scene = scenes.get(sceneId);
    if (scene === undefined) {
      refuse("unknown scene", response);
      return;
    }
    const socket = request.socket;
    scene.sockets.add(socket);
    socket.once("close", () => {
      scene.sockets.delete(socket);
    });
    let bodyLength = 0;
    request.on("data", (chunk: Buffer) => {
      bodyLength += chunk.length;
    });
    request.on("end", () => {
      switch (scene.state) {
        case "ended":
          refuse("unknown scene", response);
          return;
        case "open":
        case "draining":
          break;
      }
      if (bodyLength > 0) {
        refuse("malformed request", response);
        return;
      }
      const count = (scene.counts.get(event) ?? 0) + 1;
      scene.counts.set(event, count);
      const waiters = scene.waiters.get(event);
      if (waiters !== undefined) {
        for (const waiter of [...waiters])
          if (waiter.count <= count) waiter.fire();
      }
      response.writeHead(200, { "content-type": "text/plain" });
      response.flushHeaders();
      if (
        gate === null ||
        scene.released.has(gate) ||
        scene.state === "draining"
      ) {
        response.end("go\n");
        return;
      }
      let held = scene.held.get(gate);
      if (held === undefined) {
        held = new Set();
        scene.held.set(gate, held);
      }
      held.add(response);
      response.once("close", () => {
        held.delete(response);
      });
    });
  };

  return {
    async prepare(owner) {
      const report = (): undefined => {
        const failures: unknown[] = [];
        if (refusal !== undefined) {
          failures.push(
            new FixturePointFailure({
              code: "POINT_REFUSED",
              reason: refusal.reason,
              refused: refusal.refused,
            })
          );
        }
        failures.push(...serverErrors);
        if (failures.length === 0) return undefined;
        if (failures.length === 1) throw failures[0];
        throw combinedFailure(failures, "the fixture points server failed");
      };
      owner.restore(report, "the fixture points check");
      const server = await acquireListener(
        owner,
        () => http.createServer(handle),
        { host: "127.0.0.1", port: 0 },
        "the fixture points listener"
      );
      server.on("error", (error) => {
        serverErrors = [...serverErrors, error];
      });
      const address = server.address();
      if (address === null || typeof address === "string")
        throw new Error("the fixture points listener did not bind a TCP port");
      port = address.port;
    },
    begin(owner) {
      if (port === undefined)
        throw new Error("the fixture points listener is not prepared");
      const sceneId = randomUUID();
      const scene: Scene = {
        state: "open",
        counts: new Map(),
        waiters: new Map(),
        held: new Map(),
        released: new Set(),
        sockets: new Set(),
      };
      scenes.set(sceneId, scene);
      const end = (): undefined => {
        scene.state = "ended";
        scenes.delete(sceneId);
        for (const socket of scene.sockets) socket.destroy();
        return undefined;
      };
      const drain = () => {
        scene.state = "draining";
        for (const responses of scene.held.values()) {
          for (const response of responses) response.end("go\n");
        }
        scene.held.clear();
      };
      owner.atClose(() => drain());
      owner.restore(() => end(), "the fixture points scene");
      return {
        address: { port, scene: sceneId },
        async reached(event, stage, { count = 1, endsWith } = {}) {
          const arrival = owner.signal();
          const waiter: Waiter = { count, fire: arrival.fire };
          let waiting: Set<Waiter> | undefined;
          if ((scene.counts.get(event) ?? 0) >= count) {
            arrival.fire();
          } else {
            waiting = scene.waiters.get(event);
            if (waiting === undefined) {
              waiting = new Set();
              scene.waiters.set(event, waiting);
            }
            waiting.add(waiter);
          }
          try {
            await owner.wait(
              arrival.arrived,
              stage,
              endsWith === undefined ? {} : { unless: endsWith }
            );
          } finally {
            if (waiting !== undefined) {
              waiting.delete(waiter);
              if (waiting.size === 0) scene.waiters.delete(event);
            }
          }
        },
        release(gate) {
          scene.released.add(gate);
          const responses = scene.held.get(gate);
          if (responses === undefined) return;
          scene.held.delete(gate);
          for (const response of responses) response.end("go\n");
        },
      };
    },
  };
}

export function sharedFixturePoints(folders: SceneOwner): {
  scene(): FixturePoints;
} {
  const share = fixturePointsShare();
  let close: (() => Promise<void>) | undefined;
  let current: FixturePoints | undefined;
  beforeAll(async () => {
    close = await runSuiteSetup((owner) => share.prepare(owner));
  });
  beforeEach(() => {
    const scene = share.begin(folders);
    current = scene;
    folders.restore(() => {
      if (current === scene) current = undefined;
    }, "the fixture points scene of this test");
  });
  afterAll(async () => {
    await close?.();
  });
  return {
    scene() {
      if (current === undefined)
        throw new FixturePointFailure({
          code: "POINT_REFUSED",
          reason: "outside a test",
          refused: 0,
        });
      return current;
    },
  };
}
