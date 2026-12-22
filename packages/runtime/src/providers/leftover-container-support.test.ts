import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { runCommand } from "@babojubot/process";
import { failureOf, testFolders } from "@babojubot/process/testing";
import {
  manualClock,
  stageTierMs,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import type { ContainerSettings } from "./container.ts";
import {
  LeftoverContainerFailure,
  leftoverContainer,
  leftoverContainers,
} from "./leftover-container-support.ts";
import { sharedRelayHub } from "./shared-relay-hub-support.ts";
import { stderrJsonLines } from "./test-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 가짜 docker의 기록 폴더가 만들어지기까지. */
    LEFTOVER_TEST_FOLDER: Record<string, never>;
    /** 가짜 docker의 기록을 읽는 단계. */
    LEFTOVER_TEST_IO: Record<string, never>;
    /** 남은 컨테이너가 서거나 서지 못하기까지. */
    LEFTOVER_TEST_CONTAINER: Record<string, never>;
    /** 남은 컨테이너 목록 확인의 실패를 받는 단계. */
    LEFTOVER_TEST_LIST: Record<string, never>;
    /** 남은 컨테이너 대역 docker를 직접 부르는 단계. */
    LEFTOVER_TEST_ARGUMENTS: Record<string, never>;
    /** 수동 시계 회차가 남은 컨테이너의 시작 결과를 받기까지(실제 시계). */
    LEFTOVER_TEST_STARTED: Record<string, never>;
  }
}

const folders = testFolders({ tier: "process" });
const relay = sharedRelayHub(folders);

/** 가짜 docker는 `run`의 마지막 인수(`sleep`의 `300`)를 프로그램 이름으로 받는다. 그 이름이 없으면 띄우지 못한다. */
async function fakeDocker(
  starts: boolean | { exitCode: number; stderr: string }
) {
  const state = await folders.within(
    folders.make("babojubot-leftover-"),
    "LEFTOVER_TEST_FOLDER"
  );
  const programs =
    typeof starts === "object"
      ? {
          "300": [
            process.execPath,
            "-e",
            `process.stderr.write(${JSON.stringify(starts.stderr)}, () => process.exit(${starts.exitCode}))`,
          ],
        }
      : starts
        ? { "300": [process.execPath, "-e", 'console.log("started")'] }
        : {};
  const settings: ContainerSettings = {
    docker: [
      process.execPath,
      path.resolve("test-fixtures/fake-docker.mjs"),
      state,
      JSON.stringify(programs),
    ],
    image: "babojubot-runner-test",
    owner: "owner-test",
    relay,
  };
  /** `run`을 뺀 docker 명령들(지우기·확인). */
  const removals = async () =>
    (
      await folders.step("LEFTOVER_TEST_IO", () =>
        readFile(path.join(state, "calls.jsonl"), "utf8")
      )
    )
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { args: string[] }).args)
      .filter(([verb]) => verb !== "run");
  return { settings, removals };
}

// 시험 대상 회차의 정리가 끝난 뒤 바깥 소유자가 기록을 읽는다: 사슬 뒤에 얻은 공용 자원은 사슬보다 먼저 놓일 수 없다.
it("starts two leftover containers in one test within one cleanup's length and removes each by its name", async () => {
  const docker = await fakeDocker(true);
  const rounds = testedRoundsOn(folders, manualClock(), "process");
  const started = ["leftover-first", "leftover-second"].map((name) =>
    leftoverContainer(rounds.owner, docker.settings, name, "another folder")
  );
  for (const container of started)
    expect(
      await folders.wait(
        folders.observe(
          rounds.owner.within(container, "LEFTOVER_TEST_CONTAINER"),
          "the leftover container's start"
        ),
        "LEFTOVER_TEST_STARTED"
      )
    ).toBe("started");
  expect(await rounds.settle()).toEqual([]);
  // 두 사슬의 정리는 함께 돌아 명령의 차례가 정해지지 않는다.
  const removals = await docker.removals();
  expect(removals).toHaveLength(4);
  expect(removals).toEqual(
    expect.arrayContaining([
      ["rm", "-f", "leftover-first"],
      ["container", "inspect", "leftover-first"],
      ["rm", "-f", "leftover-second"],
      ["container", "inspect", "leftover-second"],
    ])
  );
});

// 만든 응답만 잃었을 수 있어, 띄우지 못한 이름도 정리가 지워 본다.
it("removes a leftover container by its name when its start failed", async () => {
  const docker = await fakeDocker(false);
  const rounds = testedRoundsOn(folders, manualClock(), "process");
  const failing = leftoverContainer(
    rounds.owner,
    docker.settings,
    "leftover-unstarted",
    "another folder"
  );
  expect(
    await folders.wait(
      folders.observe(
        rounds.owner.rejection(failing, "LEFTOVER_TEST_CONTAINER"),
        "the leftover container's refused start"
      ),
      "LEFTOVER_TEST_STARTED"
    )
  ).toEqual(
    failureOf(LeftoverContainerFailure, {
      code: "NOT_STARTED",
      container: "leftover-unstarted",
    })
  );
  expect(await rounds.settle()).toEqual([]);
  expect(await docker.removals()).toEqual([
    ["rm", "-f", "leftover-unstarted"],
    ["container", "inspect", "leftover-unstarted"],
  ]);
});

it("keeps the docker result of a start that failed", async () => {
  const docker = await fakeDocker({
    exitCode: 23,
    stderr: "Error response from daemon: no such image\n",
  });
  const rounds = testedRoundsOn(folders, manualClock(), "process");
  const failing = leftoverContainer(
    rounds.owner,
    docker.settings,
    "leftover-failed-start",
    "another folder"
  );
  expect(
    await folders.wait(
      folders.observe(
        rounds.owner.rejection(failing, "LEFTOVER_TEST_CONTAINER"),
        "the leftover container's refused start"
      ),
      "LEFTOVER_TEST_STARTED"
    )
  ).toEqual(
    failureOf(LeftoverContainerFailure, {
      code: "NOT_STARTED",
      container: "leftover-failed-start",
      detail: {
        code: "NOT_STARTED",
        container: "leftover-failed-start",
        exitCode: 23,
        signal: null,
        stderr: "Error response from daemon: no such image\n",
      },
    })
  );
  expect(await rounds.settle()).toEqual([]);
});

it("keeps the docker result of a listing that failed", async () => {
  const owner = "leftover-list-owner";
  const settings: ContainerSettings = {
    docker: [
      process.execPath,
      path.resolve("test-fixtures/fake-docker-leftover.ts"),
      owner,
    ],
    image: "babojubot-runner-test",
    owner,
    relay,
  };
  const leftovers = await leftoverContainers(folders, settings);
  const listed = await folders
    .wait(
      folders.observe(leftovers.others(), "the other leftover list"),
      "LEFTOVER_TEST_LIST"
    )
    .then(
      () => undefined,
      (failure: unknown) => failure
    );
  expect(listed).toEqual(
    failureOf(LeftoverContainerFailure, {
      code: "NOT_LISTED",
      container: "leftover-list-owner-other",
      detail: {
        code: "NOT_LISTED",
        container: "leftover-list-owner-other",
        exitCode: 31,
        signal: null,
        stderr: "Error response from daemon: cannot list\n",
      },
    })
  );
});

it("refuses a leftover list of another owner as an unsupported request", async () => {
  const command = [
    "ps",
    "-aq",
    "--filter",
    "label=babojubot.owner=another-owner",
  ];
  const run = await folders.step(
    "LEFTOVER_TEST_ARGUMENTS",
    (signal) =>
      runCommand(
        process.execPath,
        [
          path.resolve("test-fixtures/fake-docker-leftover.ts"),
          "leftover-list-owner",
          ...command,
        ],
        {
          limitMs: stageTierMs.step,
          maxOutputBytes: 64 * 1024,
          signal,
        }
      ),
    { cancel: { endMs: stageTierMs.step } }
  );
  expect(run.code).toBe(64);
  expect(stderrJsonLines(run.stderr)).toEqual([
    { code: "FAKE_DOCKER_UNSUPPORTED", args: command },
  ]);
});
