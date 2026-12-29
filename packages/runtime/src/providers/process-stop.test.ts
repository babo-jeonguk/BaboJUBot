import { createLateWork, TreeStopFailure } from "@babojubot/process";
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
import { providerOwnership } from "./test-folders.ts";
import { runEndMs } from "./end-limits-support.ts";
import { dockerCommandLimitMs } from "./container.ts";
import { relayCloseLimitMs } from "./run-limits.ts";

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
      /** 가짜 docker는 첫 시도에 없어졌다고 답하므로, 컨테이너 지우기는 두 명령이다. */
      const isolatedEndMs =
        runEndMs + relayCloseLimitMs + 2 * dockerCommandLimitMs;
      /** 그 끄기의 답으로 끝난 격리 실행의 끝, 낸 docker 명령, 남은 실행 기록의 수. */
      async function endedWith(stopFailure: TreeStopFailure) {
        watchDiagnostics(folders, "error");
        const root = await folders.within(
          folders.make("babojubot-launch-stop-"),
          "PROCESS_STOP_FOLDER"
        );
        await folders.step("PROCESS_STOP_IO", () =>
          writeFile(path.join(root, "calls.jsonl"), "")
        );
        const attempt = providers.treeScene(
          { failProductStop: "after-stopping", stopFailure },
          () =>
            providers.ownBrokenRun(
              () =>
                startProcess({
                  command: ["unused"],
                  args: ["-e", `process.stdin.resume(); ${keep}`],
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
                      lateWork: createLateWork(),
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
                }),
              isolatedEndMs
            )
        );
        attempt.end();
        const exit = await folders.wait(
          folders.observe(attempt.done, "the run did not finish"),
          "PROVIDER_RUN_DONE"
        );
        return folders.step("PROCESS_STOP_IO", async () => ({
          exit,
          commands: dockerArgsIn(
            await readFile(path.join(root, "calls.jsonl"), "utf8")
          ),
          records: (await readdir(path.join(root, "processes"))).length,
        }));
      }

      // 우리 것으로 아는 프로그램이 모두 끝났으면 컨테이너를 만드는 명령도 끝났다. 남은 것이 폴더를 쓸 수 있어 기록은 둔다.
      it("removes the container and keeps the record when only programs that could not be checked are left", async () => {
        const { exit, commands, records } = await endedWith(
          new TreeStopFailure("TREE_LEFT", "left", {
            leftReason: "UNCHECKED",
            unchecked: 1,
          })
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
        expect(records).toBe(1);
      });

      // 그 밖의 답에서는 만드는 명령이 아직 컨테이너를 만들 수 있어, 지우지 않고 다음 서버 시작에 맡긴다.
      const left = (group: number, outside: number) =>
        new TreeStopFailure("TREE_LEFT", "left", {
          leftReason: "TREE_NOT_ENDED",
          programs: { group, outside, listed: [] },
          unchecked: 1,
        });
      it.each([
        ["programs of its group are left", left(1, 0)],
        ["its programs outside the group are left", left(0, 1)],
        [
          "its supervisor did not answer",
          new TreeStopFailure("SUPERVISOR_NO_ANSWER", "no answer"),
        ],
      ])("keeps the container and the record when %s", async (_what, stop) => {
        const { exit, commands, records } = await endedWith(stop);
        expect(exit).toMatchObject({ broken: true, ended: false });
        expect(exit).not.toHaveProperty("leftOutside");
        expect(exit.causes).toContain("CREATION_UNCONFIRMED");
        expect(commands.map(([verb]) => verb)).toEqual(["run"]);
        expect(records).toBe(1);
      });
    }
  );
});
