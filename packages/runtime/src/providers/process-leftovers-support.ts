import { realClock } from "@babojubot/process";
import { only } from "@babojubot/contracts/testing";
import { z } from "zod";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  acquireLifelines,
  type TieredLifelineWatch,
} from "@babojubot/process/lifelines";
import { separateCleanup } from "@babojubot/process/separate-cleanup";
import {
  lifelineHolder,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { startProcess } from "./start-process.ts";
import {
  providerOwnership,
  type LaunchedLeader,
  type TreeScene,
} from "./test-folders.ts";
import { runEndMs } from "./end-limits-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 남긴 프로그램들이 번호를 알리기까지. */
    PROCESS_LEFTOVERS_REPORTED: Record<string, never>;
  }
}

const keep = "setInterval(() => {}, 1000)";

/**
 * 다른 세션에 프로그램을 남기는 실행 시도들. 실행 하나의 폴더·연결 서버·실행 시도·남긴 자식과 손자는 따로 정리하는 사슬 하나라,
 * 두 실행을 함께 띄운 시험의 정리도 실행 하나의 길이로 끝난다. 무관한 프로그램도 자기 사슬이다.
 * 쓰는 시험 파일은 `launchTree`에 경계 대역(`owningLaunchTree`)을 단다.
 */
export function leftoverRuns(folders: TieredOwner) {
  const providers = providerOwnership(folders);
  const leftPrograms = z.object({ child: z.number(), grandchild: z.number() });
  type OwnRun = (
    start: () => ReturnType<typeof startProcess>
  ) => ReturnType<typeof startProcess>;
  const ending: OwnRun = (run) => providers.ownRun(run, runEndMs);
  /** 새 세션의 자식이 다시 새 세션의 손자를 띄우고, 둘 다 연결을 쥔 뒤 둘의 번호를 프레임으로 알리고 `then`을 한다. `killLeader`는 대표만 끝낸다. */
  const start = (then: string, scene: TreeScene = {}, own = ending) => {
    const id = randomUUID();
    return separateCleanup(folders, `the leftovers run ${id}`, async () => {
      const lifelines = await acquireLifelines(folders);
      const names = { child: `child-${id}`, grandchild: `grandchild-${id}` };
      // 손자는 연결을 쥔 뒤 자식에게 알리고, 자식은 그 뒤 자기 연결을 쥔 다음에 손자의 번호를 알린다. 그래서 번호가 알려지면 둘 다
      // 연결을 쥐고 있다(대표가 그 직후 끝나 실행 시도가 둘을 꺼도 그 끝은 연결 닫힘으로 보인다).
      const grandchild = lifelineHolder(
        lifelines,
        names.grandchild,
        'process.stdout.write("connected\\n");'
      );
      const child = lifelineHolder(
        lifelines,
        names.child,
        'process.stdout.write(grandchild.pid + "\\n");'
      );
      const program = `
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", ${JSON.stringify(`
  const { spawn } = require("node:child_process");
  const grandchild = spawn(process.execPath, ["-e", ${JSON.stringify(`${grandchild.code} ${keep}`)}], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const lines = require("node:readline").createInterface({ input: grandchild.stdout });
  lines.on("line", (line) => {
    if (line !== "connected") process.exit(21);
    lines.close();
    ${child.code}
  });
  ${keep};
`)}], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
const lines = require("node:readline").createInterface({ input: child.stdout });
lines.on("line", (line) => {
  if (!/^[1-9]\\d*$/.test(line)) process.exit(22);
  lines.close();
  process.stdout.write(JSON.stringify({ child: child.pid, grandchild: Number(line) }) + "\\n", () => {
    ${then};
  });
});
${keep};
`;
      const reported = folders.signal();
      const frames: unknown[] = [];
      // 정리는 늦게 맡긴 것부터 하므로 자식·손자를 실행 시도 뒤에 맡겨 먼저 끈다. 그래야 실행 시도의 정리가 그것에 매이지 않는다.
      let tree: LaunchedLeader;
      const run = providers.treeScene(
        { ...scene, launched: (launched) => (tree = launched) },
        () =>
          own(() =>
            startProcess({
              command: [process.execPath, "-e", program],
              args: [],
              cwd: process.cwd(),
              env: { PATH: process.env.PATH },
              onFrame: async (frame) => {
                frames.push(frame);
                reported.fire();
              },
              clock: realClock,
            })
          )
      );
      folders.own(child.end, names.child);
      folders.own(grandchild.end, names.grandchild);
      /** 둘을 남겼다는 알림의 도착. 번호는 싣지 않는다. */
      const left = folders.wait(
        reported.arrived,
        "PROCESS_LEFTOVERS_REPORTED",
        {
          unless: folders.observe(
            run.exited,
            "the program exited before reporting the processes it left"
          ),
        }
      );
      return {
        /** 실행의 끝과 남긴 둘의 번호. 알림이 하나뿐인지는 더 올 수 없는 끝에서야 정해지므로 번호는 여기서만 준다. */
        finished: async () => {
          const done = await folders.wait(
            folders.observe(run.done, "the run did not finish"),
            "PROVIDER_RUN_DONE"
          );
          const told = leftPrograms.parse(only(frames, "the programs it left"));
          return { done, pids: [told.child, told.grandchild] };
        },
        cancel: () => run.end(),
        left,
        names,
        lifelines,
        killLeader: () => tree.killLeader(),
      };
    });
  };
  return {
    start,
    /** 실행기가 남긴 프로그램을 끄지 않는 체제의 실행이다. */
    startLeaving: (then: string) =>
      start(then, { expectStop: "TREE_LEFT" }, (run) =>
        providers.ownBrokenRun(run, runEndMs)
      ),
    /** 어느 실행 시도와도 무관한 새 세션의 프로그램. */
    unrelated: () =>
      separateCleanup(folders, "an unrelated program", async () => {
        const lifelines = await acquireLifelines(folders);
        const program = lifelines.hold("unrelated");
        folders.ownChild(() =>
          spawn(process.execPath, ["-e", program], {
            detached: true,
            stdio: "ignore",
          })
        );
        await lifelines.connected("unrelated");
        return { answers: () => lifelines.answers("unrelated") };
      }),
    stopped: async (lifelines: TieredLifelineWatch, ...names: string[]) => {
      for (const name of names) await lifelines.closed(name);
    },
  };
}
