import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { leaseVariable, processStartTicks } from "./lease.ts";
import { exited, lineMatching, OutputLines } from "./process-test-support.ts";
import { failureOf } from "./failure-of-support.ts";
import { TreeStopFailure } from "./supervised.ts";
import { cleanThroughSupervisor } from "./supervisor.ts";
import {
  commandFailure,
  probeEnvironment,
  reportedPid,
} from "./test-support.ts";
import { testFolders } from "./test-folders.ts";
import { stageTierMs } from "./test-tiers.ts";
import { processAlive } from "./test-cleanup.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 숨은 환경의 프로그램이 준비 줄을 낼 때까지. */
    LEASE_HIDDEN_READY: Record<string, never>;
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

const hide =
  'import ctypes, time; ctypes.CDLL(None).prctl(4, 0, 0, 0, 0); print("ready", flush=True); time.sleep(60)';
async function hidden(lease: string, prefix: string[] = []) {
  const [command, ...args] = [...prefix, "python3", "-c", hide];
  const child = owner.ownChild(() =>
    spawn(command!, args, {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, [leaseVariable]: lease },
    })
  );
  const lines = new OutputLines(child);
  await owner.wait(
    owner.observe(lines, "line", { until: lineMatching("ready") }),
    "LEASE_HIDDEN_READY",
    { unless: owner.observe(lines, "end") }
  );
  return child.pid!;
}
// 다른 cgroup에 띄울 수 있는가(systemd 사용자 관리자가 있는 Linux). 로컬에서 없으면 그 시험만 건너뛴다. Linux CI는
// BABOJUBOT_REQUIRE_SYSTEMD_SCOPE=1로 필수로 정하며, 그때 띄울 수 없으면 원인과 함께 실패한다.
const scopes = probeEnvironment({
  variable: "BABOJUBOT_REQUIRE_SYSTEMD_SCOPE",
  what: "systemd 사용자 scope",
  ...(process.platform !== "linux" && {
    unsupported: `${process.platform}에는 systemd가 없다`,
  }),
  probe: () => {
    const missing = commandFailure(
      "systemd-run",
      ["--user", "--scope", "--quiet", "true"],
      stageTierMs.step
    );
    return missing === undefined ? { value: true } : { missing };
  },
});

describe.runIf(process.platform === "linux")(
  "programs that hide their environment",
  () => {
    it("are unverified only when they started during the run", async () => {
      const lease = randomUUID();
      const since = String(processStartTicks(process.pid)!);
      const pid = await hidden(lease);
      const refused = await owner.rejection(
        owner.acquire(
          () => cleanThroughSupervisor({ lease, recorded: goneFrom(since) }),
          "ends by itself",
          "the marker cleanup"
        ),
        "LEASE_HIDDEN_CLEAN"
      );
      // 같은 사용자의 다른 프로그램도 함께 확인되지 못할 수 있다. 이 프로그램이 그 까닭인 것은 아래 정리가 성공하는 것으로 안다.
      expect(refused).toEqual(
        failureOf(TreeStopFailure, {
          code: "TREE_LEFT",
          leftReason: "UNCHECKED",
          unchecked: expect.toSatisfy((count: number) => count >= 1),
        })
      );
      expect(exited(pid)).toBe(false);
      // 실행 시도보다 먼저 있던 프로그램은 그 자손일 수 없다.
      await owner.step("LEASE_HIDDEN_CLEAN", () =>
        cleanThroughSupervisor({
          lease,
          recorded: goneFrom(String(processStartTicks(pid)! + 1)),
        })
      );
      expect(exited(pid)).toBe(false);
    });

    // 실행 시도의 자손은 실행기의 cgroup을 물려받는다. 다른 cgroup(데스크톱 앱·systemd 서비스)의 프로그램은 우리 것이 아니다.
    it.runIf(scopes === true)(
      "are not ours when they run in another cgroup",
      async () => {
        const lease = randomUUID();
        const since = String(processStartTicks(process.pid)!);
        const pid = await hidden(lease, [
          "systemd-run",
          "--user",
          "--scope",
          "--quiet",
        ]);
        await owner.step("LEASE_HIDDEN_CLEAN", () =>
          cleanThroughSupervisor({ lease, recorded: goneFrom(since) })
        );
        expect(exited(pid)).toBe(false);
      }
    );

    // 끝났지만 거두어지지 않은 프로그램(좀비)은 산 것이 아니다. 확인하지 못한 것으로 세지 않는다.
    it("do not count a zombie as unverified", async () => {
      const since = String(processStartTicks(process.pid)!);
      const parent = owner.ownChild(() =>
        spawn(
          "python3",
          [
            "-c",
            "import os, time\npid = os.fork()\nif pid == 0: os._exit(0)\nos.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT)\nprint(pid, flush=True)\ntime.sleep(60)",
          ],
          { detached: true, stdio: ["ignore", "pipe", "ignore"] }
        )
      );
      const lines = new OutputLines(parent);
      // 첫 줄을 기다린다. 출력이 그 전에 끝나면 그 끝으로 바로 실패한다.
      const [line] = await owner.wait(
        owner.observe(lines, "line", { until: lineMatching(/(?:)/) }),
        "LEASE_HIDDEN_FIRST_LINE",
        { unless: owner.observe(lines, "end") }
      );
      const zombie = reportedPid(
        line,
        "the pid Python reported for its forked child"
      );
      // 부모는 자식이 끝난 것을 거두지 않고 본 뒤에 번호를 알린다.
      expect(processAlive(zombie)).toBe(true);
      expect(exited(zombie)).toBe(true);
      await owner.step("LEASE_HIDDEN_CLEAN", () =>
        cleanThroughSupervisor({
          lease: randomUUID(),
          recorded: goneFrom(since),
        })
      );
    });
  }
);
