import { readCommand } from "@babojubot/process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { stageTierMs } from "@babojubot/process/test-support";
import { runnerVersion } from "./container.ts";
import { stderrJsonLines } from "./test-support.ts";
import {
  DockerFixtureFailure,
  fixtureRecipe,
  fixtureStopMs,
  prepareDockerFixture,
  removeDockerFixture,
  verifyDockerFixture,
  type PreparedDockerFixture,
} from "./docker-fixture-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 이미지 준비·대조·회수를 대역 엔진에서 돌리는 단계. */
    DOCKER_FIXTURE: Record<string, never>;
    /** 대역 엔진의 상태·인계물 파일을 읽고 쓰는 단계. */
    DOCKER_FIXTURE_FILE: Record<string, never>;
    /** 대역 이미지 엔진이 미지원 요청을 거절하는지 직접 부르는 단계. */
    DOCKER_FIXTURE_ARGUMENTS: Record<string, never>;
    /** 가짜 docker가 지원하지 않는 요청을 거절하는지 직접 부르는 단계. */
    FAKE_DOCKER_ARGUMENTS: Record<string, never>;
  }
}

const folders = testFolders({ tier: "quick" });

const base = "node:24-bookworm-slim";
const baseId = `sha256:${"a".repeat(64)}`;
const movedId = `sha256:${"b".repeat(64)}`;
const engineInfo = ["engine-1", "runner-host", "linux", "x86_64"];

type EngineState = {
  engine: string[];
  tags: Record<string, string>;
  images: Record<string, { labels: Record<string, string> }>;
  pull: Record<string, string>;
  dockerfile: string;
  fail?: Record<string, number>;
  moveBaseOnBuild?: string;
  keepOnRemove?: boolean;
  calls: string[][];
};

/** 대역 엔진 하나와 그 엔진을 부르는 docker 명령, 준비가 쓸 폴더. */
async function fakeEngine(start: Partial<EngineState> = {}) {
  const folder = await folders.within(
    folders.make("babojubot-docker-fixture-"),
    "DOCKER_FIXTURE_FILE"
  );
  const stateFile = path.join(folder, "state.json");
  const state: EngineState = {
    engine: engineInfo,
    tags: {},
    images: {},
    pull: { [base]: baseId },
    dockerfile: [
      `FROM ${base}`,
      "COPY entry.sh /usr/local/bin/babojubot-entry",
      "COPY relay.mjs /usr/local/lib/babojubot/relay.mjs",
      "RUN chmod 0755 /usr/local/bin/babojubot-entry",
      'LABEL babojubot.runner="2"',
      'ENTRYPOINT ["/usr/local/bin/babojubot-entry"]',
      "",
    ].join("\n"),
    calls: [],
    ...start,
  };
  await folders.step("DOCKER_FIXTURE_FILE", () =>
    writeFile(stateFile, JSON.stringify(state))
  );
  const workDir = await folders.within(
    folders.make("babojubot-docker-recipe-"),
    "DOCKER_FIXTURE_FILE"
  );
  return {
    docker: [
      process.execPath,
      path.resolve("test-fixtures", "fake-docker-images.ts"),
      stateFile,
    ],
    out: path.join(folder, "fixture.json"),
    folder,
    workDir,
    read: async (): Promise<EngineState> =>
      JSON.parse(
        await folders.step("DOCKER_FIXTURE_FILE", () =>
          readFile(stateFile, "utf8")
        )
      ),
    change: async (change: (state: EngineState) => void) => {
      const now: EngineState = JSON.parse(
        await folders.step("DOCKER_FIXTURE_FILE", () =>
          readFile(stateFile, "utf8")
        )
      );
      change(now);
      await folders.step("DOCKER_FIXTURE_FILE", () =>
        writeFile(stateFile, JSON.stringify(now))
      );
    },
  };
}

type Engine = Awaited<ReturnType<typeof fakeEngine>>;
type Run<T> = (signal: AbortSignal) => Promise<T>;
/** 준비·대조·회수 하나를 맡긴다: 멈추면 돌던 docker 명령 하나가 끝나는 길만 남는다. */
const owned = <T>(run: Run<T>, what: string) =>
  folders.acquire(run, "ends by itself", what, {
    cancel: { endMs: fixtureStopMs },
  });
const done = <T>(run: Run<T>, what: string) =>
  folders.within(owned(run, what), "DOCKER_FIXTURE");
/** 기대한 거절을 받는다(정리가 다시 알리지 않는다). */
const refusal = (run: Run<unknown>, what: string) =>
  folders.rejection(owned(run, what), "DOCKER_FIXTURE");
const preparing =
  (engine: Engine, invocation = "run-1"): Run<PreparedDockerFixture> =>
  (signal) =>
    prepareDockerFixture({
      docker: engine.docker,
      signal,
      base,
      invocation,
      workDir: engine.workDir,
      out: engine.out,
    });
const prepare = (engine: Engine, invocation?: string) =>
  done(preparing(engine, invocation), "the fixture preparation");
const verifying =
  (engine: Engine): Run<PreparedDockerFixture> =>
  (signal) =>
    verifyDockerFixture({ docker: engine.docker, signal, file: engine.out });
const handedOver = async (engine: Engine) =>
  (
    await folders.step("DOCKER_FIXTURE_FILE", () => readdir(engine.folder))
  ).includes("fixture.json");

it("builds the fixture on the pulled base and hands over what the engine confirms", async () => {
  const engine = await fakeEngine();
  const fixture = await prepare(engine);
  const recipe = await fixtureRecipe(base);
  const state = await engine.read();
  expect(fixture).toEqual({
    version: 1,
    invocation: "run-1",
    engine: "engine-1/runner-host",
    platform: "linux/x86_64",
    base,
    baseImageId: baseId,
    recipeDigest: recipe.digest,
    imageId: fixture.imageId,
    runner: runnerVersion,
  } satisfies PreparedDockerFixture);
  expect(state.images[fixture.imageId]).toEqual({
    labels: {
      "babojubot.fixture.recipe": recipe.digest,
      "babojubot.fixture.invocation": "run-1",
      "babojubot.runner": runnerVersion,
    },
  });
  expect(state.calls.map((call) => call.slice(0, 2))).toEqual([
    ["info", "--format"],
    ["image", "ls"],
    ["pull", base],
    ["image", "inspect"],
    ["build", "-q"],
    ["image", "inspect"],
    ["image", "inspect"],
  ]);
  expect(
    JSON.parse(
      await folders.step("DOCKER_FIXTURE_FILE", () =>
        readFile(engine.out, "utf8")
      )
    )
  ).toEqual(fixture);
  expect(await done(verifying(engine), "the fixture check")).toEqual(fixture);
});

it("does not pull a base the engine already has", async () => {
  const engine = await fakeEngine({
    tags: { [base]: baseId },
    images: { [baseId]: { labels: {} } },
  });
  await prepare(engine);
  expect(
    (await engine.read()).calls.filter(([command]) => command === "pull")
  ).toEqual([]);
});

it("hands over nothing when the base moved during the build", async () => {
  const engine = await fakeEngine({ moveBaseOnBuild: movedId });
  expect(await refusal(preparing(engine), "the fixture preparation")).toEqual(
    failureOf(DockerFixtureFailure, {
      detail: { code: "BASE_MOVED", base, before: baseId, after: movedId },
    })
  );
  expect(await handedOver(engine)).toBe(false);
});

it("fails a build the engine refuses by its operation and hands over nothing", async () => {
  const engine = await fakeEngine({ fail: { build: 1 } });
  expect(await refusal(preparing(engine), "the fixture preparation")).toEqual(
    failureOf(DockerFixtureFailure, {
      detail: {
        code: "COMMAND_FAILED",
        operation: "build",
        exitCode: 1,
        signal: null,
        killed: false,
        stderrTail: "",
      },
    })
  );
  expect(await handedOver(engine)).toBe(false);
});

it("keeps the end of the engine's error output in a failed build's detail", async () => {
  const engine = await fakeEngine({ dockerfile: "FROM other\n" });
  const failure = await refusal(preparing(engine), "the fixture preparation");
  expect(failure).toEqual(
    failureOf(DockerFixtureFailure, {
      detail: {
        code: "COMMAND_FAILED",
        operation: "build",
        exitCode: 64,
        signal: null,
        killed: false,
        stderrTail: expect.any(String),
      },
    })
  );
  if (
    !(failure instanceof DockerFixtureFailure) ||
    failure.detail.code !== "COMMAND_FAILED"
  )
    throw new Error("expected the docker build command failure");
  const tail = stderrJsonLines(failure.detail.stderrTail);
  expect(tail).toHaveLength(1);
  expect(tail[0]).toMatchObject({ code: "FAKE_DOCKER_UNSUPPORTED" });
});

const mismatch = (
  field: "engine" | "platform" | "recipeDigest" | "label",
  expected: string,
  actual: string
) =>
  failureOf(DockerFixtureFailure, {
    detail: { code: "FIXTURE_MISMATCH", field, expected, actual },
  });

it("refuses a handed over fixture that another engine or another recipe made", async () => {
  const engine = await fakeEngine();
  const fixture = await prepare(engine);
  await engine.change((state) => {
    state.engine = ["engine-2", "runner-host", "linux", "x86_64"];
  });
  expect(await refusal(verifying(engine), "the fixture check")).toEqual(
    mismatch("engine", "engine-1/runner-host", "engine-2/runner-host")
  );
  await engine.change((state) => {
    state.engine = ["engine-1", "runner-host", "linux", "aarch64"];
  });
  expect(await refusal(verifying(engine), "the fixture check")).toEqual(
    mismatch("platform", "linux/x86_64", "linux/aarch64")
  );
  await engine.change((state) => {
    state.engine = engineInfo;
  });
  const stale = `sha256:${"c".repeat(64)}`;
  await folders.step("DOCKER_FIXTURE_FILE", () =>
    writeFile(engine.out, JSON.stringify({ ...fixture, recipeDigest: stale }))
  );
  expect(await refusal(verifying(engine), "the fixture check")).toEqual(
    mismatch("recipeDigest", fixture.recipeDigest, stale)
  );
});

it("refuses a handed over image whose labels are not of that preparation, or that is gone", async () => {
  const engine = await fakeEngine();
  const fixture = await prepare(engine);
  await engine.change((state) => {
    state.images[fixture.imageId]!.labels["babojubot.fixture.invocation"] =
      "run-2";
  });
  expect(await refusal(verifying(engine), "the fixture check")).toEqual(
    mismatch("label", "run-1", "run-2")
  );
  await engine.change((state) => {
    delete state.images[fixture.imageId];
  });
  expect(await refusal(verifying(engine), "the fixture check")).toEqual(
    failureOf(DockerFixtureFailure, {
      detail: {
        code: "COMMAND_FAILED",
        operation: "image inspect",
        exitCode: 1,
        signal: null,
        killed: false,
        stderrTail: "",
      },
    })
  );
});

it("refuses a handoff it cannot read", async () => {
  const engine = await fakeEngine();
  await folders.step("DOCKER_FIXTURE_FILE", () =>
    writeFile(engine.out, JSON.stringify({ version: 1 }))
  );
  expect(await refusal(verifying(engine), "the fixture check")).toEqual(
    failureOf(DockerFixtureFailure, {
      detail: { code: "HANDOFF_UNREADABLE", file: engine.out },
    })
  );
});

const removing =
  (engine: Engine, invocation: string): Run<readonly string[]> =>
  (signal) =>
    removeDockerFixture({ docker: engine.docker, signal, invocation });
const remove = (engine: Engine, invocation: string) =>
  done(removing(engine, invocation), "the fixture removal");

it("removes only the images of its own preparation", async () => {
  const engine = await fakeEngine();
  const mine = await prepare(engine, "run-1");
  const other = await prepare(engine, "run-2");
  expect(await remove(engine, "run-1")).toEqual([mine.imageId]);
  expect(Object.keys((await engine.read()).images).toSorted()).toEqual(
    [baseId, other.imageId].toSorted()
  );
  expect(await remove(engine, "run-1")).toEqual([]);
  expect(
    (await engine.read()).calls.filter(
      ([command, verb]) => command === "image" && verb === "rm"
    )
  ).toEqual([["image", "rm", mine.imageId]]);
});

it("fails a removal that leaves the images of its preparation", async () => {
  const engine = await fakeEngine({ keepOnRemove: true });
  const fixture = await prepare(engine);
  expect(
    await refusal(removing(engine, "run-1"), "the fixture removal")
  ).toEqual(
    failureOf(DockerFixtureFailure, {
      detail: {
        code: "IMAGES_LEFT",
        invocation: "run-1",
        ids: [fixture.imageId],
      },
    })
  );
});

async function runFake(engine: Engine, args: string[]) {
  return folders.step(
    "DOCKER_FIXTURE_ARGUMENTS",
    (signal) =>
      readCommand(engine.docker[0]!, [...engine.docker.slice(1), ...args], {
        // 가짜 엔진 부르기는 짧은 한 단계라 그 단계 상한으로 묶는다.
        limitMs: stageTierMs.step,
        maxOutputBytes: 64 * 1024,
        signal,
      }),
    { cancel: { endMs: stageTierMs.step } }
  );
}

async function fakeDocker(programs: Record<string, string[]> = {}) {
  const root = await folders.within(
    folders.make("babojubot-fake-docker-"),
    "DOCKER_FIXTURE_FILE"
  );
  const run = (args: string[]) =>
    folders.step(
      "FAKE_DOCKER_ARGUMENTS",
      (signal) =>
        readCommand(
          process.execPath,
          [
            path.resolve("test-fixtures", "fake-docker.mjs"),
            root,
            JSON.stringify(programs),
            ...args,
          ],
          {
            limitMs: stageTierMs.step,
            maxOutputBytes: 64 * 1024,
            signal,
          }
        ),
      { cancel: { endMs: stageTierMs.step } }
    );
  return { root, run };
}

it.each([
  ["an unknown verb", ["version"]],
  [
    "an info request with an extra argument",
    ["info", "--format", "{{json .}}", "--debug"],
  ],
  [
    "a run request with an unknown flag",
    ["run", "-i", "--rm", "--privileged", "babojubot-runner", "node"],
  ],
] as const)(
  "refuses %s with its own diagnostic from the fake docker",
  async (_what, args) => {
    const docker = await fakeDocker({
      node: [process.execPath, "-e", ""],
    });
    const command = [...args];
    const run = await docker.run(command);
    expect(run.code).toBe(64);
    expect(stderrJsonLines(run.stderr)).toEqual([
      {
        code: "FAKE_DOCKER_UNSUPPORTED",
        args: command,
      },
    ]);
  }
);

it.each([
  [
    "an unsupported option",
    [
      "info",
      "--format",
      "[{{json .ID}},{{json .Name}},{{json .OSType}},{{json .Architecture}}]",
      "--debug",
    ],
  ],
  [
    "an unsupported format",
    ["image", "inspect", "--format", "{{.RepoTags}}", base],
  ],
  ["an unknown pull item", ["pull", "node:not-prepared"]],
  ["an unknown base", ["image", "ls", "-q", "--no-trunc", "node:not-prepared"]],
] as const)(
  "refuses %s with its own diagnostic from the fake image engine",
  async (_what, args) => {
    const engine = await fakeEngine();
    const command = [...args];
    const run = await runFake(engine, command);
    expect(run.code).toBe(64);
    const lines = run.stderr.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({
      code: "FAKE_DOCKER_UNSUPPORTED",
      args: command,
    });
  }
);

it("refuses a wrong request with its own diagnostic even when the engine would fail that command", async () => {
  const engine = await fakeEngine({ fail: { info: 7 } });
  const command = [
    "info",
    "--format",
    "[{{json .ID}},{{json .Name}},{{json .OSType}},{{json .Architecture}}]",
    "--debug",
  ];
  const run = await runFake(engine, command);
  expect(run.code).toBe(64);
  const lines = run.stderr.trim().split("\n");
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0]!)).toEqual({
    code: "FAKE_DOCKER_UNSUPPORTED",
    args: command,
  });
});

it("fails an image inspect of a missing image with the planned failure before answering missing", async () => {
  const engine = await fakeEngine({ fail: { "image inspect": 7 } });
  for (const format of ["{{.Id}}", "[{{json .Id}},{{json .Config.Labels}}]"]) {
    const run = await runFake(engine, [
      "image",
      "inspect",
      "--format",
      format,
      "node:not-prepared",
    ]);
    expect(run.code).toBe(7);
  }
});

it("refuses an invocation filter with no value", async () => {
  const engine = await fakeEngine();
  const command = [
    "image",
    "ls",
    "-q",
    "--no-trunc",
    "--filter",
    "label=babojubot.fixture.invocation=",
  ];
  const run = await runFake(engine, command);
  expect(run.code).toBe(64);
  const lines = run.stderr.trim().split("\n");
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0]!)).toEqual({
    code: "FAKE_DOCKER_UNSUPPORTED",
    args: command,
  });
});

it("fails a build whose Dockerfile cannot be read as a failed command, not an unsupported request", async () => {
  const engine = await fakeEngine();
  // 컨텍스트의 Dockerfile 자리에 폴더를 두어 읽기가 ENOENT가 아닌 실패를 내게 한다.
  await folders.step("DOCKER_FIXTURE_FILE", () =>
    mkdir(path.join(engine.folder, "Dockerfile"))
  );
  const command = [
    "build",
    "-q",
    "--label",
    "babojubot.fixture.recipe=test-recipe",
    "--label",
    "babojubot.fixture.invocation=test-invocation",
    engine.folder,
  ];
  const run = await runFake(engine, command);
  expect(run.code).toBe(65);
  expect(stderrJsonLines(run.stderr)).toEqual([
    {
      code: "FAKE_DOCKER_STATE_UNREADABLE",
      entry: "Dockerfile",
      cause: "EISDIR",
    },
  ]);
});
