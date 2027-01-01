import { testFolders } from "@babojubot/process/testing";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import { expect, it } from "vitest";
import * as schema from "./schema.ts";
import { acquireTestDatabase, emptyDatabase } from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** Queries against a test database. */
    DATABASE_QUERY: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

const structure = `
  select json_build_array('relation', relkind, relname)::text as line
  from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'v', 'm')
  union all
  select json_build_array('column', c.relname, a.attname, format_type(a.atttypid, a.atttypmod),
    a.attnotnull, a.attidentity, a.attgenerated, pg_get_expr(d.adbin, d.adrelid))::text
  from pg_attribute a
  join pg_class c on c.oid = a.attrelid
  left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
    and a.attnum > 0 and not a.attisdropped
  union all
  select json_build_array('constraint', conrelid::regclass, conname, contype, pg_get_constraintdef(oid))::text
  from pg_constraint where connamespace = 'public'::regnamespace and conrelid <> 0
  union all
  select json_build_array('index', tablename, indexname, indexdef)::text
  from pg_indexes where schemaname = 'public'
  union all
  select json_build_array('sequence', c.relname, format_type(s.seqtypid, null), s.seqstart, s.seqincrement, s.seqmax)::text
  from pg_sequence s join pg_class c on c.oid = s.seqrelid where c.relnamespace = 'public'::regnamespace
  union all
  select json_build_array('enum', t.typname, json_agg(e.enumlabel order by e.enumsortorder))::text
  from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typnamespace = 'public'::regnamespace
  group by t.oid, t.typname
  order by line`;

type Queries = {
  query: (text: string) => Promise<{ rows: { line: string }[] }>;
};

const structureOf = async (queries: Queries) =>
  (await owner.step("DATABASE_QUERY", () => queries.query(structure))).rows.map(
    ({ line }) => line
  );

// The snapshot test compares metadata only, so SQL edited by hand can still build something else.
it("builds from the migrations the same structure the schema declares", async () => {
  const { db } = await acquireTestDatabase(owner);
  const migrated = await structureOf({
    query: (text) => db.execute<{ line: string }>(text),
  });

  const empty = await emptyDatabase(owner);
  const statements = await generateMigration(
    generateDrizzleJson({}),
    generateDrizzleJson(schema)
  );
  await owner.step("DATABASE_QUERY", () => empty.query(statements.join("\n")));
  const declared = await structureOf(empty);

  expect(
    {
      onlyInMigrations: migrated.filter((line) => !declared.includes(line)),
      onlyInSchema: declared.filter((line) => !migrated.includes(line)),
    },
    "packages/db/migrations and src/schema.ts build different databases. Correct the SQL of a migration that is not merged yet, or add a migration that reaches what the schema declares."
  ).toEqual({ onlyInMigrations: [], onlyInSchema: [] });
});
