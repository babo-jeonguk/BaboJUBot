// Adapted from paperclipai/paperclip at 69fc32981b719c68e834605ec02cb2ecdc21d79b,
// packages/db/src/migration-snapshot-drift.test.ts (MIT, see THIRD_PARTY_NOTICES.md).

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { present } from "@babojubot/contracts/testing";
import {
  isJsonObject,
  isObjectOf,
  isText,
  readJson,
} from "@babojubot/process/test-support";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import { describe, expect, it } from "vitest";
import * as schema from "./schema.ts";

// The newest snapshot is the state `drizzle-kit generate` diffs the schema against. When it drifts from the
// schema, the next generated migration silently carries the drift.

const metaFolder = fileURLToPath(
  new URL("../migrations/meta", import.meta.url)
);

// drizzle-kit checks the rest itself: `generateMigration` rejects a snapshot its own schema cannot parse.
const isSnapshot = isObjectOf({
  id: isText,
  version: isText,
  dialect: isText,
  tables: isJsonObject,
});

async function readNewestSnapshot() {
  // SQL-only migrations can advance the journal without changing the schema snapshot.
  const file = present(
    (await readdir(metaFolder))
      .filter((name) => /^\d+_snapshot\.json$/.test(name))
      .sort()
      .at(-1),
    "the newest schema snapshot"
  );
  const source = path.join(metaFolder, file);
  return {
    file,
    snapshot: readJson(await readFile(source, "utf8"), isSnapshot, source),
  };
}

describe("migration snapshot drift", () => {
  it("keeps the newest snapshot in sync with the drizzle schema", async () => {
    const { file, snapshot } = await readNewestSnapshot();
    // A rename makes drizzle-kit ask a question, which rejects without a terminal. Comparing that error too
    // keeps the guidance in the failure.
    const difference = await generateMigration(
      snapshot,
      generateDrizzleJson(schema, snapshot.id)
    ).catch((error: unknown) => error);
    expect(
      difference,
      `${file} no longer matches src/schema.ts. Run \`pnpm --filter @babojubot/db run generate\` in a terminal and commit the migration it emits; do not hand-edit the snapshot.`
    ).toEqual([]);
  });
});
