import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { ownedTest } from "@babojubot/process/owned-test";
import { outerMarginMs } from "@babojubot/process/test-support";
import {
  commandEndWaitMs,
  endCommands,
  matchingPids,
  pidsFromPgrep,
  stillRunning,
} from "./processes.mjs";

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

/** 끄지 않으면 끝나지 않는 자식. 소유자가 놓고, 번호가 있을 때만 돌려준다. */
const idleChild = (owner) => {
  const child = owner.ownChild(() =>
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    })
  );
  return owner
    .wait(owner.observe(child, "spawn"), "SCRIPT_CHILD_SPAWN")
    .then(() => {
      if (child.pid === undefined) throw new Error("the child has no pid");
      return child;
    });
};

ownedTest(
  "a stopped process is no longer running, and one left alive is named",
  "quick",
  async (owner) => {
    const stopped = await idleChild(owner);
    const alive = await idleChild(owner);
    stopped.kill("SIGKILL");
    // 끝난 것은 상한 안에서 빠지고, 끄지 않은 것은 상한(0.5초)이 지나도 남은 것으로 나온다.
    assert.deepEqual(await stillRunning([stopped.pid, alive.pid], 500), {
      ended: [stopped.pid],
      left: [alive.pid],
      checkFailures: [],
    });
  }
);

// pid 1은 root 소유라 root가 아닌 POSIX 사용자의 신호·조회에 EPERM으로 답한다. root면 신호가 실제 init에 가므로 돌리지 않는다.
const notOwnerOfPid1 =
  process.platform === "win32"
    ? "pid 1 is not a root-owned process on Windows"
    : process.getuid?.() === 0
      ? "root may signal pid 1"
      : false;
/** pid 상한(Linux 2^22, macOS 99999)보다 커서 어떤 프로세스도 갖지 못하는 번호: 실제 kill이 ESRCH로 답한다. */
const noSuchPid = 2 ** 31 - 1;

ownedTest(
  "a process whose check failed keeps its failure while the others are still checked",
  "quick",
  async (owner) => {
    const alive = await idleChild(owner);
    const { ended, left, checkFailures } = await stillRunning(
      [1, alive.pid],
      0
    );
    assert.deepEqual(
      { ended, left, checks: checkFailures.map((failure) => failure.detail) },
      {
        ended: [],
        left: [alive.pid],
        checks: [{ code: "ALIVE_UNKNOWN", pid: 1 }],
      }
    );
    assert.equal(checkFailures[0].cause.code, "EPERM");
  },
  { skip: notOwnerOfPid1 }
);

ownedTest(
  "ending commands confirms the end only of the commands it signalled",
  "quick",
  async (owner) => {
    const { pid: running } = await idleChild(owner);
    const ends = await owner.step(
      "SCRIPT_COMMANDS_ENDED",
      () => endCommands([noSuchPid, 1, running]),
      { cap: commandEndWaitMs + outerMarginMs }
    );
    assert.deepEqual(
      {
        gone: ends.gone,
        signals: ends.signalFailures.map((failure) => failure.detail),
        ended: ends.ended,
        left: ends.left,
        checkFailures: ends.checkFailures,
      },
      {
        gone: [noSuchPid],
        signals: [{ code: "SIGNAL_FAILED", pid: 1, signal: "SIGKILL" }],
        ended: [running],
        left: [],
        checkFailures: [],
      }
    );
    assert.equal(ends.signalFailures[0].cause.code, "EPERM");
  },
  { skip: notOwnerOfPid1 }
);
