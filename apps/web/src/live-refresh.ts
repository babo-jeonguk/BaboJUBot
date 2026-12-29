import { continueAfterFailure } from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import type {
  FetchStatus,
  Query,
  QueryClient,
  QueryFilters,
} from "@tanstack/react-query";

declare module "@tanstack/react-query" {
  interface Register {
    /** `liveRefresh`가 있는 조회는 다시 불러오기 대신 이것으로 새 상태를 받는다. */
    queryMeta: { liveRefresh?: () => unknown };
  }
}

function fetching(status: FetchStatus): boolean {
  switch (status) {
    case "fetching":
    case "paused":
      return true;
    case "idle":
      return false;
  }
}

/** 이미 진행 중인 조회(첫 로드·화면 이동·mutation이 시작한 것)는 신호 이전 상태일 수 있어, 합류해도 끝난 뒤 다시 불러온다. */
export function createLiveRefresh(queryClient: QueryClient) {
  const cache = queryClient.getQueryCache();
  const dirty = new Set<Query>();
  const running = new Set<Query>();
  const waiting = new Set<() => void>();
  let disposed = false;

  /** 캐시에서 빠지거나 정리될 때도 기다림을 끝낸다. */
  const untilIdle = (query: Query) =>
    new Promise<void>((resolve) => {
      const done = () => {
        waiting.delete(done);
        unsubscribe();
        resolve();
      };
      const unsubscribe = cache.subscribe((event) => {
        if (event.query !== query) return;
        if (event.type === "removed" || query.state.fetchStatus === "idle")
          done();
      });
      waiting.add(done);
      if (query.state.fetchStatus === "idle") done();
    });

  const drain = async (query: Query) => {
    running.add(query);
    try {
      while (
        dirty.has(query) &&
        !disposed &&
        cache.get(query.queryHash) === query
      ) {
        if (fetching(query.state.fetchStatus)) {
          await untilIdle(query);
          continue;
        }
        dirty.delete(query);
        const custom = query.meta?.liveRefresh;
        if (custom) {
          await continueAfterFailure(
            () => Promise.resolve().then(custom),
            (error) =>
              diagnostic(
                "warn",
                "live-refresh.query-refresh-failed",
                "a query's own live refresh failed",
                { cause: error }
              )
          );
          if (fetching(query.state.fetchStatus)) dirty.add(query);
          continue;
        }
        // 진행 중인 조회가 없음을 확인했으므로 취소 없이 새 요청이 시작된다. 보는 화면이 없으면 표시만 한다.
        void queryClient.invalidateQueries(
          { predicate: (q) => q === query },
          { cancelRefetch: false }
        );
        await untilIdle(query);
      }
    } finally {
      running.delete(query);
      dirty.delete(query);
    }
  };

  return {
    /** 필터가 없으면 전체다(구독 성립·재연결 복구). */
    refresh(filters?: QueryFilters) {
      if (disposed) return;
      for (const query of cache.findAll(filters)) {
        dirty.add(query);
        if (!running.has(query)) void drain(query);
      }
    },
    dispose() {
      disposed = true;
      dirty.clear();
      waiting.forEach((done) => done());
    },
  };
}
