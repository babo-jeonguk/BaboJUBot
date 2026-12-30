import {
  createLateWork,
  type TreeStopFailure,
  realClock,
} from "@babojubot/process";
import { watchDiagnostics } from "@babojubot/process/test-support";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { dockerArgsIn } from "../testing.ts";
import {
  acquireLifelines,
  type TieredLifelineWatch,
} from "@babojubot/process/lifelines";
import { lifelineHolder } from "@babojubot/process/test-cleanup";
import { testFolders, needs } from "@babojubot/process/testing";
import { runtimeFakes } from "./fake-programs-support.ts";
import { startProcess } from "./start-process.ts";
import { sharedRelayHub } from "./shared-relay-hub-support.ts";
import { providerOwnership, type TreeScene } from "./test-folders.ts";
import {
  programsLeft,
  supervisorSilent,
  uncheckedLeft,
} from "./tree-stop-failures-support.ts";
import { runEndMs } from "./end-limits-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험이 실행할 스크립트를 둘 폴더를 만드는 단계. */
    PROCESS_STOP_FOLDER: Record<string, never>;
    /** 시험이 가짜 docker의 기록을 쓰고 읽는 단계. */
    PROCESS_STOP_IO: Record<string, never>;
  }
}

// 실제 프로세스로는 SIGKILL 뒤에도 끝나지 않는 대표를 만들 수 없어, 경계 대역(`owningLaunchTree`)이 제품에만 끄기가 실패하는 트리를 준다.
// 감독 실행기의 답이 끄기의 실패가 되는 길은 @babojubot/process의 launch-stop.test.ts가 본다.
// 끄기의 실패를 실행 시도의 끝으로 받는 길은 모든 시스템이 같으므로(Windows는 감독 실행기의 묶음이 끈다) 세 시스템에서 돈다.
vi.mock("@babojubot/process", async (original) =>
  (await import("./test-folders.ts")).owningLaunchTree(await original())
);

const folders = testFolders({ tier: "process" });
const providers = providerOwnership(folders);
const relayHub = sharedRelayHub(folders);
const fake = runtimeFakes(folders);
let count = 0;
const unique = (label: string) => `${label}-${++count}`;
const keep = "setInterval(() => {}, 1000);";

/** 트리의 실제 끄기 뒤에도 남은 대표는 정리가 그 연결로 끝낸다. */
function holder(lifelines: TieredLifelineWatch, label: string, body = keep) {
  const name = unique(label);
  const held = lifelineHolder(lifelines, name);
  folders.own(held.end, name);
  return { name, script: `${held.code} ${body}` };
}

describe("stopping a tree", () => {
  it("ends an attempt as broken when its stop fails and the leader does not end", async () => {
    const error = watchDiagnostics(folders, "error");
    const lifelines = await acquireLifelines(folders);
    const leader = holder(lifelines, "stuck-attempt");
    // 끄기가 일부러 실패하는 실행 시도라 그 끝은 `broken`이므로 `ownBrokenRun`에 맡긴다.
    const attempt = providers.treeScene(
      { failProductStop: "without-stopping" },
      () =>
        providers.ownBrokenRun(
          () =>
            startProcess({
              // 입력이 닫혀도 끝나지 않는다.
              command: [
                process.execPath,
                "-e",
                `process.stdin.resume(); ${leader.script}`,
              ],
              args: [],
              cwd: process.cwd(),
              env: { PATH: process.env.PATH },
              onFrame: async () => {},
              clock: realClock,
            }),
          runEndMs
        )
    );
    const done = folders.observe(attempt.done, "the run did not finish");
    await lifelines.connected(leader.name);
    attempt.end();
    const exit = await folders.wait(done, "PROVIDER_RUN_DONE");
    expect(exit).toEqual({
      code: null,
      signal: null,
      broken: true,
      ended: false,
      causes: ["TREE_LEFT", "output_not_closed"],
      stderr: "",
    });
    // 트리를 끄지 못해 대표가 끝나지 않으니 출력도 상한 안에 닫히지 않는다.
    expect(error.seen()).toEqual([
      { event: "provider.tree-stop-failed", cause: "TREE_LEFT" },
      { event: "provider.output-close-failed", cause: "output_not_closed" },
    ]);
  });

  describe(
    "an isolated attempt whose stop was not confirmed",
    needs("docker-isolation"),
    () => {
      /** 그 끄기의 답으로 끝난 격리 실행의 끝, 낸 docker 명령, 끄기 전 그 실행의 기록과 끝난 뒤 남은 기록 전부. */
      async function endedWith(
        failProductStop: NonNullable<TreeScene["failProductStop"]>,
        stopFailure: TreeStopFailure
      ) {
        watchDiagnostics(folders, "error");
        const root = await folders.within(
          folders.make("babojubot-launch-stop-"),
          "PROCESS_STOP_FOLDER"
        );
        await folders.step("PROCESS_STOP_IO", () =>
          writeFile(path.join(root, "calls.jsonl"), "")
        );
        const recorded = () =>
          folders.step("PROCESS_STOP_IO", () =>
            readdir(path.join(root, "processes"))
          );
        const lifelines = await acquireLifelines(folders);
        const program = holder(lifelines, "isolated-attempt");
        const attempt = providers.treeScene(
          { failProductStop, stopFailure },
          () =>
            providers.ownBrokenRun(
              () =>
                startProcess({
                  command: ["unused"],
                  args: ["-e", `process.stdin.resume(); ${program.script}`],
                  cwd: root,
                  env: {},
                  record: { home: root, folders: [] },
                  container: {
                    settings: {
                      docker: [
                        ...fake("fake-docker.mjs"),
                        root,
                        JSON.stringify({ node: [process.execPath] }),
                      ],
                      image: "babojubot-runner",
                      owner: "owner-test",
                      relay: relayHub,
                      lateWork: createLateWork({ clock: realClock }),
                    },
                    mounts: [],
                    labels: {},
                    program: "node",
                    env: {},
                    relay: {
                      identity: { organizationId: "stop-test" },
                      required: [],
                    },
                  },
                  onFrame: async () => {},
                  clock: realClock,
                }),
              // 대역이 곧바로 답하는 지우기의 상한은 더하지 않는다.
              runEndMs
            )
        );
        const done = folders.observe(attempt.done, "the run did not finish");
        await lifelines.connected(program.name);
        const own = (await recorded()).filter((name) => name.endsWith(".json"));
        expect(own).toEqual([expect.any(String)]);
        attempt.end();
        const exit = await folders.wait(done, "PROVIDER_RUN_DONE");
        const commands = await folders.step("PROCESS_STOP_IO", async () =>
          dockerArgsIn(await readFile(path.join(root, "calls.jsonl"), "utf8"))
        );
        return {
          exit,
          commands,
          own,
          kept: await recorded(),
          stillRuns: () => lifelines.answers(program.name),
        };
      }

      // 우리 것으로 아는 프로그램이 모두 끝났으면 컨테이너를 만드는 명령도 끝났다. 남은 것이 폴더를 쓸 수 있어 기록은 둔다.
      it("removes the container and keeps the record when only programs that could not be checked are left", async () => {
        const { exit, commands, own, kept } = await endedWith(
          "after-stopping",
          uncheckedLeft()
        );
        expect(exit).toMatchObject({
          broken: true,
          ended: false,
          leftOutside: true,
          causes: ["TREE_LEFT"],
        });
        const [run = [], ...after] = commands;
        const name = run[run.indexOf("--name") + 1];
        expect(run[0]).toBe("run");
        expect(after).toEqual([
          ["rm", "-f", name],
          ["container", "inspect", name],
        ]);
        expect(kept).toEqual(own);
      });

      // 그 밖의 답에서는 만드는 명령이 아직 컨테이너를 만들 수 있어, 지우지 않고 다음 서버 시작에 맡긴다.
      it.each([
        ["programs of its group are left", programsLeft(1, 0)],
        ["its programs outside the group are left", programsLeft(0, 1)],
        ["its supervisor did not answer", supervisorSilent()],
      ])(
        "keeps the container and the record, without waiting for the leader's end, when %s",
        async (_what, stopFailure) => {
          const { exit, commands, own, kept, stillRuns } = await endedWith(
            "without-stopping",
            stopFailure
          );
          expect(exit).toEqual({
            code: null,
            signal: null,
            broken: true,
            ended: false,
            causes: [
              stopFailure.code,
              "output_not_closed",
              "CREATION_UNCONFIRMED",
            ],
            stderr: "",
          });
          expect(commands.map(([verb]) => verb)).toEqual(["run"]);
          expect(kept).toEqual(own);
          await stillRuns();
        }
      );
    }
  );
});
