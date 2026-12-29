import { describe, expect, it, vi } from "vitest";
import { testFolders, needs } from "@babojubot/process/testing";
import { cleanupList } from "./cleanup-list.ts";
import { leftoverRuns } from "./process-leftovers-support.ts";

// Claude Code·Codex·Antigravity는 셸 명령을 새 세션에 띄우므로 그 명령과 그것이 띄운 프로그램은 표식으로 찾는다.
// 끝난 번호는 다른 프로그램에 다시 쓰일 수 있어 꺼짐은 번호가 아니라 그 프로그램이 쥔 연결의 닫힘으로 본다.

vi.mock("@babojubot/process", async (original) =>
  (await import("./test-folders.ts")).owningLaunchTree(await original())
);
const folders = testFolders({ tier: "process" });
const leftovers = leftoverRuns(folders);

/** `then`은 둘을 남긴 대표가 이어 할 일이다. `killed`면 시험이 그 뒤 대표만 강제로 끝낸다. */
const endings = [
  {
    how: "is killed outright",
    then: "",
    killed: true,
    exit: { code: null, signal: "SIGKILL" },
  },
  {
    how: "exits on its own",
    then: "process.exit(0)",
    killed: false,
    exit: { code: 0, signal: null },
  },
];

// Windows에는 새 세션(setsid)으로 나가는 명령이 없다. 그곳의 남은 프로그램은 감독 실행기의 묶음으로 띄운 실행 시도 시험(process-windows.test.ts)이 본다.
describe(
  "programs a run leaves in another session",
  needs("process-groups"),
  () => {
    describe(
      "are stopped by the time the run is done",
      needs("ending-found-programs"),
      () => {
        it.each(endings)(
          "when the program $how",
          async ({ then, killed, exit }) => {
            const { finished, left, names, lifelines, killLeader } =
              await leftovers.start(then);
            await left;
            if (killed) killLeader();
            expect((await finished()).done).toEqual({
              ...exit,
              broken: false,
              ended: true,
              causes: [],
              stderr: "",
            });
            await leftovers.stopped(lifelines, names.child, names.grandchild);
          }
        );

        it("when the run is cancelled", async () => {
          const { finished, cancel, left, names, lifelines } =
            await leftovers.start("");
          await left;
          cancel();
          await finished();
          await leftovers.stopped(lifelines, names.child, names.grandchild);
        });
      }
    );

    describe(
      "are left running and told of",
      needs("telling-found-programs"),
      () => {
        /** 그 실행이 알린 안내 하나에 두 프로그램이 함께 있다. */
        const expectTold = (pids: number[]) => {
          const noticed = cleanupList
            .notices()
            .flatMap((notice) =>
              notice.kind === "programs" ? [notice.programs] : []
            )
            .map((programs) => programs.map(({ pid }) => pid).toSorted())
            .filter((listed) => listed.some((pid) => pids.includes(pid)));
          expect(pids).toHaveLength(2);
          expect(noticed).toEqual([pids.toSorted()]);
        };
        const told = {
          broken: true,
          ended: false,
          leftOutside: true,
          causes: ["TREE_LEFT"],
          stderr: "",
        };

        it.each(endings)(
          "when the program $how",
          async ({ then, killed, exit }) => {
            const { finished, left, names, lifelines, killLeader } =
              await leftovers.startLeaving(then);
            await left;
            if (killed) killLeader();
            const { done, pids } = await finished();
            expect(done).toEqual({ ...exit, ...told });
            expectTold(pids);
            await lifelines.answers(names.child);
            await lifelines.answers(names.grandchild);
          }
        );

        it("when the run is cancelled", async () => {
          const { finished, cancel, left, names, lifelines } =
            await leftovers.startLeaving("");
          await left;
          cancel();
          const { done, pids } = await finished();
          expect(done).toMatchObject(told);
          expectTold(pids);
          await lifelines.answers(names.child);
          await lifelines.answers(names.grandchild);
        });
      }
    );
  }
);
