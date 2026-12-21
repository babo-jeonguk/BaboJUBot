import { watch, type FSWatcher } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { neverAborted } from "@babojubot/process/test-cleanup";
import { testFolders } from "@babojubot/process/testing";
import { containerRunEndMs, startProcess, usersEnded } from "./process.ts";
import { sharedRelayHub } from "./shared-relay-hub-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 사용 끝 시험의 폴더가 만들어지기까지. */
    PROCESS_USERS_FOLDER: Record<string, never>;
    /** 사용 끝 시험이 가짜 docker의 설정을 쓰는 단계. */
    PROCESS_USERS_IO: Record<string, never>;
    /** 가짜 docker의 지우기가 시험에 닿기까지. */
    PROCESS_USERS_REMOVAL: Record<string, never>;
    /** 실행 시도가 설비를 더 쓰지 않게 되기까지. */
    PROCESS_USERS_ENDED: Record<string, never>;
    /** 실행 시도가 끝나기까지. */
    PROCESS_USERS_DONE: Record<string, never>;
  }
}

const folders = testFolders({ tier: "process" });
const relayHub = sharedRelayHub(folders);
const fakeDocker = path.resolve("test-fixtures", "fake-docker.mjs");

// 가짜 docker의 지우기는 시험의 폴더에 알린 뒤 시험이 놓아 줄 때까지 기다린다. 그래서 지우기가 도는 동안의 신호를 시간 없이 본다.
it("tells that a container run's users ended after its frames are handled, without waiting for the container's removal", async () => {
  const root = await folders.within(
    folders.make("babojubot-users-"),
    "PROCESS_USERS_FOLDER"
  );
  const hold = path.join(root, "rm-hold");
  await folders.step("PROCESS_USERS_IO", () => mkdir(hold));
  // 감시를 닫는 일은 기다림이 없어 복원으로 맡긴다. 이 폴더에 처음 생기는 것은 지우기가 쓰는 `asked`다.
  const watching: { watcher?: FSWatcher } = {};
  folders.restore(() => {
    watching.watcher?.close();
  }, "the removal watch");
  watching.watcher = watch(hold);
  const removalAsked = folders.observe(watching.watcher, "change");
  const frameGate = folders.gate();
  const frames: unknown[] = [];
  let run!: ReturnType<typeof startProcess>;
  const finished = folders.acquire(
    (stop) => {
      run = startProcess({
        command: ["unused"],
        args: ["-e", "console.log(JSON.stringify({ n: 1 }));"],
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
          relay: { identity: { organizationId: "users-test" }, required: [] },
        },
        onFrame: async (frame) => {
          frames.push(frame);
          await frameGate.wait(neverAborted);
        },
      });
      stop.addEventListener("abort", () => run.end(), { once: true });
      run.endInput();
      return run.done;
    },
    "ends by itself",
    "a container run",
    { cancel: { endMs: containerRunEndMs } }
  );
  let ended = false;
  const users = folders.observe(
    usersEnded(run).then(() => {
      ended = true;
    }),
    "the run's users ended"
  );
  const [done] = await Promise.all([
    folders.within(finished, "PROCESS_USERS_DONE"),
    (async () => {
      await folders.wait(removalAsked, "PROCESS_USERS_REMOVAL");
      // 지우기는 시작했지만 프레임 처리가 아직 돈다.
      expect(frames).toEqual([{ n: 1 }]);
      expect(ended).toBe(false);
      frameGate.open();
      await folders.wait(users, "PROCESS_USERS_ENDED");
      await folders.step("PROCESS_USERS_IO", () =>
        writeFile(path.join(hold, "released"), "")
      );
    })(),
  ]);
  expect(done).toEqual(expect.objectContaining({ broken: false, ended: true }));
});
