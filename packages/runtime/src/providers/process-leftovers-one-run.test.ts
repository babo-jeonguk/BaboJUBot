import { describe, expect, it } from "vitest";
import { testFolders } from "@babojubot/process/testing";
import { leftoverRuns } from "./process-leftovers-support.ts";

// Claude Code·Codex·Antigravity는 셸 명령을 새 세션에 띄우므로 그 명령과 그것이 띄운 프로그램은 표식으로 찾는다.
// 프로그램이 어떻게 끝나든 실행 시도의 정리가 끝나면(`done`) 그것들도 꺼져 있어야 한다.
// 끝난 번호는 다른 프로그램에 다시 쓰일 수 있어 꺼짐은 번호가 아니라 그 프로그램이 쥔 연결의 닫힘으로 본다.

const folders = testFolders({ tier: "process" });
const leftovers = leftoverRuns(folders);

// Windows에는 새 세션(setsid)으로 나가는 명령이 없다. 그곳의 남은 프로그램은 감독 실행기의 묶음으로 띄운 실행 시도 시험(process-windows.test.ts)이 본다.
describe.skipIf(process.platform === "win32")(
  "programs a run leaves in another session",
  () => {
    it("are stopped when the program is killed outright", async () => {
      const { run, left, names, lifelines } = await leftovers.start(
        `process.kill(process.pid, "SIGKILL")`
      );
      await left;
      const exit = await leftovers.finished(run);
      expect(exit).toEqual({
        code: null,
        signal: "SIGKILL",
        stoppedAfterInputClosed: false,
        broken: false,
        ended: true,
        causes: [],
        stderr: "",
      });
      await leftovers.stopped(lifelines, names.child, names.grandchild);
    });

    it("are stopped when the program exits on its own", async () => {
      const { run, left, names, lifelines } =
        await leftovers.start(`process.exit(0)`);
      await left;
      const exit = await leftovers.finished(run);
      expect(exit).toEqual({
        code: 0,
        signal: null,
        stoppedAfterInputClosed: false,
        broken: false,
        ended: true,
        causes: [],
        stderr: "",
      });
      await leftovers.stopped(lifelines, names.child, names.grandchild);
    });

    it("are stopped when the run is cancelled", async () => {
      const { run, left, names, lifelines } = await leftovers.start("");
      await left;
      run.end();
      await leftovers.finished(run);
      await leftovers.stopped(lifelines, names.child, names.grandchild);
    });
  }
);
