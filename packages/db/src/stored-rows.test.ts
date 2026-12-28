import { failureOf, testFolders } from "@babojubot/process/testing";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import {
  acquireTestDatabase,
  expectStored,
  storedRows,
  StoredRowsFailure,
  type ExpectedRow,
  type UnexpectedChange,
} from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 DB에 질의하는 단계. */
    DATABASE_QUERY: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

/** 마이그레이션이 모르는 표 하나와 그 행 둘이 있는 시험 DB. */
async function notes() {
  const { db } = await acquireTestDatabase(owner);
  const run = (statement: ReturnType<typeof sql>) =>
    owner.step("DATABASE_QUERY", () => db.execute(statement));
  await run(
    sql`create table notes (id serial, owner text not null, body text not null)`
  );
  await run(
    sql`insert into notes (owner, body) values ('a', 'first'), ('b', 'second')`
  );
  return {
    run,
    read: () => owner.step("DATABASE_QUERY", () => storedRows(db)),
  };
}

const note = (body: string): ExpectedRow => ({
  table: "notes",
  row: { owner: "a", body },
  generated: ["id"],
});

/** 견주기가 기대와 다르게 본 변화. 글은 이 값에서만 만들어지므로 행의 내용이 없다. */
const differing = (unexpected: UnexpectedChange[], missing: string[] = []) =>
  failureOf(StoredRowsFailure, {
    detail: {
      code: "DIFFERENT_CHANGES",
      what: "a statement",
      unexpected,
      missing,
    },
  });

it("accepts storage that did not change", async () => {
  const { read } = await notes();
  expectStored("nothing", await read(), await read());
});

it("sees a changed value in a table it was never told about, though the number of rows stays the same", async () => {
  const { run, read } = await notes();
  const before = await read();
  await run(sql`update notes set body = 'secret' where owner = 'b'`);
  const after = await read();
  expect(() => expectStored("a statement", before, after)).toThrow(
    differing([
      { table: "notes", change: "removed" },
      { table: "notes", change: "added" },
    ])
  );
});

it("sees a table that appeared with a row in it", async () => {
  const { run, read } = await notes();
  const before = await read();
  await run(sql`create table later as select 1 as n`);
  const after = await read();
  expect(() => expectStored("a statement", before, after)).toThrow(
    differing([{ table: "later", change: "added" }])
  );
});

it("takes each expected row once and names only the columns that differ", async () => {
  const { run, read } = await notes();
  const before = await read();
  await run(sql`insert into notes (owner, body) values ('a', 'secret')`);
  const after = await read();
  expectStored("a statement", before, after, [note("secret")]);
  expect(() =>
    expectStored("a statement", before, after, [note("other")])
  ).toThrow(
    differing(
      [{ table: "notes", change: "added", columns: ["body"] }],
      ["notes"]
    )
  );
  await run(sql`insert into notes (owner, body) values ('a', 'secret')`);
  const twice = await read();
  expect(() =>
    expectStored("a statement", before, twice, [note("secret")])
  ).toThrow(differing([{ table: "notes", change: "added" }]));
});

it("asks every column of an added row to be expected or named as generated", async () => {
  const { run, read } = await notes();
  const before = await read();
  await run(sql`insert into notes (owner, body) values ('a', 'third')`);
  const after = await read();
  expect(() =>
    expectStored("a statement", before, after, [
      { ...note("third"), generated: ["seq"] },
    ])
  ).toThrow(
    differing(
      [{ table: "notes", change: "added", columns: ["id", "seq"] }],
      ["notes"]
    )
  );
});

it("reports an expected row that was not added", async () => {
  const { read } = await notes();
  const before = await read();
  const after = await read();
  expect(() =>
    expectStored("a statement", before, after, [note("third")])
  ).toThrow(differing([], ["notes"]));
});
