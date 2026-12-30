import {
  providerCapabilitiesSchema,
  type ProviderCatalog,
  type ProviderChoice,
  type ProviderConnection,
  type ProviderReadiness,
  type ProviderSettings,
  type RuntimeAdapter,
} from "@babojubot/contracts";
import {
  readProviderDefaults,
  readProviderLimits,
  readProviderReadiness,
  type Database,
} from "@babojubot/db";
import {
  checkProviderChoices,
  type ProviderChoiceProblem,
  type ProviderModels,
} from "@babojubot/core";
import type { Clock } from "@babojubot/process";
import {
  cleanupList,
  createModelLists,
  type ListedProviderModels,
} from "@babojubot/runtime";
import { ServerStartRefused } from "./server-start-refused.ts";

export type { ProviderChoiceProblem };

export type ProviderRegistry = {
  adapters: ReadonlyMap<string, RuntimeAdapter>;
  has: (id: string) => boolean;
  checkChoice: (
    choice: ProviderChoice
  ) => Promise<ProviderChoiceProblem | undefined>;
  /** 저장 규칙 안에서 확인하는 쓰기(조직 도구·승인 결정)는 잠금 밖에서 이것을 받아 넘긴다. */
  modelsFor: (choices: readonly ProviderChoice[]) => Promise<ProviderModels>;
  /** 없는 연결은 false다. */
  steerable: (id: string) => boolean;
  catalog: (db: Database) => Promise<ProviderCatalog>;
  settings: (db: Database) => Promise<ProviderSettings>;
};

/** 화면에는 고를 수 있는 모델만 보낸다. 없는 까닭은 보내지 않는다. */
function shownModels(list: ListedProviderModels) {
  switch (list.kind) {
    case "listed":
      return [...list.models];
    case "empty":
    case "unavailable":
      return [];
  }
}

function refuseConnections(reason: string, options?: ErrorOptions): never {
  throw new ServerStartRefused(
    { code: "PROVIDER_CONNECTIONS_INVALID", reason },
    options
  );
}

/** `checking`은 지금 준비 확인 중인 연결이다(`ReadinessMonitor`). */
export function createProviderRegistry(
  connections: readonly ProviderConnection[],
  {
    clock,
    checking = () => false,
  }: { clock: Clock; checking?: (id: string) => boolean }
): ProviderRegistry {
  if (!connections.length)
    refuseConnections("at least one provider connection is required");
  const listModels = createModelLists(clock);
  const byId = new Map(connections.map((c) => [c.id, c]));
  if (byId.size !== connections.length)
    refuseConnections("provider connection IDs must be unique");
  for (const { id, adapter } of connections) {
    const declared = providerCapabilitiesSchema.safeParse(adapter.capabilities);
    if (!declared.success)
      refuseConnections(`provider ${id} must declare every capability`, {
        cause: declared.error,
      });
    if (declared.data.steer !== (typeof adapter.steer === "function"))
      refuseConnections(
        `provider ${id} declares steer without a steer channel`
      );
  }
  const readiness = async (db: Database) => {
    const saved = await readProviderReadiness(db);
    return (id: string): ProviderReadiness => {
      const last = saved.get(id);
      return {
        status: last?.status ?? "unknown",
        reason: last ? last.reason : "not_checked",
        checkedAt: last?.checkedAt ?? null,
        checking: checking(id),
      };
    };
  };
  const modelsFor = (choices: readonly ProviderChoice[]) =>
    Promise.all(
      [...new Set(choices.map((c) => c.provider))].flatMap((id) => {
        const connection = byId.get(id);
        return connection
          ? [
              connection.openModels
                ? Promise.resolve({ id, list: { kind: "open" as const } })
                : listModels(connection, { fresh: true }).then((list) => ({
                    id,
                    list,
                  })),
            ]
          : [];
      })
    );
  return {
    adapters: new Map(connections.map((c) => [c.id, c.adapter])),
    has: (id) => byId.has(id),
    checkChoice: async (choice) =>
      checkProviderChoices(await modelsFor([choice]), [choice]),
    modelsFor,
    steerable: (id) => byId.get(id)?.adapter.capabilities.steer ?? false,
    async catalog(db) {
      const { workerDefault } = await readProviderDefaults(db);
      const readinessOf = await readiness(db);
      return {
        workerDefault,
        providers: await Promise.all(
          connections.map(async (c) => {
            const { status, reason } = readinessOf(c.id);
            return {
              id: c.id,
              label: c.label,
              models: shownModels(await listModels(c)),
              readiness: { status, reason },
            };
          })
        ),
      };
    },
    async settings(db) {
      const defaults = await readProviderDefaults(db);
      const limitOf = await readProviderLimits(db);
      const readinessOf = await readiness(db);
      return {
        ...defaults,
        providers: await Promise.all(
          connections.map(async (c) => ({
            id: c.id,
            label: c.label,
            models: shownModels(await listModels(c)),
            maxConcurrentRuns: limitOf(c.id),
            capabilities: providerCapabilitiesSchema.parse(
              c.adapter.capabilities
            ),
            readiness: readinessOf(c.id),
            loginCommand: c.adapter.loginCommand,
          }))
        ),
        cleanup: cleanupList.notices(),
      };
    },
  };
}
