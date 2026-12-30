import { isDeepStrictEqual } from "node:util";
import { present } from "@babojubot/contracts/testing";
import { sql } from "drizzle-orm";
import type { Database } from "./client.ts";
import { events } from "./schema.ts";

/** 표마다 행의 글(jsonb 표기)과 그 수. */
export type StoredRows = ReadonlyMap<string, ReadonlyMap<string, number>>;

/** 늘어야 하는 행 하나. DB가 정하는 칸은 `generated`에 이름만 적고, 나머지 칸은 모두 `row`와 같아야 한다. */
export type ExpectedRow = {
  table: string;
  row: Record<string, unknown>;
  generated: readonly string[];
};

/** 기대하지 않은 변화. `columns`는 기대한 행에 가장 가까운 행에서 다른 칸의 이름이다. */
export type UnexpectedChange = {
  table: string;
  change: "added" | "removed";
  columns?: string[];
};

type RowChange = { table: string; change: "added" | "removed"; text: string };

type StoredRowsDetail =
  | { code: "NO_TABLES" }
  | {
      code: "DIFFERENT_CHANGES";
      /** 그 사이 한 일. */
      what: string;
      unexpected: UnexpectedChange[];
      /** 늘지 않은 기대한 행의 표. */
      missing: string[];
    };

function storedRowsMessage(detail: StoredRowsDetail) {
  switch (detail.code) {
    case "NO_TABLES":
      return "the database has no tables to compare";
    case "DIFFERENT_CHANGES":
      return `${detail.what}: ${[
        ...detail.unexpected.map(
          ({ table, change, columns }) =>
            `${table}: a row was ${change}${columns ? ` that differs in ${columns.join(", ")}` : ""}`
        ),
        ...detail.missing.map((table) => `${table}: no row was added`),
      ].join("; ")}`;
  }
}

/** 저장이 기대와 다르게 바뀌었다. 행에는 토큰·본문이 있을 수 있어 표와 칸의 이름만 싣는다. */
export class StoredRowsFailure extends Error {
  override readonly name = "StoredRowsFailure";
  readonly code: StoredRowsDetail["code"];
  readonly detail: StoredRowsDetail;
  constructor(detail: StoredRowsDetail) {
    super(storedRowsMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 이 DB의 모든 표의 모든 행. 표 목록은 DB에서 읽고, 문장 하나로 읽어 한 시점이다. */
export async function storedRows(db: Database): Promise<StoredRows> {
  const { rows: found } = await db.execute<{ schema: string; name: string }>(
    sql`select schemaname as schema, tablename as name from pg_tables
        where schemaname not in ('pg_catalog', 'information_schema') order by 1, 2`
  );
  const tables = found.map(({ schema, name }) => ({
    from: sql`${sql.identifier(schema)}.${sql.identifier(name)}`,
    table: schema === "public" ? name : `${schema}.${name}`,
  }));
  if (tables.length === 0) throw new StoredRowsFailure({ code: "NO_TABLES" });
  const { rows } = await db.execute<{ table: string; text: string }>(
    sql.join(
      tables.map(
        ({ from, table }) =>
          sql`select ${table}::text as table, to_jsonb(t)::text as text from ${from} t`
      ),
      sql` union all `
    )
  );
  const stored = new Map(
    tables.map(({ table }) => [table, new Map<string, number>()])
  );
  for (const { table, text } of rows) {
    const counts = present(stored.get(table), `the table ${table}`);
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  return stored;
}

/** 이 DB에 있는 모든 Event의 ID. */
export async function storedEventIds(db: Database): Promise<number[]> {
  const rows = await db.select({ id: events.id }).from(events);
  return rows.map(({ id }) => id).sort((a, b) => a - b);
}

function changesBetween(before: StoredRows, after: StoredRows): RowChange[] {
  const none: ReadonlyMap<string, number> = new Map();
  return [...new Set([...before.keys(), ...after.keys()])].flatMap((table) => {
    const was = before.get(table) ?? none;
    const is = after.get(table) ?? none;
    return [...new Set([...was.keys(), ...is.keys()])].flatMap((text) => {
      const more = (is.get(text) ?? 0) - (was.get(text) ?? 0);
      const change = more > 0 ? ("added" as const) : ("removed" as const);
      return Array.from({ length: Math.abs(more) }, () => ({
        table,
        change,
        text,
      }));
    });
  });
}

function differingColumns({ row, generated }: ExpectedRow, text: string) {
  const expected = new Map(Object.entries(row));
  const parsed: unknown = JSON.parse(text);
  const stored = new Map<string, unknown>(Object.entries(parsed ?? {}));
  return [...new Set([...expected.keys(), ...generated, ...stored.keys()])]
    .filter((column) =>
      generated.includes(column)
        ? !stored.has(column)
        : !expected.has(column) ||
          !stored.has(column) ||
          !isDeepStrictEqual(expected.get(column), stored.get(column))
    )
    .sort();
}

/** `what`을 한 사이 저장이 `added`의 행이 하나씩 는 것 말고는 바뀌지 않았다. */
export function expectStored(
  what: string,
  before: StoredRows,
  after: StoredRows,
  added: readonly ExpectedRow[] = []
): void {
  const missing = [...added];
  const unexpected = changesBetween(before, after).flatMap(
    ({ table, change, text }): UnexpectedChange[] => {
      if (change === "removed") return [{ table, change }];
      const nearest = missing
        .filter((expected) => expected.table === table)
        .map((expected) => ({
          expected,
          columns: differingColumns(expected, text),
        }))
        .sort((a, b) => a.columns.length - b.columns.length)[0];
      if (!nearest) return [{ table, change }];
      if (nearest.columns.length > 0)
        return [{ table, change, columns: nearest.columns }];
      missing.splice(missing.indexOf(nearest.expected), 1);
      return [];
    }
  );
  if (unexpected.length > 0 || missing.length > 0)
    throw new StoredRowsFailure({
      code: "DIFFERENT_CHANGES",
      what,
      unexpected,
      missing: missing.map(({ table }) => table),
    });
}
