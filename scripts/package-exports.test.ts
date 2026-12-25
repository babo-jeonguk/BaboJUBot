import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { ownedTest } from "@babojubot/process/owned-test";
import {
  EntriesUnresolved,
  readAnswers,
  resolvePackageEntries,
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
    assert.equal(refused.detail.code, "RESOLVER_FAILED");
    const { cause } = refused;
    assert.ok(cause instanceof Error && "code" in cause);
    assert.equal(cause.code, "ENOENT");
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
    assert.equal(refused.cause, undefined, what);
  }
  const broken = refusalOf(() => readAnswers("x", ["."], "not json"));
  assert.deepEqual(broken.detail, {
    code: "ANSWER_UNREADABLE",
    name: "x",
    stdout: "not json",
  });
  assert.ok(broken.cause instanceof SyntaxError);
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
