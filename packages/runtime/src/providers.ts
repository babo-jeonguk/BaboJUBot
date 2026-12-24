import {
  failureCode,
  type ModelOption,
  type ProviderConnection,
  type RuntimeAdapter,
} from "@babojubot/contracts";
import { ModelListFailure } from "./providers/model-list-failure.ts";
import {
  createScriptedRuntime,
  type FakeProviderSettings,
} from "./scripted.ts";
import { realClock, type Clock } from "@babojubot/process";

/** DB migration 0021이 이 열 전에 생긴 에이전트·실행에 넣은 값이라 바꾸지 않는다. */
export const fakeProviderId = "fake";

export function createFakeProvider({
  id = fakeProviderId,
  label = "가짜 프로바이더",
  settings,
  adapter = createScriptedRuntime({ settings }),
}: {
  id?: string;
  label?: string;
  settings?: FakeProviderSettings;
  adapter?: RuntimeAdapter;
} = {}) {
  return {
    id,
    label,
    adapter,
    models: [
      { id: `${id}-mini`, label: "미니" },
      { id: `${id}-max`, label: "맥스" },
    ],
  } satisfies ProviderConnection;
}

export function createFakeProviders(
  count: number,
  {
    adapter,
    settings = {},
  }: {
    adapter?: (id: string) => RuntimeAdapter;
    settings?: Record<string, FakeProviderSettings>;
  } = {}
): ProviderConnection[] {
  return Array.from({ length: count }, (_, i) => {
    const id = i === 0 ? fakeProviderId : `${fakeProviderId}-${i + 1}`;
    return createFakeProvider({
      id,
      label: i === 0 ? "가짜 프로바이더" : `가짜 프로바이더 ${i + 1}`,
      settings: settings[id],
      ...(adapter ? { adapter: adapter(id) } : {}),
    });
  });
}

type ModelListState = {
  models?: ModelOption[];
  fetchedAt?: number;
  refreshing?: Promise<void>;
};
const modelLists = new WeakMap<ProviderConnection, ModelListState>();

/** 한 줄 때문에 목록 응답 전체가 계약 검사에 막히지 않게 한다. */
const withVisibleName = ({ id, label }: ModelOption): ModelOption => ({
  id,
  label: label.trim() || id,
});

async function refreshModels(
  connection: ProviderConnection,
  state: ModelListState,
  fetchLimitMs: number,
  clock: Clock
) {
  const controller = new AbortController();
  let timer: unknown;
  try {
    const fetched = await Promise.race([
      connection.listModels!(controller.signal),
      new Promise<never>((_, reject) => {
        // 뒤에서 받는 목록의 시한이 서버가 끝나는 것을 붙잡지 않게 한다.
        timer = clock.setTimeout(
          () => {
            reject(
              new ModelListFailure(
                { code: "TIMED_OUT" },
                "model list timed out"
              )
            );
            controller.abort();
          },
          fetchLimitMs,
          { holdsProcess: false }
        );
      }),
    ]);
    if (fetched.length) {
      state.models = fetched.map(withVisibleName);
      state.fetchedAt = clock.now();
    }
  } catch (error) {
    console.warn(
      `[providers] ${connection.id} model list unavailable (${failureCode(error)})`
    );
  } finally {
    clock.clearTimeout(timer);
  }
}

/** 빈 목록은 일시 오류와 구별하지 않으므로 저장하지 않는다. */
export async function listProviderModels(
  connection: ProviderConnection,
  {
    timeoutMs = 15_000,
    maxAgeMs = 5 * 60 * 1000,
    fetchLimitMs = 60_000,
    fresh = false,
    clock = realClock,
  }: {
    timeoutMs?: number;
    maxAgeMs?: number;
    fetchLimitMs?: number;
    fresh?: boolean;
    clock?: Clock;
  } = {}
): Promise<ModelOption[]> {
  const fixed = [...connection.models];
  if (!connection.listModels) return fixed;
  let state = modelLists.get(connection);
  if (!state) {
    state = {};
    modelLists.set(connection, state);
  }
  const current = state;
  if (
    !fresh &&
    current.models &&
    current.fetchedAt !== undefined &&
    clock.now() - current.fetchedAt < maxAgeMs &&
    maxAgeMs > 0
  )
    return current.models;
  const answer = fresh ? undefined : current.models;
  current.refreshing ??= refreshModels(
    connection,
    current,
    fetchLimitMs,
    clock
  ).finally(() => {
    current.refreshing = undefined;
  });
  if (answer) return answer;
  let timer: unknown;
  await Promise.race([
    current.refreshing,
    new Promise<void>((resolve) => {
      timer = clock.setTimeout(resolve, timeoutMs);
    }),
  ]);
  clock.clearTimeout(timer);
  return current.models ?? fixed;
}
