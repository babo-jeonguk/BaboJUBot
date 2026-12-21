import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEndMs, startProcess } from "./process.ts";
import {
  acquireLifelines,
  type TieredLifelineWatch,
} from "@babojubot/process/lifelines";
import { lifelineHolder } from "@babojubot/process/test-cleanup";
import { testFolders } from "@babojubot/process/testing";
import { providerOwnership } from "./test-folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 남긴 프로그램이 자기 번호를 알릴 폴더를 만드는 단계. */
    PROCESS_LEFTOVERS_FOLDER: Record<string, never>;
    /** 남긴 프로그램들이 번호를 알리기까지. */
    PROCESS_LEFTOVERS_REPORTED: Record<string, never>;
  }
}

// Claude Code·Codex·Antigravity는 셸 명령을 새 세션에 띄우므로 그 명령과 그것이 띄운 프로그램은 표식으로 찾는다.
// 프로그램이 어떻게 끝나든 실행 시도의 정리가 끝나면(`done`) 그것들도 꺼져 있어야 한다.
// 끝난 번호는 다른 프로그램에 다시 쓰일 수 있어 꺼짐은 번호가 아니라 그 프로그램이 쥔 연결의 닫힘으로 본다.

const folders = testFolders({ tier: "process" });
const providers = providerOwnership(folders);
const finished = (run: ReturnType<typeof startProcess>) =>
  folders.wait(
    folders.observe(run.done, "the run did not finish"),
    "PROVIDER_RUN_DONE"
  );
const stopped = async (lifelines: TieredLifelineWatch, ...names: string[]) => {
  for (const name of names) await lifelines.closed(name);
};

let count = 0;
const keep = "setInterval(() => {}, 1000)";
/** 새 세션의 자식이 다시 새 세션의 손자를 띄우고, 둘 다 연결을 쥔 뒤 둘의 번호를 프레임으로 알리고 `then`을 한다. */
async function start(lifelines: TieredLifelineWatch, then: string) {
  const folder = await folders.within(
    folders.make("babojubot-leftovers-"),
    "PROCESS_LEFTOVERS_FOLDER"
  );
  const names = {
    child: `child-${++count}`,
    grandchild: `grandchild-${count}`,
  };
  // 손자는 연결을 쥔 뒤 자식에게 알리고, 자식은 그 뒤 자기 연결을 쥔 다음에 손자의 번호를 알린다. 그래서 번호가 알려지면 둘 다
  // 연결을 쥐고 있다(대표가 그 직후 끝나 실행 시도가 둘을 꺼도 그 끝은 연결 닫힘으로 보인다).
  const grandchild = lifelineHolder(
    lifelines,
    names.grandchild,
    path.join(folder, "grandchild"),
    'console.log("connected");'
  );
  const child = lifelineHolder(
    lifelines,
    names.child,
    path.join(folder, "child"),
    "console.log(grandchild.pid);"
  );
  const program = `
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", ${JSON.stringify(`
  const { spawn } = require("node:child_process");
  const grandchild = spawn(process.execPath, ["-e", ${JSON.stringify(`${grandchild.code} ${keep}`)}], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  grandchild.stdout.once("data", () => { ${child.code} });
  ${keep};
`)}], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
child.stdout.once("data", (data) => {
  console.log(JSON.stringify({ child: child.pid, grandchild: Number(String(data).trim()) }));
  ${then};
});
${keep};
`;
  const reported = folders.signal();
  // 정리는 늦게 맡긴 것부터 하므로 자식·손자를 실행 시도 뒤에 맡겨 먼저 끈다. 그래야 실행 시도의 정리가 그것에 매이지 않는다.
  const run = providers.ownRun(
    () =>
      startProcess({
        command: [process.execPath, "-e", program],
        args: [],
        cwd: process.cwd(),
        env: { PATH: process.env.PATH },
        onFrame: async () => {
          reported.fire();
        },
      }),
    runEndMs
  );
  folders.own(child.end, names.child);
  folders.own(grandchild.end, names.grandchild);
  const left = folders.wait(reported.arrived, "PROCESS_LEFTOVERS_REPORTED", {
    unless: folders.observe(
      run.exited,
      "the program exited before reporting the processes it left"
    ),
  });
  return { run, left, names };
}

// Windows에는 새 세션(setsid)으로 나가는 명령이 없다. 그곳의 남은 프로그램은 감독 실행기의 묶음으로 띄운 실행 시도 시험(process-windows.test.ts)이 본다.
describe.skipIf(process.platform === "win32")(
  "programs a run leaves in another session",
  () => {
    it("are stopped when the program is killed outright", async () => {
      const lifelines = await acquireLifelines(folders);
      const { run, left, names } = await start(
        lifelines,
        `process.kill(process.pid, "SIGKILL")`
      );
      await left;
      const exit = await finished(run);
      expect(exit).toEqual({
        code: null,
        signal: "SIGKILL",
        stoppedAfterInputClosed: false,
        broken: false,
        ended: true,
        causes: [],
        stderr: "",
      });
      await stopped(lifelines, names.child, names.grandchild);
    });

    it("are stopped when the program exits on its own", async () => {
      const lifelines = await acquireLifelines(folders);
      const { run, left, names } = await start(lifelines, `process.exit(0)`);
      await left;
      const exit = await finished(run);
      expect(exit).toEqual({
        code: 0,
        signal: null,
        stoppedAfterInputClosed: false,
        broken: false,
        ended: true,
        causes: [],
        stderr: "",
      });
      await stopped(lifelines, names.child, names.grandchild);
    });

    it("are stopped when the run is cancelled", async () => {
      const lifelines = await acquireLifelines(folders);
      const { run, left, names } = await start(lifelines, "");
      await left;
      run.end();
      await finished(run);
      await stopped(lifelines, names.child, names.grandchild);
    });
  }
);
