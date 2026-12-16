import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { ownedTest } from "@babojubot/process/owned-test";
import { matchingPids, pidsFromPgrep, stillRunning } from "./processes.mjs";

const pattern = "busy\\.mjs [0-9]+ marker$";
const finished = (fields) => ({
  error: undefined,
  status: 0,
  signal: null,
  stdout: "",
  stderr: "",
  ...fields,
});

test("found processes are the pids pgrep printed", () => {
  assert.deepEqual(
    pidsFromPgrep(finished({ stdout: "101\n202\n" }), pattern),
    [101, 202]
  );
});

test("no match (exit 1) is an empty list", () => {
  assert.deepEqual(pidsFromPgrep(finished({ status: 1 }), pattern), []);
});

test("a lookup that fails is an error with its cause, not an empty list", () => {
  assert.throws(
    () =>
      pidsFromPgrep(
        finished({ status: 2, stderr: "pgrep: invalid regex\n" }),
        pattern
      ),
    {
      name: "PgrepFailure",
      detail: { code: "PGREP_FAILED", pattern, status: 2, signal: null },
    }
  );
  assert.throws(
    () => pidsFromPgrep(finished({ status: null, signal: "SIGKILL" }), pattern),
    {
      name: "PgrepFailure",
      detail: {
        code: "PGREP_FAILED",
        pattern,
        status: null,
        signal: "SIGKILL",
      },
    }
  );
  const missing = Object.assign(new Error("spawnSync pgrep ENOENT"), {
    code: "ENOENT",
  });
  assert.throws(
    () => pidsFromPgrep(finished({ error: missing, status: null }), pattern),
    {
      name: "PgrepFailure",
      detail: { code: "PGREP_UNFINISHED", pattern },
      cause: missing,
    }
  );
});

const noPgrep =
  process.platform === "win32" ? "pgrep does not exist on Windows" : false;
const marker = `babojubot-pgrep-${process.pid}-${Date.now()}`;

ownedTest(
  "the real pgrep finds the process whose command line matches",
  "quick",
  async (owner) => {
    const child = owner.ownChild(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", marker], {
        stdio: "ignore",
      })
    );
    await owner.wait(owner.observe(child, "spawn"), "SCRIPT_CHILD_SPAWN");
    assert.deepEqual(matchingPids(`${marker}$`), [child.pid]);
  },
  { skip: noPgrep }
);

test(
  "the real pgrep tells no match apart from a failing lookup",
  { skip: noPgrep },
  () => {
    assert.deepEqual(matchingPids(`${marker}-none$`), []);
    assert.throws(() => matchingPids("["), {
      name: "PgrepFailure",
      code: "PGREP_FAILED",
    });
  }
);

ownedTest(
  "a stopped process is no longer running, and one left alive is named",
  "quick",
  async (owner) => {
    const spawnIdle = () => {
      const child = owner.ownChild(() =>
        spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
          stdio: "ignore",
        })
      );
      return owner
        .wait(owner.observe(child, "spawn"), "SCRIPT_CHILD_SPAWN")
        .then(() => child);
    };
    const stopped = await spawnIdle();
    const alive = await spawnIdle();
    if (stopped.pid === undefined)
      throw new Error("the stopped child has no pid");
    stopped.kill("SIGKILL");
    // 끝난 것은 상한 안에서 빠지고, 끄지 않은 것은 상한(0.5초)이 지나도 남은 것으로 나온다.
    assert.deepEqual(await stillRunning([stopped.pid, alive.pid], 500), [
      alive.pid,
    ]);
  }
);
