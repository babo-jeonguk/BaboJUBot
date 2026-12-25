import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { leaseVariable } from "./lease.ts";
import { exited, lineMatching, OutputLines } from "./process-test-support.ts";
import { cleanThroughSupervisor } from "./supervisor.ts";
import { testFolders } from "./test-folders.ts";
import { needs } from "./vitest-needs-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 새 세션 프로그램이 준비 줄을 낼 때까지. */
    CLEAN_PROGRAM_READY: Record<string, never>;
    /** 실행기가 표식 정리를 마치고 답할 때까지. */
    CLEAN_SUPERVISOR: Record<string, never>;
  }
}

// 찾은 번호가 다른 프로그램에 다시 주어지는 장면은 실행기의 Rust 시험(`marked.rs`)이 본다.
// 띄운 프로그램은 Node 자식 객체로 끝낸다(끝을 본 자식에는 신호하지 않는다).
const owner = testFolders({ tier: "process" });

/** 새 세션(`detached`)에서 오래 도는 프로그램. TERM을 무시한다. 준비 줄을 낸 뒤에 돌려준다. */
async function program(
  options: { env?: NodeJS.ProcessEnv; args?: string[] } = {}
) {
  const child = owner.ownChild(() =>
    spawn(
      process.execPath,
      [
        "-e",
        'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000);',
        ...(options.args ?? []),
      ],
      {
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
        env: { PATH: process.env.PATH, ...options.env },
      }
    )
  );
  const lines = new OutputLines(child);
  await owner.wait(
    owner.observe(lines, "line", { until: lineMatching("ready") }),
    "CLEAN_PROGRAM_READY",
    { unless: owner.observe(lines, "end") }
  );
  return child.pid!;
}

// 표식은 환경 항목 하나가 표식 이름에 정확히 그 값일 때만이다. macOS도 커널이 주는 인자·환경 경계로 읽어 Linux와 같이 가린다.
it(
  "stops only programs whose environment holds this run's marker exactly",
  needs("posix-tree-cleanup"),
  async () => {
    const lease = randomUUID();
    const entry = `${leaseVariable}=${lease}`;
    const holder = await program({ env: { [leaseVariable]: lease } });
    const nested = await program({ env: { [`${leaseVariable}_2`]: lease } });
    const spared = [
      await program({ args: [entry] }),
      await program({ env: { [leaseVariable]: randomUUID() } }),
      await program({ env: { OTHER: entry } }),
      await program({ env: { OTHER: `x ${entry}` } }),
      await program(),
    ];
    // 기록된 실행기는 이미 없다. 시작 시각을 먼 뒤로 두어 이 컴퓨터의 확인할 수 없는 다른 프로그램이 답에 섞이지 않게 한다.
    await owner.step("CLEAN_SUPERVISOR", () =>
      cleanThroughSupervisor({
        lease,
        recorded: { pid: 2 ** 31 - 2, start: String(Number.MAX_SAFE_INTEGER) },
      })
    );
    expect(exited(holder)).toBe(true);
    expect(exited(nested)).toBe(true);
    for (const pid of spared) expect(exited(pid)).toBe(false);
  }
);
