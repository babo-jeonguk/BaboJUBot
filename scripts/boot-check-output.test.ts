import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BootCheckFailure,
  render,
  type BootCheckResult,
} from "./boot-check-output.ts";

const step = "first start";

const lines: {
  [code in BootCheckResult["code"]]: {
    result: Extract<BootCheckResult, { code: code }>;
    text: string;
  };
} = {
  SERVER_READY: {
    result: { code: "SERVER_READY", step, platform: "linux", fields: 3 },
    text: "first start: server ready on linux: 3 overview fields",
  },
  CLEAN_START: {
    result: { code: "CLEAN_START", step },
    text: "first start: Postgres started from a normal stop",
  },
  CLOSED_NORMALLY: {
    result: { code: "CLOSED_NORMALLY" },
    text: "embedded Postgres stopped normally on close",
  },
  BAD_PORT: {
    result: { code: "BAD_PORT", name: "BOOT_CHECK_PORT", value: "x" },
    text: 'BOOT_CHECK_PORT must be a whole number from 0 to 65535, got "x"',
  },
  BAD_TIMEOUT: {
    result: { code: "BAD_TIMEOUT", name: "BOOT_CHECK_TIMEOUT_MS", value: "x" },
    text: 'BOOT_CHECK_TIMEOUT_MS must be a whole number of milliseconds from 1 to 2147483647, got "x"',
  },
  STEP_STOPPED: {
    result: { code: "STEP_STOPPED", step, stop: { code: "DEADLINE", ms: 1 } },
    text: "first start: boot check did not finish in 0.001s",
  },
  STOPPED: {
    result: { code: "STOPPED", stop: { code: "SIGNAL", signal: "SIGTERM" } },
    text: "stopped by SIGTERM",
  },
  SERVER_NOT_STARTED: {
    result: { code: "SERVER_NOT_STARTED", step },
    text: "first start: could not start the server",
  },
  SERVER_EXITED_BEFORE_READY: {
    result: { code: "SERVER_EXITED_BEFORE_READY", step },
    text: "first start: server exited before it was ready",
  },
  SERVER_EXITED_BEFORE_OVERVIEW: {
    result: { code: "SERVER_EXITED_BEFORE_OVERVIEW", step },
    text: "first start: server exited before /api/overview answered",
  },
  OVERVIEW_NOT_JSON: {
    result: { code: "OVERVIEW_NOT_JSON", step },
    text: "first start: /api/overview answered a body that is not JSON",
  },
  OVERVIEW_CONTRACT: {
    result: { code: "OVERVIEW_CONTRACT", step },
    text: "first start: /api/overview answered a body that breaks the overview contract",
  },
  SERVER_NOT_KILLED: {
    result: { code: "SERVER_NOT_KILLED", step, ms: 10 },
    text: "first start: the killed server did not exit within 10ms",
  },
  POSTGRES_NOT_LEFT: {
    result: { code: "POSTGRES_NOT_LEFT" },
    text: "the embedded Postgres did not outlive the killed server",
  },
  NOT_CLEAN_START: {
    result: { code: "NOT_CLEAN_START", step },
    text: "first start: Postgres did not start from a normal stop",
  },
  NO_POSTGRES_PORT: {
    result: { code: "NO_POSTGRES_PORT" },
    text: "could not read the embedded Postgres port from postmaster.pid",
  },
  STILL_RUNNING_AFTER_CLOSE: {
    result: { code: "STILL_RUNNING_AFTER_CLOSE" },
    text: "the embedded Postgres was still running after close",
  },
  POSTGRES_NOT_STOPPED: {
    result: { code: "POSTGRES_NOT_STOPPED", ms: 10 },
    text: "leftover embedded Postgres did not stop in 10ms",
  },
  STEP_FAILED: {
    result: { code: "STEP_FAILED", step },
    text: "first start: failed with an unexpected error (details on stderr)",
  },
  FOLDER_LEFT: {
    result: { code: "FOLDER_LEFT", folder: "/tmp/babojubot-boot-a" },
    text: "left the boot check folder for inspection: /tmp/babojubot-boot-a",
  },
  TREE_MAY_REMAIN: {
    result: { code: "TREE_MAY_REMAIN" },
    text: "a server tree could not be confirmed stopped and may remain",
  },
  GRACE_EXPIRED: {
    result: { code: "GRACE_EXPIRED", ms: 150_000 },
    text: "the boot check did not stop within 150s of the stop request",
  },
};

test("renders each boot check result code as its own line", () => {
  const entries = Object.values(lines);
  for (const { result, text } of entries)
    assert.equal(render([result]), `${text}\n`, result.code);
  const texts = entries.map(({ text }) => text);
  assert.equal(new Set(texts).size, texts.length);

  assert.equal(render([]), "");
  assert.equal(
    render([lines.CLEAN_START.result, lines.CLOSED_NORMALLY.result]),
    `${lines.CLEAN_START.text}\n${lines.CLOSED_NORMALLY.text}\n`
  );

  const failure = new BootCheckFailure(lines.STEP_FAILED.result, "detail");
  assert.equal(failure.name, "BootCheckFailure");
  assert.equal(failure.code, lines.STEP_FAILED.result.code);
  assert.equal(failure.message, lines.STEP_FAILED.text);
  assert.deepEqual(failure.result, lines.STEP_FAILED.result);
  assert.equal(failure.detail, "detail");
});
