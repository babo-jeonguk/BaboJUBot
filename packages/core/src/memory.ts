import type { MemoryEntry, MemoryScope, NewEvent } from "@babojubot/contracts";

/** {@link memoryScopeOf}로만 만든다: 실행 시도 신원이 아닌 입력으로 다른 조직·에이전트를 고르지 못하게 한다. */
export type MemoryScopeKey = {
  organizationId: string;
  scope: MemoryScope;
  agentId: string | null;
};

export type MemorySource = { agentId: string; runId: string };

export type MemoryQuery = { text: string; limit: number };

export type MemoryPort = {
  write(
    scope: MemoryScopeKey,
    entry: { content: string },
    source: MemorySource
  ): Promise<MemoryEntry>;
  recall(scope: MemoryScopeKey, query: MemoryQuery): Promise<MemoryEntry[]>;
};

export const memoryScopeOf = (
  run: { organizationId: string; agentId: string },
  scope: MemoryScope
): MemoryScopeKey => ({
  organizationId: run.organizationId,
  scope,
  agentId: scope === "agent" ? run.agentId : null,
});

export const memorySourceOf = (run: {
  id: string;
  agentId: string;
}): MemorySource => ({ agentId: run.agentId, runId: run.id });

export const memoryWrittenEvent = (entry: MemoryEntry): NewEvent => ({
  organizationId: entry.organizationId,
  type: "memory.written",
  payload: {
    runId: entry.source.runId,
    agentId: entry.source.agentId,
    memoryId: entry.id,
    scope: entry.scope,
  },
});
