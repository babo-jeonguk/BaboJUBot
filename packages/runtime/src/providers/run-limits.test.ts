import { only } from "@babojubot/contracts/testing";
import { createLateWork, realClock } from "@babojubot/process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { acquireLifelines } from "@babojubot/process/lifelines";
import { lifelineHolder } from "@babojubot/process/test-cleanup";
import {
  entryState,
  watchDiagnostics,
  manualClock,
} from "@babojubot/process/test-support";
import {
  failureOf,
  needs,
  neverAborted,
  testFolders,
} from "@babojubot/process/testing";
import { expect, it, vi } from "vitest";
import { runtimeFakes } from "./fake-programs-support.ts";
import { AskAgain, EventFeed, EventStreamEnded } from "./opencode-events.ts";
import type { OpenRelay, RelayHub } from "./relay.ts";
import { frameHandlingLimitMs, relayCloseLimitMs } from "./run-limits.ts";
import { RuntimeFailure } from "./runtime-failure.ts";
import { sharedRelayHub } from "./shared-relay-hub-support.ts";
import { startProcess } from "./start-process.ts";
import { providerOwnership } from "./test-folders.ts";
import { containerRunEndMs, runEndMs } from "./end-limits-support.ts";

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
const folders = testFolders({ tier: "process" });
const fake = runtimeFakes(folders);
const providers = providerOwnership(folders);
const relayHub = sharedRelayHub(folders);

const place = () =>
  folders.within(folders.make("babojubot-limits-"), "RUN_LIMITS_FOLDER");
const recordsIn = (home: string) =>
  folders.step("RUN_LIMITS_IO", () => readdir(path.join(home, "processes")));
/** 남은 microtask와 타이머를 시험이 다 돌리게 한다. 제품의 시한은 `clock`에 걸려 있어 이것과 상관없다. */
const drainable = () => {
  folders.restore(() => {
    vi.useRealTimers();
  }, "restoring the real clock");
  vi.useFakeTimers();
};
const quietErrors = () => {
  const error = watchDiagnostics(folders, "error");
  return () => error.seen();
};

/** 빌린 hub로 도는 컨테이너 실행. `closeBy`가 있으면 실행은 중계의 닫기 대신 그것을 부른다. */
async function container({
  mounts = [],
  closeBy = (close) => close(),
}: {
  mounts?: { source: string; path: string; writable: boolean }[];
  closeBy?: (close: OpenRelay["close"]) => Promise<void>;
} = {}) {
  const root = await place();
  const opened: { directory: string; closing?: Promise<void> }[] = [];
  const relay: RelayHub = {
    ...relayHub,
    open(input) {
      const lent = relayHub.open(input);
      const seen: (typeof opened)[number] = { directory: lent.directory };
      opened.push(seen);
      return {
        ...lent,
        close: () => (seen.closing = closeBy(lent.close)),
      };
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
    lateWork: createLateWork({ clock: realClock }),
  };
  return {
    root,
    /** 실행이 연 중계와, 실행이 부른 그 닫기. */
    opened,
    options: {
      record: { home: root, folders: [] },
      command: ["unused"] as [string],
      args: ["-e", ""],
      cwd: root,
      env: {},
      onFrame: async () => {},
      clock: realClock,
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
    const { root, options } = await container({
      // 실제 닫기는 시험의 정리가 한다.
      closeBy: (close) => {
        folders.own(close, "the relay's real close");
        return new Promise(() => {});
      },
    });
    const held = lifelineHolder(
      lifelines,
      child,
      'require("node:fs").writeSync(3, "connected\\n");'
    );
    folders.own(held.end, child);
    // 자식이 연결을 쥔 뒤에 대표만 끝난다.
    const leader = `const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`${held.code} setInterval(() => {}, 1000);`)}], { stdio: ["ignore", "ignore", "ignore", "pipe"] });
      child.stdio[3].once("data", () => process.exit(0));`;
    const run = providers.ownBrokenRun(
      () => startProcess({ ...options, args: ["-e", leader], clock }),
      // 가짜 docker는 컨테이너를 바로 지운다.
      runEndMs + relayCloseLimitMs
    );
    await folders.step("RUN_LIMITS_TIMER", () =>
      clock.whenScheduled(relayCloseLimitMs)
    );
    await lifelines.answers(child);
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
    const { root, options, opened } = await container({
      mounts: [{ source: "/with,comma", path: "/workspace", writable: false }],
    });
    await folders.step("RUN_LIMITS_IO", () =>
      writeFile(path.join(root, "calls.jsonl"), "")
    );
    expect(() =>
      providers.ownRun(() => startProcess(options), containerRunEndMs)
    ).toThrow(
      failureOf(RuntimeFailure, { code: "CONTAINER_MOUNT_PATH_COMMA" })
    );
    expect(opened).toEqual([
      { directory: expect.any(String), closing: expect.any(Promise) },
    ]);
    const relay = only(opened, "the relay the run opened");
    await folders.step("RUN_LIMITS_RELAY", async () => relay.closing);
    expect(entryState(relay.directory)).toBe("absent");
    expect(await recordsIn(root)).toEqual([]);
    // 만들라고 한 적 없는 컨테이너는 지우라고도 하지 않는다.
    expect(
      await folders.step("RUN_LIMITS_IO", () =>
        readFile(path.join(root, "calls.jsonl"), "utf8")
      )
    ).toBe("");
  }
);

it(
  "leaves the end of what it opened for a program that did not launch to the late work, even once closing began",
  needs("docker-isolation"),
  async () => {
    const held = folders.gate();
    const { options } = await container({
      mounts: [{ source: "/with,comma", path: "/workspace", writable: false }],
      closeBy: async (close) => {
        await held.wait(neverAborted);
        await close();
      },
    });
    const { lateWork } = options.container.settings;
    lateWork.beginClose();
    expect(() =>
      providers.ownRun(() => startProcess(options), containerRunEndMs)
    ).toThrow(
      failureOf(RuntimeFailure, { code: "CONTAINER_MOUNT_PATH_COMMA" })
    );
    const order: string[] = [];
    const ended = folders.observe(
      lateWork.ended().then((left) => order.push(`ended ${left.length}`)),
      "the end of the cleanup"
    );
    await folders.wait(held.arrived, "RUN_LIMITS_RELAY");
    order.push("closes");
    held.open();
    await folders.wait(ended, "RUN_LIMITS_RELAY");
    expect(order).toEqual(["closes", "ended 0"]);
  }
);

it("ends as failed when asking what else it received throws", async () => {
  const logged = quietErrors();
  const home = await place();
  const feedBroke = Object.assign(new Error("the feed broke"), {
    code: "FEED_BROKE",
  });
  const run = providers.ownBrokenRun(
    () =>
      startProcess({
        record: { home, folders: [] },
        command: [process.execPath, "-e", ""],
        args: [],
        cwd: home,
        env: { PATH: process.env.PATH },
        onFrame: async () => {},
        alsoHandling: () => {
          throw feedBroke;
        },
        clock: realClock,
      }),
    runEndMs
  );
  expect(
    await folders.wait(
      folders.observe(run.done, "the run did not finish"),
      "RUN_LIMITS_DONE"
    )
  ).toMatchObject({ broken: true, ended: false, causes: ["FEED_BROKE"] });
  expect(logged()).toEqual([
    { event: "provider.frames-unhandled", cause: "FEED_BROKE" },
  ]);
});

it("ends without the frame that is never handled, hands on no later one, and keeps its record", async () => {
  const logged = quietErrors();
  const clock = manualClock();
  const home = await place();
  const stuck = Promise.withResolvers<void>();
  const handed: unknown[] = [];
  const asked = Promise.withResolvers<void>();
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
        alsoHandling: () => {
          asked.resolve();
          return undefined;
        },
        clock,
      }),
    runEndMs
  );
  // 늦은 처리가 끝나야 실행의 쓰는 쪽이 끝난다.
  folders.own(async () => stuck.resolve(), "the stuck frame");
  await folders.step("RUN_LIMITS_TIMER", () => asked.promise);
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
  drainable();
  stuck.resolve();
  await vi.runAllTimersAsync();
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
  const asked = Promise.withResolvers<void>();
  const run = providers.ownBrokenRun(
    () =>
      startProcess({
        record: { home, folders: [] },
        command: [process.execPath, "-e", ""],
        args: [],
        cwd: home,
        env: { PATH: process.env.PATH },
        onFrame: async () => {},
        alsoHandling: () => {
          asked.resolve();
          return feed;
        },
        clock,
      }),
    runEndMs
  );
  await folders.step("RUN_LIMITS_TIMER", () => asked.promise);
  clock.advance(frameHandlingLimitMs);
  expect(
    await folders.wait(
      folders.observe(run.done, "the run did not finish"),
      "RUN_LIMITS_DONE"
    )
  ).toMatchObject({ ended: false, causes: ["FRAMES_NOT_HANDLED"] });
  first.open();
  expect(await folders.rejection(ended, "RUN_LIMITS_EVENT")).toBeInstanceOf(
    EventStreamEnded
  );
  expect(handed).toEqual([{ id: 1 }]);
  expect(logged()).toEqual([
    { event: "provider.frames-unhandled", cause: "FRAMES_NOT_HANDLED" },
  ]);
});
