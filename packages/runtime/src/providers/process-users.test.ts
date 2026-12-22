import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { hasErrorCode, orIfMissing } from "@babojubot/contracts";
import { neverAborted } from "@babojubot/process/test-cleanup";
import { testFolders } from "@babojubot/process/testing";
import { containerRunEndMs, startProcess } from "./process.ts";
import { usersEnded } from "./users-ended.ts";
import type { RelayHub } from "./relay.ts";
import { watchedFolder } from "./test-support.ts";
import {
  sharedRelayHub,
  sharedRelayHubWithHeldTools,
  sharedRelayHubWithoutToolsEnd,
} from "./shared-relay-hub-support.ts";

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
    /** 받은 프레임의 처리가 끝나기까지. */
    PROCESS_USERS_FRAME: Record<string, never>;
  }
}

const folders = testFolders({ tier: "process" });
const relayHub = sharedRelayHub(folders);
const relayHubWithoutToolsEnd = sharedRelayHubWithoutToolsEnd(folders);
const heldTools = sharedRelayHubWithHeldTools(folders);
const fakeDocker = path.resolve("test-fixtures", "fake-docker.mjs");

// 프로그램은 중계의 도구 경로에 한 번 묻고 나서 프레임을 낸다.
const askingTools = [
  "-e",
  [
    'const http = require("node:http"), path = require("node:path");',
    'const mount = JSON.parse(process.env.FAKE_DOCKER_MOUNTS).find((m) => m.target === "/run/babojubot");',
    'http.get({ socketPath: path.join(mount.source, "tools.sock"), path: "/api/tools/mcp" }, (answer) => {',
    "  answer.resume();",
    '  answer.on("end", () => console.log(JSON.stringify({ n: 1 })));',
    "});",
  ].join("\n"),
];

/** 가짜 docker의 지우기는 시험의 폴더에 알린 뒤 시험이 놓아 줄 때까지 기다린다. 그래서 지우기가 도는 동안의 신호를 시간 없이 본다. */
async function containerScene(relay: RelayHub) {
  const root = await folders.within(
    folders.make("babojubot-users-"),
    "PROCESS_USERS_FOLDER"
  );
  const hold = path.join(root, "rm-hold");
  await folders.step("PROCESS_USERS_IO", () => mkdir(hold));
  // 지우기가 시작했다는 증거는 가짜 docker의 `rm`이 쓰는 `asked`다.
  const holdWatch = watchedFolder(folders, hold, "the removal watch");
  const frameGate = folders.gate();
  const handled = folders.signal();
  const frames: unknown[] = [];
  let run!: ReturnType<typeof startProcess>;
  const seen = {
    done: false,
    ended: false,
    endedAfterDone: false,
    toolsReleased: false,
    toolsReleasedAtNotice: false,
    handled: false,
    handledAtNotice: false,
  };
  const finished = folders.acquire(
    (stop) => {
      run = startProcess({
        command: ["unused"],
        args: askingTools,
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
            relay,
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
          seen.handled = true;
          handled.fire();
        },
      });
      stop.addEventListener("abort", () => run.end(), { once: true });
      run.endInput();
      return run.done.then((result) => {
        seen.done = true;
        return result;
      });
    },
    "ends by itself",
    "a container run",
    { cancel: { endMs: containerRunEndMs } }
  );
  const users = folders.observe(
    usersEnded(run).then(() => {
      seen.ended = true;
      seen.endedAfterDone = seen.done;
      seen.toolsReleasedAtNotice = seen.toolsReleased;
      seen.handledAtNotice = seen.handled;
    }),
    "the run's users ended"
  );
  return {
    frames,
    seen,
    users,
    removalAsked: () =>
      holdWatch.until(
        () =>
          folders.step("PROCESS_USERS_IO", () =>
            orIfMissing(
              async () => {
                await stat(path.join(hold, "asked"));
                return true;
              },
              hasErrorCode("ENOENT"),
              false
            )
          ),
        "PROCESS_USERS_REMOVAL"
      ),
    finished,
    openFrames: () => frameGate.open(),
    handled: () => folders.wait(handled.arrived, "PROCESS_USERS_FRAME"),
    markToolsReleased: () => {
      seen.toolsReleased = true;
    },
    releaseRemoval: () =>
      folders.step("PROCESS_USERS_IO", () =>
        writeFile(path.join(hold, "released"), "")
      ),
  };
}

// Windows는 Docker 격리를 지원하지 않는다(docs/providers.md 격리 실행).
it.skipIf(process.platform === "win32")(
  "tells that a container run's users ended after its frames are handled, without waiting for the container's removal",
  async () => {
    const scene = await containerScene(relayHub);
    const [done] = await Promise.all([
      folders.within(scene.finished, "PROCESS_USERS_DONE"),
      (async () => {
        await scene.removalAsked();
        // 지우기는 시작했지만 프레임 처리가 아직 돈다. 알림이 처리 끝을 기다렸는지는 알림 쪽 기록(handledAtNotice)이 보인다.
        expect(scene.frames).toEqual([{ n: 1 }]);
        scene.openFrames();
        await folders.wait(scene.users, "PROCESS_USERS_ENDED");
        expect(scene.seen.handledAtNotice).toBe(true);
        await scene.releaseRemoval();
      })(),
    ]);
    expect(done).toEqual(
      expect.objectContaining({ broken: false, ended: true })
    );
  }
);

// Windows는 Docker 격리를 지원하지 않는다(docs/providers.md 격리 실행).
it.skipIf(process.platform === "win32")(
  "tells that a container run's users ended only with the run's end when its relay's tools hook returns no promise",
  async () => {
    const scene = await containerScene(relayHubWithoutToolsEnd);
    const [done] = await Promise.all([
      folders.within(scene.finished, "PROCESS_USERS_DONE"),
      (async () => {
        await scene.removalAsked();
        scene.openFrames();
        await scene.handled();
        scene.markToolsReleased();
        await scene.releaseRemoval();
      })(),
    ]);
    await folders.wait(scene.users, "PROCESS_USERS_ENDED");
    expect(scene.seen).toEqual({
      done: true,
      ended: true,
      endedAfterDone: true,
      toolsReleased: true,
      toolsReleasedAtNotice: true,
      handled: true,
      handledAtNotice: true,
    });
    expect(done).toEqual(
      expect.objectContaining({ broken: false, ended: true })
    );
  }
);

// Windows는 Docker 격리를 지원하지 않는다(docs/providers.md 격리 실행).
// 도구 hook이 돌려준 일이 끝나지 않았으면 중계를 쓴 일이 남았다: 실행 시도가 끝나도 쓰는 쪽의 끝을 알리지 않는다.
it.skipIf(process.platform === "win32")(
  "does not tell that a container run's users ended while a tools request it started is still running",
  async () => {
    const scene = await containerScene(heldTools.hub);
    const [done] = await Promise.all([
      folders.within(scene.finished, "PROCESS_USERS_DONE"),
      (async () => {
        await scene.removalAsked();
        scene.openFrames();
        await scene.handled();
        await scene.releaseRemoval();
      })(),
    ]);
    scene.markToolsReleased();
    heldTools.openTools();
    await folders.wait(scene.users, "PROCESS_USERS_ENDED");
    expect(scene.seen).toEqual({
      done: true,
      ended: true,
      endedAfterDone: true,
      toolsReleased: true,
      toolsReleasedAtNotice: true,
      handled: true,
      handledAtNotice: true,
    });
    expect(done).toEqual(
      expect.objectContaining({ broken: false, ended: true })
    );
  }
);
