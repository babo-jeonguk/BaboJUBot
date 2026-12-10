import { spawn } from "node:child_process";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startProcess } from "./process.ts";
import {
  acquireLifelines,
  type LifelineWatch,
} from "@babojubot/process/lifelines";
import {
  folderMakeMs,
  lifelineHolder,
  listenerListenMs,
} from "@babojubot/process/test-cleanup";
import { exited, testFolders } from "@babojubot/process/testing";
import { outerMarginMs, within } from "@babojubot/process/test-support";
import { runEndMs, runnerMs, waitMs } from "./test-support.ts";
import { providerOwnership } from "./test-folders.ts";

// Claude Code·Codex·Antigravity는 셸 명령을 새 세션에 띄우므로 그 명령과 그것이 띄운 프로그램은 표식으로 찾는다.
// 프로그램이 어떻게 끝나든 실행 시도의 정리가 끝나면(`done`) 그것들도 꺼져 있어야 한다.
// 끝난 번호는 다른 프로그램에 다시 쓰일 수 있어 꺼짐은 번호가 아니라 그 프로그램이 쥔 연결의 닫힘으로 본다.

/** 자손이 쥐는 연결의 서버(lifelines)는 시험마다의 정리 뒤에도 살아 있어야 해 파일 끝에 닫는다. */
const suite = testFolders(afterAll);
let lifelines: LifelineWatch;
beforeAll(async () => {
  lifelines = await acquireLifelines(suite);
}, listenerListenMs + outerMarginMs);
const folders = testFolders();
const providers = providerOwnership(folders);
const finished = (run: ReturnType<typeof startProcess>) =>
  within(run.done, runEndMs, "the run did not finish");
const running = (name: string) => lifelines.open(name);
const stopped = async (...names: string[]) => {
  for (const name of names) await lifelines.closed(name, waitMs);
};
/** 차례로 폴더 만들기, 남긴 프로그램의 알림, 실행 시도의 끝, 남긴 둘(자식·손자)의 닫힘이다. */
const leftoverRunWaits = [folderMakeMs, waitMs, runEndMs, waitMs, waitMs];

let count = 0;
const keep = "setInterval(() => {}, 1000)";
/** 새 세션의 자식이 다시 새 세션의 손자를 띄우고, 둘 다 연결을 쥔 뒤 둘의 번호를 프레임으로 알리고 `then`을 한다. */
async function start(then: string) {
  const folder = await folders.within(
    folders.make("babojubot-leftovers-"),
    folderMakeMs,
    "the leftovers folder was not made"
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
  const left = Promise.race([
    reported.arrived(
      waitMs,
      "the program did not report the processes it left"
    ),
    run.exited.then(() => {
      throw new Error("exited before reporting");
    }),
  ]);
  return { run, left, names };
}

// Windows에는 새 세션(setsid)으로 나가는 명령이 없다. 그곳의 남은 프로그램은 감독 실행기의 묶음으로 띄운 실행 시도 시험(process-windows.test.ts)이 본다.
describe.skipIf(process.platform === "win32")(
  "programs a run leaves in another session",
  () => {
    it(
      "are stopped when the program is killed outright",
      async () => {
        const { run, left, names } = await start(
          `process.kill(process.pid, "SIGKILL")`
        );
        await left;
        const exit = await finished(run);
        expect(exit.broken).toBe(false);
        await stopped(names.child, names.grandchild);
      },
      runnerMs(leftoverRunWaits)
    );

    it(
      "are stopped when the program exits on its own",
      async () => {
        const { run, left, names } = await start(`process.exit(0)`);
        await left;
        const exit = await finished(run);
        expect(exit.code).toBe(0);
        await stopped(names.child, names.grandchild);
      },
      runnerMs(leftoverRunWaits)
    );

    it(
      "are stopped when the run is cancelled",
      async () => {
        const { run, left, names } = await start("");
        await left;
        run.end();
        await finished(run);
        await stopped(names.child, names.grandchild);
      },
      runnerMs(leftoverRunWaits)
    );

    it(
      "leave another run's programs, unrelated programs and the server alone",
      async () => {
        const other = await start("");
        await other.left;
        const unrelated = folders.ownChild(() =>
          spawn(process.execPath, ["-e", keep], {
            detached: true,
            stdio: "ignore",
          })
        );
        const { run, left, names } = await start(
          `process.kill(process.pid, "SIGKILL")`
        );
        await left;
        await finished(run);
        await stopped(names.child, names.grandchild);
        expect(running(other.names.child)).toBe(true);
        expect(running(other.names.grandchild)).toBe(true);
        // 시험이 띄운 자식은 Node가 끝을 보기 전에는 거두어지지 않아, 그 번호는 아직 그 프로그램이다.
        expect(unrelated.exitCode).toBeNull();
        expect(unrelated.signalCode).toBeNull();
        expect(exited(unrelated.pid!)).toBe(false);
        expect(exited(process.pid)).toBe(false);
        other.run.end();
        await finished(other.run);
        await stopped(other.names.child, other.names.grandchild);
      },
      runnerMs([...leftoverRunWaits, ...leftoverRunWaits], 2)
    );
  }
);
