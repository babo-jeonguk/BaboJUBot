import { loggedDiagnostics } from "@babojubot/process/test-support";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  acquireLifelines,
  type TieredLifelineWatch,
} from "@babojubot/process/lifelines";
import { lifelineHolder } from "@babojubot/process/test-cleanup";
import { ownedSpy, testFolders } from "@babojubot/process/testing";
import { runEndMs } from "./process.ts";
import { startProcess } from "./start-process.ts";
import { sharedRelayHub } from "./shared-relay-hub-support.ts";
import { usersEnded } from "./users-ended.ts";
import { providerOwnership } from "./test-folders.ts";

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
const fakeDocker = path.resolve("test-fixtures", "fake-docker.mjs");
let count = 0;
const unique = (label: string) => `${label}-${++count}`;
const keep = "setInterval(() => {}, 1000);";

/**
 * 번호를 연결보다 먼저 파일에 남겨야 연결이 보일 때 정리가 그 번호를 읽을 수 있다.
 * 트리의 실제 끄기 뒤에도 남은 대표는 정리가 그 번호로 끈다. 연결이 열려 있으면 그 번호는 아직 그 프로그램이다.
 */
async function holder(
  lifelines: TieredLifelineWatch,
  label: string,
  body = keep
) {
  const name = unique(label);
  const folder = await folders.within(
    folders.make("babojubot-launch-stop-"),
    "PROCESS_STOP_FOLDER"
  );
  const pidFile = path.join(folder, "pid");
  const held = lifelineHolder(lifelines, name, pidFile);
  folders.own(held.end, name);
  return { name, script: `${held.code} ${body}` };
}

describe("stopping a tree", () => {
  it("ends an attempt as broken when its stop fails and the leader does not end", async () => {
    const error = ownedSpy(folders, () => vi.spyOn(console, "error"));
    const lifelines = await acquireLifelines(folders);
    const leader = await holder(lifelines, "stuck-attempt");
    error.mockClear().mockImplementation(() => {});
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
    // 끄지 못한 트리는 아직 설비를 쓸 수 있어, 쓰는 쪽의 끝은 실행 시도의 끝보다 앞서지 않는다.
    const seen = { done: false, endedAfterDone: false };
    const done = folders.observe(
      attempt.done.then((result) => {
        seen.done = true;
        return result;
      }),
      "the run did not finish"
    );
    const users = folders.observe(
      usersEnded(attempt).then(() => {
        seen.endedAfterDone = seen.done;
      }),
      "the attempt's users ended"
    );
    await lifelines.connected(leader.name);
    attempt.end();
    const exit = await folders.wait(done, "PROVIDER_RUN_DONE");
    await folders.wait(users, "PROVIDER_RUN_DONE");
    expect(seen.endedAfterDone).toBe(true);
    expect(exit).toEqual({
      code: null,
      signal: null,
      broken: true,
      ended: false,
      causes: ["TREE_LEFT", "output_not_closed"],
      stderr: "",
    });
    // 트리를 끄지 못해 대표가 끝나지 않으니 출력도 상한 안에 닫히지 않는다.
    expect(loggedDiagnostics(error.mock.calls)).toEqual([
      { event: "provider.tree-stop-failed", cause: "TREE_LEFT" },
      { event: "provider.output-close-failed", cause: "output_not_closed" },
    ]);
  });

  // Windows는 Docker 격리를 지원하지 않는다(docs/providers.md 격리 실행).
  // 끄기를 확인하지 못한 docker 클라이언트는 아직 컨테이너를 만들 수 있어, 그 컨테이너는 지우지 않고 다음 서버 시작에 맡긴다.
  it.skipIf(process.platform === "win32")(
    "keeps the container of an attempt whose docker client it could not confirm stopped",
    async () => {
      const error = ownedSpy(folders, () => vi.spyOn(console, "error"));
      error.mockImplementation(() => {});
      const root = await folders.within(
        folders.make("babojubot-launch-stop-"),
        "PROCESS_STOP_FOLDER"
      );
      await folders.step("PROCESS_STOP_IO", () =>
        writeFile(path.join(root, "calls.jsonl"), "")
      );
      const attempt = providers.treeScene(
        { failProductStop: "without-stopping" },
        () =>
          providers.ownBrokenRun(
            () =>
              startProcess({
                command: ["unused"],
                args: ["-e", `process.stdin.resume(); ${keep}`],
                cwd: root,
                env: {},
                container: {
                  settings: {
                    docker: [
                      process.execPath,
                      fakeDocker,
                      root,
                      JSON.stringify({ node: [process.execPath] }),
                    ],
                    image: "babojubot-runner",
                    owner: "owner-test",
                    relay: relayHub,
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
            // 만드는 명령의 닫힘을 확인하지 못하면 컨테이너를 지우지 않아, 끝은 지우기 몫 없는 실행의 끝 상한 안에 온다.
            runEndMs
          )
      );
      attempt.end();
      const exit = await folders.wait(
        folders.observe(attempt.done, "the run did not finish"),
        "PROVIDER_RUN_DONE"
      );
      expect(exit).toMatchObject({ broken: true, ended: false });
      expect(exit.causes).toContain("CREATION_UNCONFIRMED");
      const verbs = await folders.step("PROCESS_STOP_IO", async () =>
        (await readFile(path.join(root, "calls.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map((line) => (JSON.parse(line) as { args: string[] }).args[0])
      );
      expect(verbs).not.toContain("rm");
    }
  );
});
