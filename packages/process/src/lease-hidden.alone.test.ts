import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { leaseVariable, processStartTicks } from "./lease.ts";
import { exited, lineArrival } from "./process-test-support.ts";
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
  await owner.wait(
    owner.observe(
      (signal) => lineArrival(child, "ready", signal),
      "the ready line"
    ),
    "LEASE_HIDDEN_READY"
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
          () => cleanThroughSupervisor({ lease, since }),
          "ends by itself",
          "the marker cleanup"
        ),
        "LEASE_HIDDEN_CLEAN"
      );
      // 같은 사용자의 다른 프로그램도 함께 확인되지 못할 수 있다.
      expect(refused).toEqual(
        failureOf(TreeStopFailure, {
          code: "TREE_LEFT",
          leftReason: "UNCHECKED",
          unchecked: expect.arrayContaining([pid]),
        })
      );
      expect(exited(pid)).toBe(false);
      // 실행 시도보다 먼저 있던 프로그램은 그 자손일 수 없다.
      await owner.step("LEASE_HIDDEN_CLEAN", () =>
        cleanThroughSupervisor({
          lease,
          since: String(processStartTicks(pid)! + 1),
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
          cleanThroughSupervisor({ lease, since })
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
            "import os, time\npid = os.fork()\nif pid == 0: os._exit(0)\nprint(pid, flush=True)\ntime.sleep(60)",
          ],
          { detached: true, stdio: ["ignore", "pipe", "ignore"] }
        )
      );
      // 첫 줄을 읽는다. 출력이 그 전에 끝나면 원인과 함께 거절한다(띄우기 실패가 빈 줄로 넘어가지 않게).
      const firstLine = async () => {
        let line = "";
        for await (const chunk of parent.stdout!) {
          line += String(chunk);
          if (line.includes("\n")) return line;
        }
        throw new Error(
          `python ended its output before reporting its forked child (${JSON.stringify(line)})`
        );
      };
      const line = await owner.wait(
        owner.observe(firstLine(), "the first line"),
        "LEASE_HIDDEN_FIRST_LINE"
      );
      const zombie = reportedPid(
        line,
        "the pid Python reported for its forked child"
      );
      await vi.waitFor(
        () => {
          if (!exited(zombie)) throw new Error("the forked child did not exit");
        },
        { timeout: stageTierMs.step, interval: 25 }
      );
      await owner.step("LEASE_HIDDEN_CLEAN", () =>
        cleanThroughSupervisor({ lease: randomUUID(), since })
      );
    });
  }
);
