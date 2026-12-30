import { realClock } from "./clock.ts";
import { present } from "@babojubot/contracts/testing";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { leaseVariable } from "./lease.ts";
import { acquireLifelines } from "./lifeline-support.ts";
import { lineMatching, OutputLines } from "./ready-line-support.ts";
import { failureOf } from "./failure-of-support.ts";
import { TreeStopFailure } from "./supervised.ts";
import { cleanThroughSupervisor } from "./supervisor.ts";
import { commandFailure, probeEnvironment } from "./test-support.ts";
import { testFolders } from "./test-folders.ts";
import { stageTierMs } from "./test-tiers.ts";
import { needs } from "./vitest-needs-support.ts";
import { processStartTicks } from "./proc-stat-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 실행기가 표식 정리를 답할 때까지. */
    LEASE_HIDDEN_CLEAN: Record<string, never>;
    /** 좀비를 낳은 프로그램이 첫 줄을 낼 때까지. */
    LEASE_HIDDEN_FIRST_LINE: Record<string, never>;
  }
}

// 환경을 읽을 수 없게 막은 프로그램(PR_SET_DUMPABLE 0)이 실행 시도 뒤 같은 cgroup에 생긴 같은 사용자의 산 프로그램이면 실행기는 신호하지 않고 "확인하지 못함"으로 답한다.
// 이 시험이 띄운 프로그램은 같은 시각의 다른 시험 실행 시도에도 그렇게 보이므로 이 파일은 따로 돈다.
const owner = testFolders({ tier: "process" });

/** 어느 OS도 내주지 않는 큰 번호라, 기록된 실행기는 이미 없다. */
const goneFrom = (start: string) => ({ pid: 2 ** 31 - 2, start });

const startOf = (pid: number) =>
  present(processStartTicks(pid), `the start of process ${pid}`);

/** 환경을 숨긴 뒤에 연결을 쥔다. 그래서 연결이 왔으면 이미 숨겼다. */
async function hidden(lease: string, launcher: readonly string[] = []) {
  const lifelines = await acquireLifelines(owner);
  const program = `import ctypes; ctypes.CDLL(None).prctl(4, 0, 0, 0, 0)\n${lifelines.holdInPython("hidden")}`;
  const [command = "python3", ...args] = [
    ...launcher,
    "python3",
    "-c",
    program,
  ];
  const child = owner.ownChild(() =>
    spawn(command, args, {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, [leaseVariable]: lease },
    })
  );
  await lifelines.connected("hidden");
  const pid = present(child.pid, "the hidden program's process number");
  return { pid, answers: () => lifelines.answers("hidden") };
}
// 다른 cgroup에 띄울 수 있는가(systemd 사용자 관리자가 있는 Linux). 로컬에서 없으면 그 시험만 건너뛴다. Linux CI는
// BABOJUBOT_REQUIRE_SYSTEMD_SCOPE=1로 필수로 정하며, 그때 띄울 수 없으면 원인과 함께 실패한다.
const scopes = probeEnvironment({
  need: "systemd-scope",
  probe: () => {
    const missing = commandFailure(
      "systemd-run",
      ["--user", "--scope", "--quiet", "true"],
      stageTierMs.step
    );
    return missing === undefined ? { value: true } : { missing };
  },
});

describe("programs that hide their environment", needs("procfs"), () => {
  it("are unverified only when they started during the run", async () => {
    const lease = randomUUID();
    const { pid, answers } = await hidden(lease);
    const started = startOf(pid);
    const refused = await owner.rejection(
      owner.acquire(
        () =>
          cleanThroughSupervisor({
            lease,
            recorded: goneFrom(String(started)),
            clock: realClock,
          }),
        "ends by itself",
        "the marker cleanup"
      ),
      "LEASE_HIDDEN_CLEAN"
    );
    // 같은 사용자의 다른 프로그램도 함께 확인되지 못할 수 있다. 아래 정리는 이 프로그램이 시작한 틱만 빼므로, 그 성공이 이 프로그램이 그 까닭임을 보인다.
    expect(refused).toEqual(
      failureOf(TreeStopFailure, {
        code: "TREE_LEFT",
        leftReason: "UNCHECKED",
        unchecked: expect.toSatisfy((count: number) => count >= 1),
      })
    );
    await answers();
    // 실행 시도보다 먼저 있던 프로그램은 그 자손일 수 없다.
    await owner.step("LEASE_HIDDEN_CLEAN", () =>
      cleanThroughSupervisor({
        lease,
        recorded: goneFrom(String(started + 1)),
        clock: realClock,
      })
    );
    await answers();
  });

  // 실행 시도의 자손은 실행기의 cgroup을 물려받는다. 다른 cgroup(데스크톱 앱·systemd 서비스)의 프로그램은 우리 것이 아니다.
  it(
    "are not ours when they run in another cgroup",
    needs(scopes),
    async () => {
      const lease = randomUUID();
      const since = String(startOf(process.pid));
      const { answers } = await hidden(lease, [
        "systemd-run",
        "--user",
        "--scope",
        "--quiet",
      ]);
      await owner.step("LEASE_HIDDEN_CLEAN", () =>
        cleanThroughSupervisor({
          lease,
          recorded: goneFrom(since),
          clock: realClock,
        })
      );
      await answers();
    }
  );

  // 끝났지만 거두어지지 않은 프로그램(좀비)은 산 것이 아니다. 확인하지 못한 것으로 세지 않는다.
  it("do not count a zombie as unverified", async () => {
    const since = String(startOf(process.pid));
    const parent = owner.ownChild(() =>
      spawn(
        "python3",
        [
          "-c",
          'import os, time\npid = os.fork()\nif pid == 0: os._exit(0)\nos.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT)\nprint("ready", flush=True)\ntime.sleep(60)',
        ],
        { detached: true, stdio: ["ignore", "pipe", "ignore"] }
      )
    );
    const lines = new OutputLines(parent);
    // 부모는 자식이 끝난 것을 거두지 않고 본 뒤에 알린다.
    await owner.wait(
      owner.observe(lines, "line", { until: lineMatching("ready") }),
      "LEASE_HIDDEN_FIRST_LINE",
      { unless: owner.observe(lines, "end") }
    );
    await owner.step("LEASE_HIDDEN_CLEAN", () =>
      cleanThroughSupervisor({
        lease: randomUUID(),
        recorded: goneFrom(since),
        clock: realClock,
      })
    );
  });
});
