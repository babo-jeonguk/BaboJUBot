import http from "node:http";
import { invariantBroken, isRecord } from "@babojubot/contracts";
import { repeatOn, type Clock } from "@babojubot/process";
import type express from "express";

export type PeriodicCheck = "heartbeats" | "compactions" | "notifications";

/** 종류는 누가 골라 기다리거나 진행 표시가 이름을 보여야 할 때만 나눈다. */
export type WorkName =
  | { kind: "agent"; agentId: string }
  | { kind: "wake_lookup" }
  | { kind: "run_activity"; runId: string }
  | { kind: "periodic_check"; check: PeriodicCheck }
  | { kind: "compaction"; leaseId: string }
  | { kind: "lease_check"; leaseId: string }
  | { kind: "request"; route: string }
  | { kind: "response"; route: string }
  | { kind: "event_stream_connection" }
  | {
      kind: "isolation_relay";
      step: "policy lookup" | "policy revalidation" | "refusal record";
    };

/**
 * 서버가 스스로 벌이는 일의 장부. 일을 시작하기 전에 올리고, 이어지는 일을 올린 뒤에 앞 일을 내린다.
 * 그래야 기다리는 쪽이 이어지는 두 일 사이의 빈 틈을 끝으로 보지 않는다.
 */
export interface ServerWork {
  /** 돌려준 함수는 두 번째 부를 때부터 아무 일도 하지 않는다. */
  begin(name: WorkName): () => void;
  /** `of`에 맞는 일(없으면 모든 일)이 하나도 없을 때까지. 기다리는 사이 새로 시작한 일도 기다린다. */
  idle(of?: (name: WorkName) => boolean): Promise<void>;
  /** 시작한 순서로. */
  pending(): readonly WorkName[];
  /** 돌려준 함수가 정기 확인을 멈춘다. 이 확인만 남은 프로세스는 끝날 수 있다. */
  every(check: PeriodicCheck, ms: number, run: () => void): () => void;
}

/** `clock`은 정기 확인의 사이를 잰다. */
export function createServerWork({ clock }: { clock: Clock }): ServerWork {
  const running = new Map<symbol, WorkName>();
  const waiters = new Set<{
    of: (name: WorkName) => boolean;
    resolve: () => void;
  }>();
  const quiet = (of: (name: WorkName) => boolean) =>
    ![...running.values()].some(of);
  return {
    begin(name) {
      const id = Symbol(name.kind);
      running.set(id, name);
      return () => {
        if (!running.delete(id)) return;
        for (const waiter of waiters) {
          if (!quiet(waiter.of)) continue;
          waiters.delete(waiter);
          waiter.resolve();
        }
      };
    },
    idle(of = () => true) {
      if (quiet(of)) return Promise.resolve();
      return new Promise((resolve) => waiters.add({ of, resolve }));
    },
    pending: () => [...running.values()],
    every: (_check, ms, run) =>
      repeatOn(clock, ms, run, { holdsProcess: false }),
  };
}

/** `run`이 끝날 때까지 장부에 올린다. 비동기면 그 끝까지다. */
export function track<T>(
  work: ServerWork,
  name: WorkName,
  run: () => Promise<T>
): Promise<T>;
export function track<T>(work: ServerWork, name: WorkName, run: () => T): T;
export function track(
  work: ServerWork,
  name: WorkName,
  run: () => unknown
): unknown {
  const end = work.begin(name);
  let value: unknown;
  try {
    value = run();
  } catch (error) {
    end();
    throw error;
  }
  if (value instanceof Promise) return value.finally(end);
  end();
  return value;
}

/** 진행 표시에 보이는 이름. */
export function workLabel(name: WorkName): string {
  switch (name.kind) {
    case "agent":
      return `agent ${name.agentId}`;
    case "wake_lookup":
      return "waiting agents lookup";
    case "run_activity":
      return `run activity ${name.runId}`;
    case "periodic_check":
      return `${name.check} check`;
    case "compaction":
      return `compaction ${name.leaseId}`;
    case "lease_check":
      return `compaction lease check ${name.leaseId}`;
    case "request":
    case "response":
      return name.route;
    case "event_stream_connection":
      return "event stream connection";
    case "isolation_relay":
      return `isolation relay ${name.step}`;
  }
}

type Layer = {
  handle: (...args: unknown[]) => unknown;
  route?: { stack: Layer[] };
};

/** Express 5(router 2)의 층이 이 모양이라는 것에 기댄다(`server-work.test.ts`가 확인). */
const isStack = (value: unknown): value is Layer[] =>
  Array.isArray(value) &&
  value.every(
    (layer) =>
      isRecord(layer) &&
      typeof layer.handle === "function" &&
      (layer.route === undefined ||
        (isRecord(layer.route) && isStack(layer.route.stack)))
  );

/** 하위 router는 함수이면서 자기 층을 갖는다. */
function nestedStack(handle: Layer["handle"]) {
  if (!("stack" in handle)) return undefined;
  if (!isStack(handle.stack))
    invariantBroken("a mounted router keeps its handlers in another shape");
  return handle.stack;
}

/** 앱 둘이 같은 router를 달아도 한 번만 센다. 한 stack은 한 장부에만 올린다. */
const watched = new WeakSet<Layer[]>();

/**
 * Express가 층을 stack 배열에 `push`로 더하는 것에 기대어 이 뒤에 거는 처리기도 센다(`server-work.test.ts`가 확인).
 * 오류 처리기는 인자 4개를 유지해야 Express가 알아본다. 하위 `express()` 앱 안은 세지 못하므로 하위에는 `express.Router()`를 단다.
 */
export function trackHandlers(app: express.Express, work: ServerWork) {
  const adopt = (layer: Layer) => {
    const nested = layer.route?.stack ?? nestedStack(layer.handle);
    if (nested) watch(nested);
    else layer.handle = wrap(layer.handle, work);
  };
  const watch = (stack: Layer[]) => {
    if (watched.has(stack)) return;
    watched.add(stack);
    stack.forEach(adopt);
    const push = stack.push.bind(stack);
    stack.push = (...layers: Layer[]) => {
      layers.forEach(adopt);
      return push(...layers);
    };
  };
  const root: unknown = app.router.stack;
  if (!isStack(root))
    invariantBroken("the Express router keeps its handlers in another shape");
  watch(root);
}

/** 한 요청은 처리기 여러 개를 지나므로 응답마다 한 번만 센다. */
const countedResponses = new WeakSet<object>();

function wrap(handle: Layer["handle"], work: ServerWork): Layer["handle"] {
  return handle.length === 4
    ? function (this: unknown, error, req, res, next) {
        const route = routeOf(req);
        countResponse(res, route, work);
        return track(work, { kind: "request", route }, () =>
          handle.call(this, error, req, res, next)
        );
      }
    : function (this: unknown, req, res, next) {
        const route = routeOf(req);
        countResponse(res, route, work);
        return track(work, { kind: "request", route }, () =>
          handle.call(this, req, res, next)
        );
      };
}

/**
 * 응답은 닫힐 때까지(오류 응답 포함) 처리기와 따로 센다. 요청을 보낸 쪽이 먼저 떠나도 처리기는 DB를 계속 쓰고, 처리기가 끝나도 응답은
 * 남을 수 있다. 닫힌 응답은 세지 않는다(그 뒤 `"close"`는 다시 오지 않는다).
 */
function countResponse(res: unknown, route: string, work: ServerWork) {
  if (!(res instanceof http.ServerResponse))
    invariantBroken("Express called a handler without a response");
  if (res.closed || countedResponses.has(res)) return;
  countedResponses.add(res);
  res.once("close", work.begin({ kind: "response", route }));
}

function routeOf(req: unknown) {
  if (!isRecord(req) || typeof req.originalUrl !== "string")
    return invariantBroken("Express called a handler without a request");
  return `${String(req.method)} ${req.originalUrl.split("?")[0]}`;
}
