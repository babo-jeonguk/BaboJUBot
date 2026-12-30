import { present } from "@babojubot/contracts/testing";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { realClock } from "./clock.ts";
import { failureOf } from "./failure-of-support.ts";
import { leaseVariable } from "./lease.ts";
import {
  acquireLifelines,
  type TieredLifelineWatch,
} from "./lifeline-support.ts";
import {
  fakeSupervisorProgram,
  type FakeSupervisor,
} from "./fake-supervisor-support.ts";
import {
  endLimitMs,
  superviseTree,
  TreeStopFailure,
  type EndConfirmed,
  type LeftProgram,
} from "./supervised.ts";
import { cleanThroughSupervisor, cleanupAnswerMs } from "./supervisor.ts";
import { testFolders } from "./test-folders.ts";
import { watchDiagnostics } from "./test-support.ts";
import { reportAfter } from "./test-tiers.ts";
import { testSystem } from "./test-needs-support.ts";
import { needs } from "./vitest-needs-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 실행기가 표식 정리를 마치고 답할 때까지. */
    CLEAN_SUPERVISOR: Record<string, never>;
    CLEAN_SUPERVISOR_END: Record<string, never>;
  }
}

// 찾은 번호가 다른 프로그램에 다시 주어지는 장면은 실행기의 Rust 시험(`marked.rs`)이 본다.
// 띄운 프로그램은 저마다 연결을 쥔다. 정리 뒤의 끝과 살아 있음은 그 연결의 닫힘과 답으로 본다.
const owner = testFolders({ tier: "process" });

/** 이미 없는 실행기의 실행을 정리하며 볼 수 있는 것. */
function seenOfGoneSupervisor(): EndConfirmed {
  const system = testSystem();
  switch (system) {
    case "linux":
    case "macos":
      return "ended";
    case "windows":
      // 기록된 실행기만 job을 쥐었으므로 트리가 끝난 것은 볼 수 없다.
      return "supervisor-gone";
  }
}

/** 이미 없는 실행기의 기록. 시작 시각을 먼 뒤로 두어 이 컴퓨터의 확인할 수 없는 다른 프로그램이 답에 섞이지 않게 한다. */
const goneSupervisor = {
  pid: 2 ** 31 - 2,
  start: String(Number.MAX_SAFE_INTEGER),
};

// 실행기가 사라진 것만 본 답(Windows)은 트리의 끝으로 바꾸지 않는다. 가짜 실행기는 Node.js라 제품이 여는 통로로 Windows에서 답하지 못한다.
it.each([
  { answer: "ended", confirmed: "ended", told: [] },
  { answer: "supervisor-gone", confirmed: "supervisor-gone", told: [] },
  {
    answer: "supervisor-gone SIGNAL_REFUSED: the end was refused",
    confirmed: "supervisor-gone",
    told: [
      {
        event: "process.supervisor-gone-after-failures",
        fields: { failed: ["SIGNAL_REFUSED"] },
      },
    ],
  },
])(
  "tells what the clean answered with $answer",
  needs("writing-while-reading-a-pipe"),
  async (scene) => {
    const warned = watchDiagnostics(owner, "warn");
    const config: FakeSupervisor = {
      answers: [scene.answer],
      ending: { kind: "after-answering" },
    };
    const { answered } = owner.acquire(
      () =>
        superviseTree(
          {
            file: process.execPath,
            args: [fakeSupervisorProgram, JSON.stringify(config)],
            options: {},
          },
          {
            command: [process.execPath],
            args: [],
            cwd: process.cwd(),
            env: { PATH: process.env.PATH },
            stdio: ["ignore", "ignore", "ignore"],
            clock: realClock,
          },
          randomUUID(),
          { inherited: {}, clean: { pid: 42, start: "1" } }
        ),
      ({ abandon }, deadline) =>
        deadline.within(abandon(), "CLEAN_SUPERVISOR_END"),
      "the supervisor of the clean"
    );
    expect(
      await owner.step("CLEAN_SUPERVISOR", () => answered(cleanupAnswerMs), {
        cap: reportAfter(cleanupAnswerMs + 2 * endLimitMs),
      })
    ).toBe(scene.confirmed);
    expect(warned.seen()).toEqual(scene.told);
  }
);

// 진짜 실행기의 답이다.
it("tells what a run whose supervisor is already gone was seen to come to", async () => {
  expect(
    await owner.step("CLEAN_SUPERVISOR", () =>
      cleanThroughSupervisor({
        lease: randomUUID(),
        recorded: goneSupervisor,
        clock: realClock,
      })
    )
  ).toBe(seenOfGoneSupervisor());
});

/** 새 세션(`detached`)에서 오래 도는 프로그램. TERM을 무시한다. 연결을 쥔 뒤에 돌려준다. */
async function program(
  lifelines: TieredLifelineWatch,
  options: { env?: NodeJS.ProcessEnv; args?: string[] } = {}
) {
  const name = randomUUID();
  const child = owner.ownChild(() =>
    spawn(
      process.execPath,
      [
        "-e",
        `process.on("SIGTERM", () => {}); ${lifelines.hold(name)}`,
        ...(options.args ?? []),
      ],
      {
        detached: true,
        stdio: "ignore",
        env: { PATH: process.env.PATH, ...options.env },
      }
    )
  );
  await lifelines.connected(name);
  return { pid: present(child.pid, "the program's process number"), name };
}

/** 표식을 지닌 프로그램 둘과, 비슷하지만 지니지 않은 프로그램들. */
async function marked() {
  const lifelines = await acquireLifelines(owner);
  const lease = randomUUID();
  const entry = `${leaseVariable}=${lease}`;
  const holders = [
    await program(lifelines, { env: { [leaseVariable]: lease } }),
    await program(lifelines, { env: { [`${leaseVariable}_2`]: lease } }),
  ];
  const spared = [
    await program(lifelines, { args: [entry] }),
    await program(lifelines, { env: { [leaseVariable]: randomUUID() } }),
    await program(lifelines, { env: { OTHER: entry } }),
    await program(lifelines, { env: { OTHER: `x ${entry}` } }),
    await program(lifelines),
  ];
  return {
    lifelines,
    holders,
    spared,
    clean: () =>
      cleanThroughSupervisor({
        lease,
        recorded: goneSupervisor,
        clock: realClock,
      }),
  };
}

// 표식은 환경 항목 하나가 표식 이름에 정확히 그 값일 때만이다. macOS도 커널이 주는 인자·환경 경계로 읽어 Linux와 같이 가린다.
describe("cleaning by a run's marker", needs("posix-tree-cleanup"), () => {
  it(
    "stops only programs whose environment holds it exactly",
    needs("ending-found-programs"),
    async () => {
      const { lifelines, holders, spared, clean } = await marked();
      await owner.step("CLEAN_SUPERVISOR", clean);
      for (const { name } of holders) await lifelines.endedWhenAsked(name);
      for (const { name } of spared) await lifelines.answers(name);
    }
  );

  it(
    "tells of only programs whose environment holds it exactly, and leaves them running",
    needs("telling-found-programs"),
    async () => {
      const { lifelines, holders, spared, clean } = await marked();
      const refused = await owner.rejection(
        owner.acquire(clean, "ends by itself", "the marker cleanup"),
        "CLEAN_SUPERVISOR"
      );
      expect(refused).toEqual(
        failureOf(TreeStopFailure, {
          code: "TREE_LEFT",
          leftReason: "TREE_NOT_ENDED",
          programs: {
            group: 0,
            outside: holders.length,
            listed: expect.toSatisfy(
              (listed: readonly LeftProgram[]) =>
                isDeepStrictEqual(
                  new Set(listed.map(({ pid }) => pid)),
                  new Set(holders.map(({ pid }) => pid))
                ) && listed.length === holders.length
            ),
          },
        })
      );
      for (const { name } of [...holders, ...spared])
        await lifelines.answers(name);
    }
  );
});
