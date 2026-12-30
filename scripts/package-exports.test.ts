import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mock, test } from "node:test";
import { ownedTest } from "@babojubot/process/owned-test";
import {
  EntriesUnresolved,
  readAnswers,
  resolvePackageEntries,
  workspaceResolver,
} from "./package-exports.ts";

function refusalOf(read: () => unknown): EntriesUnresolved {
  try {
    read();
  } catch (error) {
    if (error instanceof EntriesUnresolved) return error;
    throw error;
  }
  return assert.fail("the entries were resolved");
}

ownedTest(
  "keeps why the resolver could not run as the cause",
  "quick",
  async (owner) => {
    const made = await owner.within(
      owner.make("babojubot-package-exports-"),
      "SCRIPT_TEST_FOLDER"
    );
    const folder = path.join(made, "missing");
    const refused = refusalOf(() => resolvePackageEntries(folder, "x", ["."]));
    assert.equal(refused.name, "EntriesUnresolved");
    assert.equal(refused.code, "RESOLVER_FAILED");
    assert.equal(refused.detail.code, "RESOLVER_FAILED");
    const { cause } = refused;
    assert.ok(cause instanceof Error && "code" in cause);
    assert.equal(cause.code, "ENOENT");
  }
);

ownedTest(
  "asks for the plain entries of a package together with the first entry that is needed",
  "quick",
  async (owner) => {
    const root = await owner.within(
      owner.make("babojubot-package-exports-"),
      "SCRIPT_TEST_FOLDER"
    );
    for (const name of ["used", "unused"])
      fs.mkdirSync(path.join(root, "packages", name), { recursive: true });
    fs.writeFileSync(
      path.join(root, "packages/used/package.json"),
      JSON.stringify({
        name: "@sample/used",
        exports: {
          ".": "./index.ts",
          "./shut": null,
          "./other": "./other.ts",
          "./each/*": "./each/*.ts",
        },
      })
    );
    fs.writeFileSync(
      path.join(root, "packages/unused/package.json"),
      JSON.stringify({ name: "@sample/unused", exports: "./index.ts" })
    );
    const resolveEntries = mock.fn(resolvePackageEntries);
    const resolve = workspaceResolver(
      root,
      ["packages/used/package.json", "packages/unused/package.json"],
      resolveEntries
    );
    const file = (name: string) => ({
      file: path.join(fs.realpathSync(root), "packages/used", name),
    });
    const asked = () =>
      resolveEntries.mock.calls.map(
        ({ arguments: [folder, name, entries] }) => ({
          folder,
          name,
          entries: new Set(entries),
        })
      );
    assert.deepEqual(resolve("@sample/used/other"), file("other.ts"));
    assert.deepEqual(asked(), [
      {
        folder: path.join(root, "packages/used"),
        name: "@sample/used",
        entries: new Set([".", "./shut", "./other"]),
      },
    ]);
    assert.deepEqual(resolve("@sample/used"), file("index.ts"));
    assert.deepEqual(resolve("@sample/used/shut"), {
      refused: "ERR_PACKAGE_PATH_NOT_EXPORTED",
    });
    assert.equal(resolve("elsewhere"), undefined);
    const wildcards = () =>
      asked().flatMap(({ entries }) =>
        [...entries].filter((entry) => entry.startsWith("./each/"))
      );
    assert.deepEqual(wildcards(), []);
    assert.deepEqual(resolve("@sample/used/each/a"), file("each/a.ts"));
    assert.deepEqual(wildcards(), ["./each/a"]);
  }
);

test("refuses an answer that is not one resolution for each entry", () => {
  const answers = {
    "not a list": "{}",
    "too few": "[]",
    "an unknown shape": '[{"other":1}]',
  };
  for (const [what, stdout] of Object.entries(answers)) {
    const refused = refusalOf(() => readAnswers("x", ["."], stdout));
    assert.deepEqual(
      refused.detail,
      { code: "ANSWER_UNREADABLE", name: "x", stdout },
      what
    );
    assert.equal(refused.code, "ANSWER_UNREADABLE", what);
    assert.equal(refused.cause, undefined, what);
  }
  const unread = {
    "not json": SyntaxError,
    '[{"url":"node:fs"}]': TypeError,
    '[{"url":"no url"}]': TypeError,
  };
  for (const [stdout, cause] of Object.entries(unread)) {
    const refused = refusalOf(() => readAnswers("x", ["."], stdout));
    assert.equal(refused.code, "ANSWER_UNREADABLE", stdout);
    assert.deepEqual(
      refused.detail,
      { code: "ANSWER_UNREADABLE", name: "x", stdout },
      stdout
    );
    assert.ok(refused.cause instanceof cause, stdout);
  }
});

test("reads a resolved and a refused entry", () => {
  assert.deepEqual(
    readAnswers(
      "x",
      [".", "./gone"],
      JSON.stringify([
        { url: new URL("./package-exports.ts", import.meta.url).href },
        { refused: "ERR_PACKAGE_PATH_NOT_EXPORTED" },
      ])
    ),
    [
      { file: path.join(import.meta.dirname, "package-exports.ts") },
      { refused: "ERR_PACKAGE_PATH_NOT_EXPORTED" },
    ]
  );
});
