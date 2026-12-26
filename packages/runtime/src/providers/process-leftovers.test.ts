import { describe, expect, it } from "vitest";
import { exited, testFolders, needs } from "@babojubot/process/testing";
import { leftoverRuns } from "./process-leftovers-support.ts";

// 실행 시도의 정리는 자기 표식의 프로그램만 끈다: 함께 도는 다른 실행 시도가 남긴 것, 무관한 프로그램, 서버(이 시험 프로세스)는 그대로다.
// 끝난 번호는 다른 프로그램에 다시 쓰일 수 있어 살아 있음은 번호가 아니라 그 프로그램이 쥔 연결로 본다.

const folders = testFolders({ tier: "process" });
const leftovers = leftoverRuns(folders);

// Windows에는 새 세션(setsid)으로 나가는 명령이 없다. 그곳의 남은 프로그램은 감독 실행기의 묶음으로 띄운 실행 시도 시험(process-windows.test.ts)이 본다.
describe(
  "programs a run leaves in another session",
  needs("process-groups"),
  () => {
    // 표식의 프로그램에 신호하지 않는 체제에는 남을 끌 길이 없다(process-leftovers-one-run.test.ts).
    it(
      "leave another run's programs, unrelated programs and the server alone",
      needs("ending-found-programs"),
      async () => {
        const other = await leftovers.start("");
        await other.left;
        const unrelated = leftovers.unrelated();
        const { run, left, names, lifelines } = await leftovers.start(
          `process.kill(process.pid, "SIGKILL")`
        );
        await left;
        await leftovers.finished(run);
        await leftovers.stopped(lifelines, names.child, names.grandchild);
        expect(other.lifelines.open(other.names.child)).toBe(true);
        expect(other.lifelines.open(other.names.grandchild)).toBe(true);
        // 시험이 띄운 자식은 Node가 끝을 보기 전에는 거두어지지 않아, 그 번호는 아직 그 프로그램이다.
        expect(unrelated.exitCode).toBeNull();
        expect(unrelated.signalCode).toBeNull();
        expect(exited(unrelated.pid!)).toBe(false);
        expect(exited(process.pid)).toBe(false);
        other.run.end();
        await leftovers.finished(other.run);
        await leftovers.stopped(
          other.lifelines,
          other.names.child,
          other.names.grandchild
        );
      }
    );
  }
);
