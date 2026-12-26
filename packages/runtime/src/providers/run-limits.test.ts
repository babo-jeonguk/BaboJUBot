import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { acquireLifelines } from "@babojubot/process/lifelines";
import { lifelineHolder } from "@babojubot/process/test-cleanup";
import {
  entryState,
  loggedDiagnostics,
  manualClock,
} from "@babojubot/process/test-support";
import {
  failureOf,
  needs,
  neverAborted,
  ownedSpy,
  testFolders,
} from "@babojubot/process/testing";
import { expect, it, vi } from "vitest";
import { runtimeFakes } from "./fake-programs-support.ts";
import { AskAgain, EventFeed, EventStreamEnded } from "./opencode-events.ts";
import { containerRunUsersMs, runEndMs } from "./process.ts";
import type { OpenRelay, RelayHub } from "./relay.ts";
import { frameHandlingLimitMs, relayCloseLimitMs } from "./run-limits.ts";
import { RuntimeFailure } from "./runtime-failure.ts";
import { sharedRelayHub } from "./shared-relay-hub-support.ts";
import { startProcess } from "./start-process.ts";
import { providerOwnership } from "./test-folders.ts";
import { relayDrained, usersEnded, type ProcessUse } from "./users-ended.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 실행을 기록할 폴더가 만들어지기까지. */
    RUN_LIMITS_FOLDER: Record<string, never>;
    /** 폴더와 가짜 docker의 기록을 읽고 쓰기까지. */
    RUN_LIMITS_IO: Record<string, never>;
    /** 실행이 그 시한을 재기 시작하기까지. */
    RUN_LIMITS_TIMER: Record<string, never>;
    /** 실행이 끝나기까지. */
    RUN_LIMITS_DONE: Record<string, never>;
    /** 첫 이벤트의 처리가 시작되기까지, 또는 이벤트 흐름이 끝나기까지. */
    RUN_LIMITS_EVENT: Record<string, never>;
    /** 중계가 닫히기까지. */
    RUN_LIMITS_RELAY: Record<string, never>;
  }
}

vi.mock("@babojubot/process", async (original) =>
  (await import("./test-folders.ts")).owningLaunchTree(await original())
);
/** 실행마다, 출력이 닫힌 뒤 프레임의 처리를 기다리기 시작하면 서는 약속. */
const finishings = vi.hoisted(() => new WeakMap<object, Promise<ProcessUse>>());
vi.mock("./users-ended.ts", async (original) => {
  const real = await original<typeof import("./users-ended.ts")>();
  return {
    ...real,
    recordProcessUsers: (
      ...args: Parameters<typeof real.recordProcessUsers>
    ) => {
      finishings.set(args[0], args[2]);
      real.recordProcessUsers(...args);
    },
  };
});

const folders = testFolders({ tier: "process" });
const fake = runtimeFakes(folders);
const providers = providerOwnership(folders);
const relayHub = sharedRelayHub(folders);

const place = () =>
  folders.within(folders.make("babojubot-limits-"), "RUN_LIMITS_FOLDER");
const recordsIn = (home: string) =>
  folders.step("RUN_LIMITS_IO", () => readdir(path.join(home, "processes")));
const quietErrors = () => {
  const error = ownedSpy(folders, () =>
    vi.spyOn(console, "error")
  ).mockImplementation(() => {});
  return () => loggedDiagnostics(error.mock.calls);
};

/** 빌린 hub가 연 중계를 `opened`에 넘긴다. */
async function container(
  opened: (relay: OpenRelay) => void,
  mounts: { source: string; path: string; writable: boolean }[] = []
) {
  const root = await place();
  const relay: RelayHub = {
    ...relayHub,
    open(input) {
      const relay = relayHub.open(input);
      opened(relay);
      return relay;
    },
  };
  const settings = {
    docker: [
      ...fake("fake-docker.mjs"),
      root,
      JSON.stringify({ node: [process.execPath] }),
    ] as [string, ...string[]],
    image: "babojubot-runner",
    owner: "owner-test",
    relay,
  };
  return {
    root,
    options: {
      record: { home: root, folders: [] },
      command: ["unused"] as [string],
      args: ["-e", ""],
      cwd: root,
      env: {},
      onFrame: async () => {},
      container: {
        settings,
        mounts,
        labels: {},
        program: "node" as const,
        env: {},
        relay: { identity: { organizationId: "limits-test" }, required: [] },
      },
    },
  };
}

it(
  "goes on to stop the programs when its relay does not close",
  needs("docker-isolation"),
  async () => {
    const logged = quietErrors();
    const clock = manualClock();
    const lifelines = await acquireLifelines(folders);
    const child = "run-limits-child";
    const { root, options } = await container((relay) => {
      const close = relay.close;
      // 실제 닫기는 시험의 정리가 한다.
      relay.close = () => {
        folders.own(close, "the relay's real close");
        return new Promise(() => {});
      };
    });
    const held = lifelineHolder(
      lifelines,
      child,
      path.join(root, "child.pid"),
      'require("node:fs").writeSync(3, "connected\\n");'
    );
    folders.own(held.end, child);
    // 자식이 연결을 쥔 뒤에 대표만 끝난다.
    const leader = `const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`${held.code} setInterval(() => {}, 1000);`)}], { stdio: ["ignore", "ignore", "ignore", "pipe"] });
      child.stdio[3].once("data", () => process.exit(0));`;
    const run = providers.ownBrokenRun(
      () => startProcess({ ...options, args: ["-e", leader], clock }),
      // 가짜 docker는 컨테이너를 바로 지운다.
      containerRunUsersMs
    );
    await folders.step("RUN_LIMITS_TIMER", () =>
      clock.whenScheduled(relayCloseLimitMs)
    );
    expect(lifelines.open(child)).toBe(true);
    clock.advance(relayCloseLimitMs);
    await lifelines.closed(child);
    expect(
      await folders.wait(
        folders.observe(run.done, "the run did not finish"),
        "RUN_LIMITS_DONE"
      )
    ).toMatchObject({
      code: 0,
      broken: true,
      ended: true,
      causes: ["RELAY_NOT_CLOSED"],
    });
    expect(
      (await recordsIn(root)).filter((name) => name.endsWith(".json"))
    ).toEqual([]);
    expect(logged()).toEqual([
      { event: "relay.close-failed", cause: "RELAY_NOT_CLOSED" },
    ]);
  }
);

it(
  "closes the relay it opened when the program cannot be launched",
  needs("docker-isolation"),
  async () => {
    let relay: OpenRelay | undefined;
    const { root, options } = await container(
      (opened) => {
        relay = opened;
      },
      [{ source: "/with,comma", path: "/workspace", writable: false }]
    );
    await folders.step("RUN_LIMITS_IO", () =>
      writeFile(path.join(root, "calls.jsonl"), "")
    );
    expect(() => startProcess(options)).toThrow(
      failureOf(RuntimeFailure, { code: "CONTAINER_MOUNT_PATH_COMMA" })
    );
    await folders.step("RUN_LIMITS_RELAY", () => relayDrained(relay!));
    expect(entryState(relay!.directory)).toBe("absent");
    expect(await recordsIn(root)).toEqual([]);
    // 만들라고 한 적 없는 컨테이너는 지우라고도 하지 않는다.
    expect(
      await folders.step("RUN_LIMITS_IO", () =>
        readFile(path.join(root, "calls.jsonl"), "utf8")
      )
    ).toBe("");
  }
);

it("ends without the frame that is never handled, hands on no later one, and keeps its record", async () => {
  const logged = quietErrors();
  const clock = manualClock();
  const home = await place();
  const stuck = Promise.withResolvers<void>();
  const handed: unknown[] = [];
  const run = providers.ownBrokenRun(
    () =>
      startProcess({
        record: { home, folders: [] },
        command: [process.execPath, "-e", 'console.log("1\\n2")'],
        args: [],
        cwd: home,
        env: { PATH: process.env.PATH },
        onFrame: (frame) => {
          handed.push(frame);
          return stuck.promise;
        },
        clock,
      }),
    runEndMs
  );
  // 늦은 처리가 끝나야 실행의 쓰는 쪽이 끝난다.
  folders.own(async () => stuck.resolve(), "the stuck frame");
  // 출력 닫기의 시한도 10초라, 타이머만 보면 그것과 가리지 못한다.
  expect(
    await folders.step("RUN_LIMITS_TIMER", () => finishings.get(run)!)
  ).toMatchObject({ stopped: true, outputClosed: true });
  clock.advance(frameHandlingLimitMs);
  await folders.wait(
    folders.observe(run.exited, "the run did not tell of its exit"),
    "RUN_LIMITS_DONE"
  );
  expect(
    await folders.wait(
      folders.observe(run.done, "the run did not finish"),
      "RUN_LIMITS_DONE"
    )
  ).toMatchObject({
    code: 0,
    broken: true,
    ended: false,
    causes: ["FRAMES_NOT_HANDLED"],
  });
  expect(await recordsIn(home)).toHaveLength(1);
  expect(logged()).toEqual([
    { event: "provider.frames-unhandled", cause: "FRAMES_NOT_HANDLED" },
  ]);
  stuck.resolve();
  await folders.step("RUN_LIMITS_DONE", () => usersEnded(run));
  expect(handed).toEqual([1]);
});

it("hands on no event it already received once the limit for handling them passed", async () => {
  const logged = quietErrors();
  const clock = manualClock();
  const home = await place();
  // 한 조각에 함께 온 두 이벤트: 둘째는 더 읽지 않아도 넘어갈 수 있다.
  const events = [1, 2].map((id) => `data: ${JSON.stringify({ id })}\n\n`);
  const feed = new EventFeed(
    new Blob([events.join("")]).stream(),
    new AskAgain()
  );
  const first = folders.gate();
  const handed: unknown[] = [];
  const ended = folders.acquire(
    () =>
      feed.follow(async (event) => {
        handed.push(event);
        await first.wait(neverAborted);
        return "more";
      }),
    "ends by itself",
    "the event feed"
  );
  await folders.wait(first.arrived, "RUN_LIMITS_EVENT");
  const run = providers.ownBrokenRun(
    () =>
      startProcess({
        record: { home, folders: [] },
        command: [process.execPath, "-e", ""],
        args: [],
        cwd: home,
        env: { PATH: process.env.PATH },
        onFrame: async () => {},
        alsoHandling: () => feed,
        clock,
      }),
    runEndMs
  );
  expect(
    await folders.step("RUN_LIMITS_TIMER", () => finishings.get(run)!)
  ).toMatchObject({ stopped: true, outputClosed: true });
  clock.advance(frameHandlingLimitMs);
  expect(
    await folders.wait(
      folders.observe(run.done, "the run did not finish"),
      "RUN_LIMITS_DONE"
    )
  ).toMatchObject({ ended: false, causes: ["FRAMES_NOT_HANDLED"] });
  first.open();
  await folders.step("RUN_LIMITS_DONE", () => usersEnded(run));
  expect(await folders.rejection(ended, "RUN_LIMITS_EVENT")).toBeInstanceOf(
    EventStreamEnded
  );
  expect(handed).toEqual([{ id: 1 }]);
  expect(logged()).toEqual([
    { event: "provider.frames-unhandled", cause: "FRAMES_NOT_HANDLED" },
  ]);
});
