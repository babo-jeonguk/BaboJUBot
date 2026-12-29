import type { MemoryEntry, WriteMemoryInput } from "@babojubot/contracts";
import {
  memoryScopeOf,
  memorySourceOf,
  memoryWrittenEvent,
  type MemoryPort,
  type MemoryScopeKey,
  type RecordSource,
} from "@babojubot/core";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { Database } from "./client.ts";
import { exactlyOne } from "./exactly-one.ts";
import { insertEvent, type Executor } from "./rows.ts";
import type { ActiveRun } from "./runs.ts";
import { memories } from "./schema.ts";
import { toolWrite, type ToolCall, type ToolWrite } from "./tool-calls.ts";

/** LIKE 패턴을 쓰지 않으므로 `%`·`_`·`\`도 그 글자다. 범위·출처가 같은 조직인지는 복합 FK가 마지막으로 강제한다. */
export function dbMemory(
  db: Executor,
  { newId, now }: RecordSource
): MemoryPort {
  return {
    async write(scope, entry, source) {
      const id = newId();
      const written = await db
        .insert(memories)
        .values({
          id,
          organizationId: scope.organizationId,
          scope: scope.scope,
          agentId: scope.agentId,
          content: entry.content,
          sourceAgentId: source.agentId,
          sourceRunId: source.runId,
          createdAt: now(),
        })
        .returning();
      return toMemoryEntry(
        exactlyOne(written, { operation: "write_memory", entity: "memory", id })
      );
    },
    async recall(scope, { text, limit }) {
      const rows = await db
        .select()
        .from(memories)
        .where(
          and(
            eq(memories.organizationId, scope.organizationId),
            inScope(scope),
            text === ""
              ? undefined
              : sql`strpos(lower(${memories.content}), lower(${text})) > 0`
          )
        )
        .orderBy(desc(memories.seq))
        .limit(limit);
      return rows.map(toMemoryEntry);
    },
  };
}

const inScope = (scope: MemoryScopeKey) =>
  scope.agentId === null
    ? and(eq(memories.scope, "organization"), isNull(memories.agentId))
    : and(eq(memories.scope, "agent"), eq(memories.agentId, scope.agentId));

export async function writeMemory(
  db: Database,
  run: ActiveRun,
  input: WriteMemoryInput,
  options: ToolCall & { source: RecordSource }
): Promise<ToolWrite<MemoryEntry, never>> {
  return toolWrite(db, run, "write_memory", [], options, async (tx, locked) => {
    const entry = await dbMemory(tx, options.source).write(
      memoryScopeOf(locked, input.scope),
      { content: input.content },
      memorySourceOf(locked)
    );
    return {
      kind: "ok",
      value: entry,
      events: [await insertEvent(tx, memoryWrittenEvent(entry))],
    };
  });
}

const toMemoryEntry = (row: typeof memories.$inferSelect): MemoryEntry => ({
  id: row.id,
  organizationId: row.organizationId,
  scope: row.scope,
  agentId: row.agentId,
  content: row.content,
  source: { agentId: row.sourceAgentId, runId: row.sourceRunId },
  createdAt: row.createdAt.toISOString(),
});
