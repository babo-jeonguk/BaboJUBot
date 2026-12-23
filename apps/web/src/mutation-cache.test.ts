import {
  QueryClient,
  QueryObserver,
  type QueryKey,
} from "@tanstack/react-query";
import { beforeEach, expect, test } from "vitest";
import { writeMutationResult } from "./mutation-cache.ts";
import { queryKeys } from "./api.ts";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { testFolders } from "@babojubot/process/testing";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 붙잡을 조회가 시작되기까지. */
    HELD_FETCH_REACHED: Record<string, never>;
  }
}

type Summary = { id: string; unread: boolean };

const orgA = "00000000-0000-4000-8000-00000000000a";
const orgB = "00000000-0000-4000-8000-00000000000b";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

let client: QueryClient;

const owner = testFolders({ tier: "quick" });

beforeEach(() => {
  const made = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  owner.restore(() => {
    made.clear();
  }, "the query client");
  client = made;
});

/**
 * `release`는 응답을 놓아주고 라이브러리가 그 응답을 다 처리할 때까지 기다린다. 라이브러리는 조회를 출발시킬 때 응답에 결과 처리를 먼저 걸어 두므로,
 * 응답을 기다린 뒤에는 그 처리가 이미 돌았다. 그 조회를 기다리던 observer의 fetch는 결과를 캐시에 쓴 뒤에, 취소됐으면 취소 때 끝난다.
 * 둘 다 끝난 뒤의 캐시가 최종 상태다.
 */
async function startHeldFetch<T>(queryKey: QueryKey) {
  const response = deferred<T>();
  const reached = deferred<void>();
  let calls = 0;
  const observer = new QueryObserver<T>(client, {
    queryKey,
    queryFn: () => {
      calls += 1;
      reached.resolve();
      return response.promise;
    },
  });
  const unsubscribe = observer.subscribe(() => {});
  owner.restore(() => {
    unsubscribe();
  }, "the observer of the held fetch");
  // 처음 불러오는 key는 observer가 붙으며 출발한 조회에 합류하고, 데이터가 있어 스스로 조회하지 않는 key는 새로 출발시킨다.
  const settled = awaitedLater(observer.refetch());
  await owner.wait(
    owner.observe(reached.promise, "the held fetch"),
    "HELD_FETCH_REACHED",
    {
      unless: owner.observe(settled, "the refetch"),
    }
  );
  expect(client.getQueryState(queryKey)?.fetchStatus).toBe("fetching");
  return {
    observer,
    async release(value: T) {
      response.resolve(value);
      await response.promise;
      await settled;
    },
    calls: () => calls,
  };
}

test("a fetch that started before the write and arrives after it does not overwrite the mutation response", async () => {
  const key = queryKeys.conversations(orgA);
  client.setQueryData<Summary[]>(key, [{ id: "c1", unread: true }]);
  const fetch = await startHeldFetch<Summary[]>(key);

  await writeMutationResult<Summary[]>(client, key, [
    { id: "c1", unread: false },
  ]);
  expect(client.getQueryData(key)).toEqual([{ id: "c1", unread: false }]);

  await fetch.release([{ id: "c1", unread: true }]);

  expect(client.getQueryData(key)).toEqual([{ id: "c1", unread: false }]);
  expect(fetch.observer.getCurrentResult()).toMatchObject({
    status: "success",
    fetchStatus: "idle",
    data: [{ id: "c1", unread: false }],
  });
  // 쓴 뒤 다시 조회하지 않는다(기존 무효화·재조회 정책 그대로).
  expect(fetch.calls()).toBe(1);
});

test("with no fetch in flight it writes the value, or the updater's result from the current value", async () => {
  const key = queryKeys.conversations(orgA);
  client.setQueryData<Summary[]>(key, [{ id: "c1", unread: true }]);

  await writeMutationResult<Summary[]>(client, key, (list) =>
    list?.map((c) => ({ ...c, unread: false }))
  );
  expect(client.getQueryData(key)).toEqual([{ id: "c1", unread: false }]);

  await writeMutationResult<Summary[]>(client, key, [
    { id: "c2", unread: true },
  ]);
  expect(client.getQueryData(key)).toEqual([{ id: "c2", unread: true }]);
});

test("while the key is loading for the first time the mutation response shows and does not fall back to loading", async () => {
  const key = queryKeys.conversations(orgA);
  const fetch = await startHeldFetch<Summary[]>(key);
  expect(fetch.observer.getCurrentResult().status).toBe("pending");

  await writeMutationResult<Summary[]>(client, key, [
    { id: "c1", unread: false },
  ]);
  expect(fetch.observer.getCurrentResult()).toMatchObject({
    status: "success",
    data: [{ id: "c1", unread: false }],
  });

  await fetch.release([{ id: "c1", unread: true }]);
  expect(fetch.observer.getCurrentResult()).toMatchObject({
    status: "success",
    fetchStatus: "idle",
    data: [{ id: "c1", unread: false }],
  });
  expect(fetch.calls()).toBe(1);
});

test("fetches of the same kind of key in another organization, and of other keys, are not cancelled and store their results", async () => {
  const key = queryKeys.organization(orgA);
  client.setQueryData(key, { id: orgA, name: "A 이전" });
  const child = await startHeldFetch<Summary[]>(queryKeys.conversations(orgA));
  const other = await startHeldFetch<{ id: string; name: string }>(
    queryKeys.organization(orgB)
  );

  await writeMutationResult(client, key, { id: orgA, name: "A 변경" });

  await child.release([{ id: "c1", unread: true }]);
  await other.release({ id: orgB, name: "B 조회" });

  expect(client.getQueryData(key)).toEqual({ id: orgA, name: "A 변경" });
  expect(client.getQueryData(queryKeys.conversations(orgA))).toEqual([
    { id: "c1", unread: true },
  ]);
  expect(client.getQueryData(queryKeys.organization(orgB))).toEqual({
    id: orgB,
    name: "B 조회",
  });
});
