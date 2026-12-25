import {
  onlineManager,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createLiveRefresh } from "./live-refresh.ts";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { loggedDiagnostics } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";

/**
 * 조회 하나의 가짜 서버. 응답 내용(`version`)은 요청이 시작될 때 고정되고, 응답은 `release`로 하나씩 돌려준다.
 * 요청 전에 기다렸다가 최신 값을 읽으면 trailing 유실을 놓치므로 시작 시점 snapshot을 쓴다.
 */
function fakeServer() {
  const gates: { settle: () => void; fail: () => void }[] = [];
  const server = {
    version: 0,
    calls: 0,
    running: 0,
    maxRunning: 0,
    queryFn: () => {
      const snapshot = server.version;
      server.calls++;
      server.running++;
      server.maxRunning = Math.max(server.maxRunning, server.running);
      return new Promise<number>((resolve, reject) =>
        gates.push({
          settle: () => {
            server.running--;
            resolve(snapshot);
          },
          fail: () => {
            server.running--;
            reject(new Error("server error"));
          },
        })
      );
    },
    async release(ok = true) {
      // 아직 시작하지 않은 조회는 예약된 타이머가 시작한다. 다 돌려도 없으면 놓아줄 조회가 없는 것이라 바로 실패한다.
      if (gates.length === 0) await flush();
      const gate = gates.shift();
      if (!gate) throw new Error("no request is waiting for its response");
      if (ok) gate.settle();
      else gate.fail();
      await flush();
    },
    pending: () => gates.length,
  };
  return server;
}

/**
 * 처리가 끝나기를 기다린다: 예약된 타이머(Query의 알림 일괄 처리 등)가 모두 돌고 그 뒤의 Promise 연쇄도 새 타이머를 남기지
 * 않은 때다. 타이머는 가짜라 시험이 돌리며, 다 돌 때까지 몇 차례가 걸리든 기다린다. 가짜 서버의 응답은 시험이 연다.
 */
async function flush() {
  await vi.runAllTimersAsync();
}

let client: QueryClient;

const owner = testFolders({ tier: "quick" });

beforeEach(() => {
  // 되돌리기는 늦게 맡긴 것부터 돈다: 구독과 새로고침, client, 연결 상태, 시계, 대역 차례다.
  owner.restore(() => {
    vi.restoreAllMocks();
  }, "the mocks");
  owner.restore(() => {
    vi.useRealTimers();
  }, "the clock");
  owner.restore(() => {
    onlineManager.setOnline(true);
  }, "the connection state");
  vi.useFakeTimers();
  // 조회 캐시 정리 타이머(기본 5분)는 두지 않는다. 남은 타이머를 다 돌리는 flush가 보는 화면 없는 조회를 지우지 않게 한다.
  const made = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  // 온라인 복귀 때 멈춘 조회를 이어가려면 앱처럼 client가 mount돼 있어야 한다.
  owner.restore(() => {
    made.unmount();
  }, "the mounted query client");
  made.mount();
  owner.restore(() => {
    made.clear();
  }, "the query client's cache");
  client = made;
});

/** 화면이 조회를 보고 있는 상태(active observer)를 만든다. 첫 조회가 바로 시작된다. */
function observe(queryKey: readonly unknown[], queryFn: () => Promise<number>) {
  const observer = new QueryObserver(client, { queryKey, queryFn });
  const unsubscribe = observer.subscribe(() => {});
  owner.restore(() => {
    unsubscribe();
  }, "an observed query");
  return unsubscribe;
}

let queuedSeen: string[][];
function startLiveRefresh() {
  queuedSeen = [];
  const live = createLiveRefresh(client, {
    onQueued: (hashes) => queuedSeen.push(hashes),
  });
  owner.restore(() => {
    live.dispose();
  }, "the live refresh");
  return live;
}

const data = (queryKey: readonly unknown[]) => client.getQueryData(queryKey);

describe("live refresh", () => {
  test("a burst of signals during a slow refetch keeps one request in flight, shows that response and then fetches the state after the last signal", async () => {
    const server = fakeServer();
    const key = ["organizations", "a"];
    observe(key, server.queryFn);
    await server.release();
    expect(data(key)).toBe(0);
    const live = startLiveRefresh();

    server.version = 1;
    live.refresh({ queryKey: key });
    await flush();
    // 첫 신호는 조회를 시작할 뿐이다. 진행 중에 온 신호부터 끝난 뒤 다시 불러오기로 표시되고, 한 번만 알린다.
    expect(queuedSeen).toEqual([]);
    for (let v = 2; v <= 10; v++) {
      server.version = v;
      live.refresh({ queryKey: key });
    }
    await flush();
    expect(server.running).toBe(1);
    const hash = JSON.stringify(key);
    expect(queuedSeen).toEqual([[hash]]);

    await server.release();
    expect(data(key)).toBe(1);
    // 다시 불러오기를 시작하면 표시가 풀린다.
    expect(queuedSeen).toEqual([[hash], []]);
    await server.release();
    expect(data(key)).toBe(10);
    expect(queuedSeen).toEqual([[hash], []]);
    expect(server.pending()).toBe(0);
    expect(server.calls).toBe(3);
    expect(server.maxRunning).toBe(1);
  });

  test("a signal that arrives while an earlier fetch is already running fetches again after it ends", async () => {
    const server = fakeServer();
    const key = ["organizations", "a"];
    observe(key, server.queryFn);
    await server.release();
    const earlier = awaitedLater(client.refetchQueries({ queryKey: key }));
    await flush();
    const live = startLiveRefresh();

    server.version = 1;
    live.refresh({ queryKey: key });
    await flush();
    expect(server.running).toBe(1);
    await server.release();
    expect(data(key)).toBe(0);
    await server.release();
    expect(data(key)).toBe(1);
    expect(server.maxRunning).toBe(1);
    await earlier;
  });

  test("a signal during the first load without cached data fetches again after it", async () => {
    const server = fakeServer();
    const key = ["organizations", "a"];
    observe(key, server.queryFn);
    await flush();
    const live = startLiveRefresh();

    server.version = 1;
    live.refresh();
    await flush();
    await server.release();
    expect(data(key)).toBe(0);
    await server.release();
    expect(data(key)).toBe(1);
    expect(server.maxRunning).toBe(1);
  });

  test("while signals keep coming every completed response is shown before they stop", async () => {
    const server = fakeServer();
    const key = ["organizations", "a"];
    observe(key, server.queryFn);
    await server.release();
    const live = startLiveRefresh();

    for (let v = 1; v <= 4; v++) {
      server.version = v;
      live.refresh({ queryKey: key });
      await flush();
      if (v > 1) {
        await server.release();
        expect(data(key)).toBe(v - 1);
      }
    }
    await server.release();
    expect(data(key)).toBe(4);
    expect(server.maxRunning).toBe(1);
  });

  test("overlapping full, prefix and exact signals for the same query run one fetch and one follow-up", async () => {
    const orgServer = fakeServer();
    const listServer = fakeServer();
    const org = ["organizations", "a"];
    const orgs = ["organizations"];
    observe(org, orgServer.queryFn);
    observe(orgs, listServer.queryFn);
    await orgServer.release();
    await listServer.release();
    const live = startLiveRefresh();

    live.refresh();
    live.refresh({ queryKey: orgs, exact: true });
    live.refresh({ queryKey: org });
    live.refresh({ queryKey: orgs, exact: true });
    live.refresh({ queryKey: org });
    await flush();
    expect(orgServer.running + listServer.running).toBe(2);
    await orgServer.release();
    await listServer.release();
    await orgServer.release();
    await listServer.release();
    await flush();
    expect(orgServer.calls).toBe(3);
    expect(listServer.calls).toBe(3);
    expect(orgServer.pending() + listServer.pending()).toBe(0);
    expect(orgServer.maxRunning + listServer.maxRunning).toBe(2);
  });

  test("a slow query of one organization does not hold back another organization", async () => {
    const a = fakeServer();
    const b = fakeServer();
    observe(["organizations", "a"], a.queryFn);
    observe(["organizations", "b"], b.queryFn);
    await a.release();
    await b.release();
    const live = startLiveRefresh();

    a.version = 1;
    live.refresh({ queryKey: ["organizations", "a"] });
    b.version = 1;
    live.refresh({ queryKey: ["organizations", "b"] });
    await flush();
    await b.release();
    expect(data(["organizations", "b"])).toBe(1);
    expect(data(["organizations", "a"])).toBe(0);
    await a.release();
    expect(data(["organizations", "a"])).toBe(1);
  });

  test("a failed fetch releases the query and a signal that came during it still fetches again", async () => {
    const server = fakeServer();
    const key = ["organizations", "a"];
    observe(key, server.queryFn);
    await server.release();
    const live = startLiveRefresh();

    live.refresh({ queryKey: key });
    await flush();
    server.version = 2;
    live.refresh({ queryKey: key });
    await server.release(false);
    expect(client.getQueryState(key)?.status).toBe("error");
    await server.release();
    expect(data(key)).toBe(2);
    expect(client.getQueryState(key)?.status).toBe("success");

    server.version = 3;
    live.refresh({ queryKey: key });
    await server.release();
    expect(data(key)).toBe(3);
  });

  test("a query with its own live refresh calls it instead of refetching, and again after a fetch it started meanwhile", async () => {
    const server = fakeServer();
    const key = ["organizations", "a", "conversations", "default", "messages"];
    let catchUps = 0;
    let finishCatchUp = () => {};
    const observer = new QueryObserver(client, {
      queryKey: key,
      queryFn: server.queryFn,
      meta: {
        liveRefresh: () => {
          catchUps++;
          return new Promise<void>((r) => (finishCatchUp = r));
        },
      },
    });
    const unsubscribe = observer.subscribe(() => {});
    owner.restore(() => {
      unsubscribe();
    }, "a query with its own live refresh");
    await server.release();
    const live = startLiveRefresh();

    live.refresh({ queryKey: key });
    await flush();
    expect(catchUps).toBe(1);
    // 이어 받는 동안 화면이 스스로 불러오기 시작하면(더 오래된 쪽) 그 결과가 덮어쓸 수 있으므로 끝난 뒤 한 번 더 이어 받는다.
    const own = awaitedLater(client.refetchQueries({ queryKey: key }));
    await flush();
    finishCatchUp();
    await flush();
    expect(catchUps).toBe(1);
    await server.release();
    expect(catchUps).toBe(2);
    finishCatchUp();
    await flush();
    expect(server.calls).toBe(2);
    expect(catchUps).toBe(2);
    await own;
  });

  test("a query's own live refresh that fails leaves its cause, and the next refresh still runs", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const server = fakeServer();
    const key = ["organizations", "a", "conversations", "default", "messages"];
    const failure = Object.assign(new Error("catch-up failed"), {
      code: "CATCH_UP_FAILED",
    });
    let catchUps = 0;
    const observer = new QueryObserver(client, {
      queryKey: key,
      queryFn: server.queryFn,
      meta: {
        liveRefresh: () => {
          catchUps++;
          return catchUps === 1 ? Promise.reject(failure) : Promise.resolve();
        },
      },
    });
    const unsubscribe = observer.subscribe(() => {});
    owner.restore(() => {
      unsubscribe();
    }, "a query with its own live refresh");
    await server.release();
    const live = startLiveRefresh();

    live.refresh({ queryKey: key });
    await flush();
    expect(catchUps).toBe(1);
    expect(loggedDiagnostics(warn.mock.calls)).toEqual([
      {
        event: "live-refresh.query-refresh-failed",
        cause: "CATCH_UP_FAILED",
      },
    ]);

    live.refresh({ queryKey: key });
    await flush();
    expect(catchUps).toBe(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(server.calls).toBe(1);
  });

  test("a query no screen is watching is only marked stale", async () => {
    const server = fakeServer();
    const key = ["organizations", "a"];
    await client.prefetchQuery({
      queryKey: key,
      queryFn: () => Promise.resolve(0),
    });
    client.setQueryDefaults(key, { queryFn: server.queryFn });
    const live = startLiveRefresh();

    live.refresh({ queryKey: key });
    await flush();
    expect(server.calls).toBe(0);
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  });

  test("while offline a signal waits for the paused fetch and gets the latest state once back online", async () => {
    const server = fakeServer();
    const key = ["organizations", "a"];
    observe(key, server.queryFn);
    await server.release();
    const live = startLiveRefresh();

    onlineManager.setOnline(false);
    server.version = 1;
    live.refresh({ queryKey: key });
    await flush();
    server.version = 2;
    live.refresh({ queryKey: key });
    await flush();
    expect(server.calls).toBe(1);
    expect(client.getQueryState(key)?.fetchStatus).toBe("paused");

    onlineManager.setOnline(true);
    await server.release();
    expect(data(key)).toBe(2);
    // 멈춘 동안 온 두 번째 신호는 요청이 실제로 나갔는지 알 수 없으므로 한 번 더 확인한다.
    await server.release();
    expect(data(key)).toBe(2);
    await flush();
    expect(server.pending()).toBe(0);
    expect(server.maxRunning).toBe(1);
  });

  test("a mutation that refetches over a running refresh still ends on the state after the last signal", async () => {
    const server = fakeServer();
    const key = ["organizations", "a"];
    observe(key, server.queryFn);
    await server.release();
    const live = startLiveRefresh();

    server.version = 1;
    live.refresh({ queryKey: key });
    await flush();
    // mutation 성공의 직접 갱신은 기본값대로 진행 중 조회를 취소하고 새로 시작한다.
    server.version = 2;
    const mutated = awaitedLater(client.invalidateQueries({ queryKey: key }));
    await flush();
    server.version = 3;
    live.refresh({ queryKey: key });
    await server.release();
    await server.release();
    expect(data(key)).toBe(2);
    await server.release();
    expect(data(key)).toBe(3);
    expect(server.pending()).toBe(0);
    await mutated;
  });

  test("a query that loses its screen during a fetch is marked stale after that fetch ends", async () => {
    const server = fakeServer();
    const key = ["organizations", "a"];
    const leave = observe(key, server.queryFn);
    await server.release();
    const earlier = awaitedLater(client.refetchQueries({ queryKey: key }));
    await flush();
    leave();
    const live = startLiveRefresh();

    live.refresh({ queryKey: key });
    await server.release();
    expect(server.calls).toBe(2);
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    await earlier;
  });

  test("after dispose a running fetch's completion starts nothing new", async () => {
    const server = fakeServer();
    const key = ["organizations", "a"];
    observe(key, server.queryFn);
    await server.release();
    const live = startLiveRefresh();

    live.refresh({ queryKey: key });
    await flush();
    live.refresh({ queryKey: key });
    live.dispose();
    live.refresh({ queryKey: key });
    await server.release();
    await flush();
    expect(server.calls).toBe(2);
    expect(server.pending()).toBe(0);
  });
});
