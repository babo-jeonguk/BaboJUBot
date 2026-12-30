import {
  modelIdSchema,
  type ModelOption,
  type ProviderConnection,
  type RuntimeAdapter,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { ModelListFailure } from "./providers/model-list-failure.ts";
import {
  createScriptedRuntime,
  type FakeProviderSettings,
} from "./scripted.ts";
import type { Clock } from "@babojubot/process";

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

type ListedModels = readonly [ModelOption, ...ModelOption[]];

/** `listed`에는 새로 받은 목록, 앞서 받은 목록, 고정 목록이 모두 든다. `empty`는 비었음을 확인한 것이고 `unavailable`은 받지 못한 것이다. */
export type ListedProviderModels =
  | { kind: "listed"; models: ListedModels }
  | { kind: "empty" }
  | { kind: "unavailable" };

const someModels = ([first, ...rest]: readonly ModelOption[]):
  ListedModels | undefined =>
  first === undefined ? undefined : [first, ...rest];

type ModelListState = {
  models?: ListedModels;
  fetchedAt?: number;
  refreshing?: Promise<ListedProviderModels>;
};

/** 목록을 묻는 쪽이 받기를 기다리는 상한. 넘으면 가진 목록으로 답하고 받기는 뒤에서 이어진다. */
export const modelListWaitMs = 15_000;
/** 목록 받기 하나의 상한. */
export const modelListFetchLimitMs = 60_000;
/** 받은 목록을 다시 묻지 않고 쓰는 동안. */
export const modelListFreshMs = 5 * 60 * 1000;

/** 한 줄 때문에 목록 응답 전체가 계약 검사에 막히지 않게 한다. 쓸 수 없는 ID의 줄은 빼고, 이름이 없으면 ID로 보인다. */
const readableModels = (rows: readonly ModelOption[]): ModelOption[] =>
  rows.flatMap(({ id, label }) => {
    const read = modelIdSchema.safeParse(id);
    return read.success
      ? [{ id: read.data, label: label.trim() || read.data }]
      : [];
  });

async function refreshModels(
  connection: ProviderConnection,
  fetchModels: NonNullable<ProviderConnection["listModels"]>,
  state: ModelListState,
  clock: Clock
): Promise<ListedProviderModels> {
  const controller = new AbortController();
  let timer: unknown;
  try {
    const fetched = await Promise.race([
      fetchModels.call(connection, controller.signal),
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
          modelListFetchLimitMs,
          { holdsProcess: false }
        );
      }),
    ]);
    if (fetched.length === 0) return { kind: "empty" };
    const models = someModels(readableModels(fetched));
    if (!models)
      throw new ModelListFailure(
        { code: "NO_MODELS" },
        "every listed model has an unusable ID"
      );
    state.models = models;
    state.fetchedAt = clock.now();
    return { kind: "listed", models };
  } catch (error) {
    diagnostic(
      "warn",
      "providers.model-list-unavailable",
      "a model list is unavailable",
      { fields: { connectionId: connection.id }, cause: error }
    );
    return { kind: "unavailable" };
  } finally {
    clock.clearTimeout(timer);
  }
}

/**
 * 연결마다 받은 목록을 갖고 그 나이와 기다림을 모두 `clock`으로 잰다. 돌려준 함수는 목록 하나를 묻는다.
 * 빈 답은 저장하지 않는다. 앞서 받은 목록이나 고정 목록이 있으면 그것을 돌려준다.
 */
export function createModelLists(clock: Clock) {
  const states = new WeakMap<ProviderConnection, ModelListState>();
  return async (
    connection: ProviderConnection,
    { fresh = false }: { fresh?: boolean } = {}
  ): Promise<ListedProviderModels> => {
    const fixed = someModels(connection.models);
    // 물어볼 길이 없으면 비었는지 확인한 것이 아니다.
    const { listModels } = connection;
    if (!listModels)
      return fixed
        ? { kind: "listed", models: fixed }
        : { kind: "unavailable" };
    let state = states.get(connection);
    if (!state) {
      state = {};
      states.set(connection, state);
    }
    const current = state;
    if (
      !fresh &&
      current.models &&
      current.fetchedAt !== undefined &&
      clock.now() - current.fetchedAt < modelListFreshMs
    )
      return { kind: "listed", models: current.models };
    const known = fresh ? undefined : current.models;
    current.refreshing ??= refreshModels(
      connection,
      listModels,
      current,
      clock
    ).finally(() => {
      current.refreshing = undefined;
    });
    if (known) return { kind: "listed", models: known };
    let timer: unknown;
    const answer = await Promise.race([
      current.refreshing,
      new Promise<ListedProviderModels>((resolve) => {
        timer = clock.setTimeout(
          () => resolve({ kind: "unavailable" }),
          modelListWaitMs
        );
      }),
    ]);
    clock.clearTimeout(timer);
    const kept = current.models ?? fixed;
    return kept ? { kind: "listed", models: kept } : answer;
  };
}
