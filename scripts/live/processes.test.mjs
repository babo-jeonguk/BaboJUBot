import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { failureCode } from "@babojubot/contracts";
import { realClock, reportAfter } from "@babojubot/process";
import { ownedTest } from "@babojubot/process/owned-test";
import {
  awaitedLater,
  processAlive,
  ProcessCheckFailure,
} from "@babojubot/process/test-cleanup";
import { manualClock, probeEnvironment } from "@babojubot/process/test-support";
import {
  commandEndWaitMs,
  endCommands,
  lookEvidence,
  lookOnce,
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

/** 프로세스 확인 실패는 그 구조(detail)와 원인 code로, 다른 실패는 그대로 둔다(비교에서 드러난다). */
const checked = (failure) =>
  failure instanceof ProcessCheckFailure
    ? { detail: failure.detail, cause: failureCode(failure.cause) }
    : failure;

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
    // 끈 것은 상한 안에 끝남으로 빠지고(그 끝을 단계로 기다린다), 끄지 않은 것은 한 번 물어 남은 것으로 나온다.
    assert.deepEqual(
      await owner.step(
        "SCRIPT_COMMANDS_ENDED",
        () =>
          stillRunning(
            [stopped.pid],
            commandEndWaitMs,
            realClock,
            processAlive
          ),
        { cap: reportAfter(commandEndWaitMs) }
      ),
      { ended: [stopped.pid], left: [], checkFailures: [] }
    );
    assert.deepEqual(
      await stillRunning([alive.pid], 0, realClock, processAlive),
      {
        ended: [],
        left: [alive.pid],
        checkFailures: [],
      }
    );
  }
);

// 신호를 보내지 않는 조회(signal 0)가 EPERM으로 거절될 때만 pid 1에 실제 신호를 보낸다. CI는 BABOJUBOT_REQUIRE_PERMISSION_DENIAL=1로
// 건너뛰지 않고, 그 밖의 조회 결과(신호를 받을 수 있음, 다른 실패)는 신호를 보내기 전에 원인과 함께 실패한다.
const pid1Refuses = probeEnvironment({
  variable: "BABOJUBOT_REQUIRE_PERMISSION_DENIAL",
  what: "이 사용자의 신호를 거절하는 pid 1",
  unsupported:
    process.platform === "win32"
      ? "Windows의 pid 1은 다른 사용자의 프로세스가 아니다"
      : undefined,
  probe: () => {
    try {
      return {
        missing: processAlive(1)
          ? "pid 1이 이 사용자의 신호를 받는다"
          : "pid 1이 없다",
      };
    } catch (failure) {
      if (failure instanceof ProcessCheckFailure)
        switch (failure.detail.code) {
          case "ALIVE_UNKNOWN":
            if (failureCode(failure.cause) === "EPERM") return { value: true };
            break;
          case "SIGNAL_FAILED":
          case "STAT_UNREADABLE":
          case "NOT_ENDED":
          case "START_UNREADABLE":
          case "NOT_RUNNING":
            break;
        }
      return { missing: "pid 1 조회가 예상 밖으로 실패했다", cause: failure };
    }
  },
});
const notOwnerOfPid1 = pid1Refuses
  ? false
  : "pid 1 does not refuse this user's signals";
/** pid 상한(Linux 2^22, macOS 99999)보다 커서 어떤 프로세스도 갖지 못하는 번호: 실제 kill이 ESRCH로 답한다. */
const noSuchPid = 2 ** 31 - 1;

ownedTest(
  "a process whose check failed keeps its failure while the others are still checked",
  "quick",
  async (owner) => {
    const stopped = await idleChild(owner);
    stopped.kill("SIGKILL");
    // 끈 자식은 거두어지기 전까지 있는 것으로 답해 보통 두 번 이상 묻는다: 조회가 실패한 번호는 그 사이에 다시 묻지 않는다.
    const { ended, left, checkFailures } = await owner.step(
      "SCRIPT_COMMANDS_ENDED",
      () =>
        stillRunning(
          [1, stopped.pid],
          commandEndWaitMs,
          realClock,
          processAlive
        ),
      { cap: reportAfter(commandEndWaitMs) }
    );
    assert.deepEqual(
      { ended, left, checkFailures: checkFailures.map(checked) },
      {
        ended: [stopped.pid],
        left: [],
        checkFailures: [
          { detail: { code: "ALIVE_UNKNOWN", pid: 1 }, cause: "EPERM" },
        ],
      }
    );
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
      () => endCommands([noSuchPid, 1, running], realClock),
      { cap: reportAfter(commandEndWaitMs) }
    );
    assert.deepEqual(
      {
        gone: ends.gone,
        signalFailures: ends.signalFailures.map(checked),
        ended: ends.ended,
        left: ends.left,
        checkFailures: ends.checkFailures,
      },
      {
        gone: [noSuchPid],
        signalFailures: [
          {
            detail: { code: "SIGNAL_FAILED", pid: 1, signal: "SIGKILL" },
            cause: "EPERM",
          },
        ],
        ended: [running],
        left: [],
        checkFailures: [],
      }
    );
  },
  { skip: notOwnerOfPid1 }
);

ownedTest(
  "a process still alive at the limit is left after the clock reaches it",
  "quick",
  async (owner) => {
    const clock = manualClock();
    const running = awaitedLater(
      stillRunning([process.pid], 60_000, clock, processAlive)
    );
    await owner.wait(
      owner.observe(clock.whenScheduled(60_000), "the end limit timer"),
      "FAKE_TIMER_SET"
    );
    clock.advance(60_000);
    assert.deepEqual(await running, {
      ended: [],
      left: [process.pid],
      checkFailures: [],
    });
  }
);

ownedTest(
  "a process that ends at the limit is reported ended after one final check",
  "quick",
  async (owner) => {
    const clock = manualClock();
    let alive = true;
    const running = awaitedLater(
      stillRunning([process.pid], 300, clock, () => alive)
    );
    await owner.wait(
      owner.observe(clock.whenScheduled(100), "the poll interval timer"),
      "FAKE_TIMER_SET"
    );
    alive = false;
    clock.advance(300);
    assert.deepEqual(await running, {
      ended: [process.pid],
      left: [],
      checkFailures: [],
    });
  }
);

test("one look sorts each process into ended, still there or not confirmed, without asking again", async () => {
  const unknown = new ProcessCheckFailure({ code: "ALIVE_UNKNOWN", pid: 3 });
  const asked = [];
  const look = await lookOnce([1, 2, 3], (pid) => {
    asked.push(pid);
    if (pid === 3) throw unknown;
    return pid === 1;
  });
  assert.deepEqual(look, {
    ended: [2],
    left: [1],
    unconfirmed: [3],
    checkFailures: [unknown],
  });
  assert.deepEqual(asked, [1, 2, 3]);
});

test("the evidence of one look keeps what is still there apart from what it could not confirm, with each failure's code", () => {
  const denied = Object.assign(new Error("operation not permitted"), {
    code: "EPERM",
  });
  const unknown = new ProcessCheckFailure(
    { code: "ALIVE_UNKNOWN", pid: 3 },
    { cause: denied }
  );
  assert.deepEqual(
    lookEvidence({
      left: [1],
      unconfirmed: [3],
      checkFailures: [unknown],
    }),
    {
      left: 1,
      unconfirmed: 1,
      checkFailures: [{ code: "ALIVE_UNKNOWN", cause: "EPERM" }],
    }
  );
});
