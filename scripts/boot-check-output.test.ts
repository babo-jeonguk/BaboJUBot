import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BootCheckFailure,
  noteOf,
  render,
  serverStartFailed,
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
  STARTED_AFTER_KILL: {
    result: { code: "STARTED_AFTER_KILL", step },
    text: "first start: Postgres started after a killed server",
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
    result: {
      code: "SERVER_NOT_STARTED",
      step,
      start: { code: "NOT_STARTED", errno: "ENOENT" },
    },
    text: "first start: could not start the server",
  },
  SERVER_START_UNKNOWN: {
    result: {
      code: "SERVER_START_UNKNOWN",
      step,
      start: { code: "SUPERVISOR_ENDED" },
    },
    text: "first start: it is not known whether the server started",
  },
  SERVER_START_UNREPORTED: {
    result: { code: "SERVER_START_UNREPORTED", step, ms: 10 },
    text: "first start: the server tree did not report its start within 10 ms",
  },
  SERVER_EXITED_BEFORE_READY: {
    result: {
      code: "SERVER_EXITED_BEFORE_READY",
      step,
      exitCode: 0,
      signal: "SIGKILL",
      output: "closed",
    },
    text: "first start: server exited before it was ready",
  },
  SERVER_EXITED_BEFORE_OVERVIEW: {
    result: {
      code: "SERVER_EXITED_BEFORE_OVERVIEW",
      step,
      exitCode: 1,
      signal: null,
      output: "open",
    },
    text: "first start: server exited before /api/overview answered",
  },
  OVERVIEW_FAILED: {
    result: { code: "OVERVIEW_FAILED", step, status: 500 },
    text: "first start: /api/overview answered HTTP 500",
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
  POSTGRES_OUTLIVED_SERVER: {
    result: { code: "POSTGRES_OUTLIVED_SERVER", ms: 10, seen: "held" },
    text: "the folder of the embedded Postgres was still held 10ms after its server was killed",
  },
  NOT_CLEAN_START: {
    result: { code: "NOT_CLEAN_START", step },
    text: "first start: Postgres did not start from a normal stop",
  },
  RUNNING_NOT_SEEN: {
    result: { code: "RUNNING_NOT_SEEN" },
    text: "the running embedded Postgres was not seen to hold its folder",
  },
  STILL_RUNNING_AFTER_CLOSE: {
    result: { code: "STILL_RUNNING_AFTER_CLOSE", seen: "held" },
    text: "the folder of the embedded Postgres was still held after close",
  },
  NOT_CLOSED_NORMALLY: {
    result: { code: "NOT_CLOSED_NORMALLY" },
    text: "the embedded Postgres did not shut down normally on close",
  },
  POSTGRES_NOT_STOPPED: {
    result: { code: "POSTGRES_NOT_STOPPED", ms: 10, seen: "held" },
    text: "the folder of the embedded Postgres was still held 10ms after its servers were stopped",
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

  const failure = new BootCheckFailure(lines.STEP_FAILED.result, {
    detail: "detail",
  });
  assert.equal(failure.name, "BootCheckFailure");
  assert.equal(failure.code, lines.STEP_FAILED.result.code);
  assert.equal(failure.message, lines.STEP_FAILED.text);
  assert.deepEqual(failure.result, lines.STEP_FAILED.result);
  assert.equal(failure.detail, "detail");
  assert.equal(Object.hasOwn(failure, "cause"), false);
});

test("says that the folder was held only when it was seen to be", () => {
  const unconfirmed = {
    "no-evidence": "there is nothing to see it by",
    unreadable: "it could not be looked at",
  };
  for (const seen of ["no-evidence", "unreadable"] as const) {
    const why = `whether the folder of the embedded Postgres was let go could not be confirmed (${unconfirmed[seen]})`;
    assert.equal(
      render([
        { code: "POSTGRES_OUTLIVED_SERVER", ms: 10, seen },
        { code: "STILL_RUNNING_AFTER_CLOSE", seen },
        { code: "POSTGRES_NOT_STOPPED", ms: 10, seen },
      ]),
      `${why} after its server was killed\n${why} after close\n${why} after its servers were stopped\n`
    );
  }
});

test("renders a failure's diagnosis with its cause first", () => {
  const boom = new Error("boom");
  const table = [
    [undefined, undefined],
    [{ detail: "tail" }, "tail"],
    [{ cause: boom }, "boom"],
    [{ cause: new Error("boom"), detail: "tail" }, "boom\ntail"],
    [{ cause: "plain" }, "plain"],
  ] as const;
  for (const [diagnosis, note] of table) {
    const failure =
      diagnosis === undefined
        ? new BootCheckFailure(lines.STEP_FAILED.result)
        : new BootCheckFailure(lines.STEP_FAILED.result, diagnosis);
    assert.equal(noteOf(failure), note);
    if (diagnosis !== undefined && "cause" in diagnosis)
      assert.equal(failure.cause, diagnosis.cause);
  }
});

test("builds a server that did not start from the launch result", () => {
  const error = Object.assign(new Error("spawn node ENOENT"), {
    code: "ENOENT",
  });
  const started = {
    kind: "not-started" as const,
    reason: "spawn node ENOENT",
    error,
    failure: { code: "NOT_STARTED" as const, errno: "ENOENT" as const },
  };
  const failure = serverStartFailed("first start", started, "out");
  assert.equal(failure.name, "BootCheckFailure");
  assert.equal(failure.code, "SERVER_NOT_STARTED");
  assert.deepEqual(failure.result, {
    code: "SERVER_NOT_STARTED",
    step: "first start",
    start: started.failure,
  });
  assert.equal(failure.cause, error);
  assert.equal(failure.detail, "out");
  assert.equal(noteOf(failure), "spawn node ENOENT\nout");

  const ended = serverStartFailed(
    "first start",
    {
      kind: "start-unknown",
      reason: "the supervisor ended without a report",
      failure: { code: "SUPERVISOR_ENDED" },
    },
    "out"
  );
  assert.equal(ended.name, "BootCheckFailure");
  assert.equal(ended.code, "SERVER_START_UNKNOWN");
  assert.deepEqual(ended.result, {
    code: "SERVER_START_UNKNOWN",
    step: "first start",
    start: { code: "SUPERVISOR_ENDED" },
  });
  assert.equal(Object.hasOwn(ended, "cause"), false);
  assert.equal(ended.detail, "the supervisor ended without a report\nout");
  assert.equal(noteOf(ended), "the supervisor ended without a report\nout");
});
