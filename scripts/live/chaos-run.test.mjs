import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { attemptAll, combinedFailure } from "@babojubot/contracts";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  awaitedLater,
  folderRemoveMs,
  reportAfter,
} from "@babojubot/process/test-cleanup";
import {
  entryState,
  lineMatching,
  manualClock,
  OutputLines,
  StageTimeout,
} from "@babojubot/process/test-support";
import { realClock } from "@babojubot/process";
import { ownedTest } from "@babojubot/process/owned-test";
import {
  cleanupScene,
  prepareScene,
  runChaos,
  sceneFailure,
} from "./chaos-run.mjs";
import { limits } from "./chaos-budget.mjs";
import { ProductInvariantBroken, NotRun } from "./chaos-scenes.mjs";
import { ChaosServerFailure, removeEndedFolder } from "./chaos-server.mjs";
import { failurePart } from "./failure-parts.ts";
import { LifelineFailure } from "@babojubot/process/lifelines";
import { SceneCommandFailure, sceneCommands } from "./scene-commands.ts";
import {
  acceptedBody,
  LiveCheckFailure,
  readAnswer,
  unexpectedStatus,
} from "./live-check-failure.ts";

/** @import { TieredOwner } from "@babojubot/process/test-cleanup" */

// 준비가 실패하면 그 준비가 시작한 폴더 지우기의 진짜 끝까지 기다린다: 소유자는 그 끝을 본 뒤에야 바깥 폴더를 지운다.
// 지우기의 늦은 실패와 준비의 원래 실패는 함께 낸다(하나뿐이면 그 실패 그대로).
/** @param {TieredOwner} owner */
const preparing = (owner, ready, root) =>
  owner.acquire(
    async () => {
      const scene = prepareScene(ready, root);
      await attemptAll(
        [() => scene.ended, () => scene.reported],
        "the scene preparation failed"
      );
      return scene.reported;
    },
    "ends by itself",
    "the scene preparation"
  );

ownedTest(
  "a failing scene preparation removes the folders it made and keeps its error",
  "quick",
  async (owner) => {
    const root = await owner.within(
      owner.make("babojubot-chaos-prepare-"),
      "SCRIPT_TEST_FOLDER"
    );
    const failure = new Error("budget was not written");
    const refused = await owner.rejection(
      preparing(
        owner,
        () => {
          assert.equal(readdirSync(root).length, 2);
          throw failure;
        },
        root
      ),
      "CHAOS_RUN_SCENE_PREPARE_REFUSED"
    );
    assert.equal(refused, failure);
    assert.deepEqual(readdirSync(root), []);
  }
);

ownedTest(
  "a prepared scene has its home and harness folders, private to the owner",
  "quick",
  async (owner) => {
    const root = await owner.within(
      owner.make("babojubot-chaos-prepare-"),
      "SCRIPT_TEST_FOLDER"
    );
    const { home, harnessDir } = await owner.within(
      preparing(owner, () => {}, root),
      "CHAOS_RUN_SCENE_PREPARED"
    );
    assert.deepEqual(
      readdirSync(root).sort(),
      [path.basename(home), path.basename(harnessDir)].sort()
    );
    // Windows는 POSIX 권한 비트를 쓰지 않는다.
    if (process.platform !== "win32")
      for (const dir of [home, harnessDir])
        assert.equal(statSync(dir).mode & 0o777, 0o700);
  }
);

/** 장면이 명령을 시킨 적이 없다. */
const noCommands = {
  end: async () => ({ seen: 0, ended: 0, left: 0, failures: [] }),
};

/**
 * @param {{ harnessDir?: (root: string) => string, commands?: Pick<import("./scene-commands.ts").SceneCommands, "end"> }} [options] 정리에 넘길 harness 경로(시험 폴더 안)와 장면의 명령.
 * @param {TieredOwner} owner
 */
async function cleanedUpWith(owner, dispose, options = {}) {
  const root = await owner.within(
    owner.make("babojubot-chaos-cleanup-"),
    "SCRIPT_TEST_FOLDER"
  );
  const prepared = await owner.within(
    preparing(owner, () => {}, root),
    "CHAOS_RUN_SCENE_PREPARED"
  );
  const harnessDir = options.harnessDir?.(root) ?? prepared.harnessDir;
  /** 끄기를 부른 인자들. 정리가 끄기의 실패를 받아 적으므로 단언은 본문이 한다. */
  const disposals = [];
  const server = {
    running: false,
    dispose: async (...received) => {
      disposals.push(received);
      return dispose();
    },
  };
  // 정리의 단계 상한이 harness 지우기의 진짜 끝까지 덮는다: 상한에서 보고받은 지우기도 끝을 본 뒤에야 정리가 끝난다.
  const cleanup = await owner.step("CHAOS_RUN_SCENE_CLEANED_UP", async () => {
    const scene = await cleanupScene({
      server,
      harnessDir,
      commands: options.commands ?? noCommands,
    });
    await scene.harnessRemoval;
    return scene.cleanup;
  });
  assert.deepEqual(disposals, [[]]);
  return { cleanup, harnessDir };
}

ownedTest(
  "a scene whose server cleanup failed keeps its folders and counts the failure",
  "quick",
  async (owner) => {
    const { cleanup, harnessDir } = await cleanedUpWith(owner, async () => {
      throw Object.assign(new Error("server did not stop"), {
        code: "EBUSY",
      });
    });
    assert.equal(entryState(harnessDir), "present");
    assert.equal(cleanup.harness, "kept");
    assert.equal(cleanup.home, "kept");
    assert.equal(cleanup.problems, 1);
    assert.deepEqual(cleanup.failures, [
      { step: "server cleanup", code: "EBUSY" },
    ]);
  }
);

ownedTest(
  "a scene whose server cleanup failed for several causes records each cause in its step",
  "quick",
  async (owner) => {
    const { cleanup } = await cleanedUpWith(owner, async () => {
      throw combinedFailure(
        ["EBUSY", "EPERM"].map((code) =>
          Object.assign(new Error(`a server part failed (${code})`), { code })
        ),
        "the scene server could not be cleaned up"
      );
    });
    assert.deepEqual(
      { failures: cleanup.failures, problems: cleanup.problems },
      {
        failures: [
          { step: "server cleanup", code: "EBUSY" },
          { step: "server cleanup", code: "EPERM" },
        ],
        problems: 1,
      }
    );
  }
);

ownedTest(
  "a scene whose server cleanup failed records its leftovers as unknown, not none",
  "quick",
  async (owner) => {
    const { cleanup } = await cleanedUpWith(owner, async () => {
      throw Object.assign(new Error("server did not stop"), {
        code: "EBUSY",
      });
    });
    assert.deepEqual(
      {
        postgresLeft: cleanup.postgresLeft,
        providerRecordsFound: cleanup.providerRecordsFound,
        providerRecordsLeft: cleanup.providerRecordsLeft,
      },
      {
        postgresLeft: null,
        providerRecordsFound: null,
        providerRecordsLeft: null,
      }
    );
  }
);

// 서버의 끝은 확인됐으므로 harness 폴더는 지운다.
ownedTest(
  "a scene whose home removal was not confirmed records it as unconfirmed, not kept, and counts it",
  "quick",
  async (owner) => {
    const { cleanup, harnessDir } = await cleanedUpWith(owner, async () => ({
      postgres: false,
      providerRecordsFound: 0,
      providerRecordsLeft: 0,
      home: "unconfirmed",
      homeFailure: Object.assign(new Error("permission denied"), {
        code: "EACCES",
      }),
    }));
    assert.deepEqual(
      {
        home: cleanup.home,
        harness: cleanup.harness,
        problems: cleanup.problems,
        failures: cleanup.failures,
      },
      {
        home: "unconfirmed",
        harness: "removed",
        problems: 1,
        failures: [{ step: "home removal", code: "EACCES" }],
      }
    );
    assert.equal(entryState(harnessDir), "absent");
  }
);

ownedTest(
  "a scene whose harness removal failed records the failure in its step",
  "quick",
  async (owner) => {
    const { cleanup } = await cleanedUpWith(
      owner,
      async () => ({
        postgres: false,
        providerRecordsFound: 0,
        providerRecordsLeft: 0,
        home: "removed",
      }),
      // 경로에 NUL이 든 폴더는 OS와 권한에 상관없이 지우기가 거절된다.
      { harnessDir: (root) => path.join(root, "harness\0") }
    );
    assert.deepEqual(
      {
        harness: cleanup.harness,
        problems: cleanup.problems,
        failures: cleanup.failures,
      },
      {
        harness: "unconfirmed",
        problems: 1,
        failures: [{ step: "harness removal", code: "ERR_INVALID_ARG_VALUE" }],
      }
    );
  }
);

const sceneCommandProgram = fileURLToPath(
  new URL("./test-fixtures/scene-command.ts", import.meta.url)
);
/** 남은 것 없이 끝난 서버 정리. */
const cleanServer = async () => ({
  postgres: false,
  providerRecordsFound: 0,
  providerRecordsLeft: 0,
  home: "removed",
});
const commandCleanup = ({
  failures,
  problems,
  commandsSeen,
  commandsLeft,
  harness,
}) => ({
  failures,
  problems,
  commandsSeen,
  commandsLeft,
  harness,
});

ownedTest(
  "a scene records each command whose end it could not confirm in its step and keeps the harness",
  "quick",
  async (owner) => {
    const { cleanup } = await cleanedUpWith(owner, cleanServer, {
      commands: {
        end: async () => ({
          seen: 3,
          ended: 1,
          left: 2,
          failures: [
            new SceneCommandFailure("COMMAND_NOT_ENDED", "command-1#1"),
            new LifelineFailure({ code: "CUT_BY_TEST", name: "command-1#2" }),
          ],
        }),
      },
    });
    assert.deepEqual(commandCleanup(cleanup), {
      failures: [
        { step: "command end", code: "COMMAND_NOT_ENDED" },
        { step: "command end", code: "CUT_BY_TEST" },
      ],
      problems: 2,
      commandsSeen: 3,
      commandsLeft: 2,
      harness: "kept",
    });
  }
);

ownedTest(
  "a scene whose commands could not be ended records how many were left as unknown, not none",
  "quick",
  async (owner) => {
    const { cleanup } = await cleanedUpWith(owner, cleanServer, {
      commands: {
        end: async () => {
          throw Object.assign(new Error("the listener failed"), {
            code: "EBUSY",
          });
        },
      },
    });
    assert.deepEqual(commandCleanup(cleanup), {
      failures: [{ step: "command end", code: "EBUSY" }],
      problems: 1,
      commandsSeen: null,
      commandsLeft: null,
      harness: "kept",
    });
  }
);

ownedTest(
  "a scene's left commands are each ended before its harness is removed",
  "quick",
  async (owner) => {
    const commands = owner.acquire(
      () => sceneCommands(realClock),
      async (created, deadline) => {
        await deadline.within(created.end(), "SCENE_COMMANDS_ENDED");
      },
      "the scene commands"
    );
    await owner.step("SCENE_COMMANDS_READY", commands.ready);
    const { line } = commands.ask(60);
    const exits = [];
    for (let each = 0; each < 2; each += 1) {
      const child = owner.ownChild(() =>
        spawn(
          process.execPath,
          [sceneCommandProgram, "obeys", ...line.split(" ").slice(-2)],
          { stdio: ["ignore", "pipe", "inherit"] }
        )
      );
      exits.push(owner.observe(child, "exit"));
      const lines = new OutputLines({ child, output: "stdout" });
      await owner.wait(
        owner.observe(lines, "line", { until: lineMatching("ready") }),
        "SCENE_COMMAND_CONNECTED",
        { unless: owner.observe(lines, "end") }
      );
    }
    const { cleanup, harnessDir } = await cleanedUpWith(owner, cleanServer, {
      commands,
    });
    assert.deepEqual(commandCleanup(cleanup), {
      failures: [],
      problems: 0,
      commandsSeen: 2,
      commandsLeft: 2,
      harness: "removed",
    });
    for (const exit of exits)
      assert.deepEqual(await owner.wait(exit, "SCRIPT_CHILD_EXIT"), [0, null]);
    assert.equal(entryState(harnessDir), "absent");
  }
);

ownedTest(
  "a scene whose server cleanup kept its home for left provider records does not report it removed",
  "quick",
  async (owner) => {
    const { cleanup } = await cleanedUpWith(owner, async () => ({
      postgres: false,
      providerRecordsFound: 1,
      providerRecordsLeft: 1,
      home: "kept",
    }));
    assert.equal(cleanup.home, "kept");
    assert.equal(cleanup.providerRecordsLeft, 1);
  }
);

ownedTest(
  "removing an ended folder is removed when the removal ends and unconfirmed with its failure when it fails",
  "quick",
  async (owner) => {
    const folder = await owner.within(
      owner.make("babojubot-chaos-removal-"),
      "SCRIPT_TEST_FOLDER"
    );
    const refused = Object.assign(new Error("permission denied"), {
      code: "EACCES",
    });
    const received = [];
    const failed = removeEndedFolder(folder, {
      rm: async (...args) => {
        received.push(args);
        throw refused;
      },
    });
    const [failedReport] = await Promise.all([failed.reported, failed.ended]);
    assert.deepEqual(failedReport, { end: "unconfirmed", failure: refused });
    assert.deepEqual(received, [[folder, { recursive: true, force: true }]]);
    assert.equal(entryState(folder), "present");
    assert.deepEqual(
      // 지우기는 자기 상한(`folderRemoveMs`) 안에서 보고한다: 단계는 그 상한을 감싸 보고와 진짜 끝을 기다린다.
      await owner.step(
        "CHAOS_RUN_FOLDER_REMOVED",
        async () => {
          const removal = removeEndedFolder(folder);
          const [reported] = await Promise.all([
            removal.reported,
            removal.ended,
          ]);
          return reported;
        },
        { cap: reportAfter(folderRemoveMs) }
      ),
      { end: "removed" }
    );
    assert.equal(entryState(folder), "absent");
  }
);

ownedTest(
  "removing an ended folder reports unconfirmed at its limit and ends only when the removal itself ends",
  "quick",
  async () => {
    /** @type {PromiseWithResolvers<void>} */
    const removing = Promise.withResolvers();
    const received = [];
    const removal = removeEndedFolder("/the/stuck/folder", {
      rm: (...args) => {
        received.push(args);
        return removing.promise;
      },
      removeTimeoutMs: 50,
    });
    const order = [];
    const ended = awaitedLater(
      removal.ended.then(() => {
        order.push("removal ended");
      })
    );
    const reported = await removal.reported;
    assert.equal(reported.end, "unconfirmed");
    assert.ok(reported.failure instanceof StageTimeout);
    assert.deepEqual(
      { stage: reported.failure.stage, ms: reported.failure.ms },
      { stage: "FOLDER_REMOVE", ms: 50 }
    );
    order.push("reported");
    removing.resolve();
    await ended;
    assert.deepEqual(order, ["reported", "removal ended"]);
    assert.deepEqual(received, [
      ["/the/stuck/folder", { recursive: true, force: true }],
    ]);
  }
);

ownedTest(
  "removing an ended folder fails its end with the failure the removal met after its limit",
  "quick",
  async (owner) => {
    /** @type {PromiseWithResolvers<void>} */
    const removing = Promise.withResolvers();
    // 거절은 지우기가 기다린다(시험은 상한 뒤에 거절시킨다).
    const removed = awaitedLater(removing.promise);
    const received = [];
    const removal = removeEndedFolder("/the/stuck/folder", {
      rm: (...args) => {
        received.push(args);
        return removed;
      },
      removeTimeoutMs: 50,
    });
    const reported = await removal.reported;
    assert.equal(reported.end, "unconfirmed");
    assert.ok(reported.failure instanceof StageTimeout);
    const refused = Object.assign(new Error("permission denied"), {
      code: "EACCES",
    });
    removing.reject(refused);
    assert.equal(
      await owner.rejection(
        owner.acquire(
          () => removal.ended,
          "ends by itself",
          "the stuck folder's end"
        ),
        "CHAOS_RUN_FOLDER_REMOVED"
      ),
      refused
    );
    assert.deepEqual(received, [
      ["/the/stuck/folder", { recursive: true, force: true }],
    ]);
  }
);

/** 장면 판정에서 사람이 읽는 이유(`reason`)를 뺀 구조. 판정은 `code`·`what`·실패 부분으로 가린다. */
const verdictOf = (/** @type {ReturnType<typeof sceneFailure>} */ result) => {
  const { reason, ...verdict } = result;
  assert.equal(typeof reason, "string");
  return verdict;
};

ownedTest(
  "records every part of a scene failure with its code and fields but not the output tail",
  "quick",
  async () => {
    const errnoError = Object.assign(new Error("spawn failed"), {
      code: "ENOENT",
    });
    const plainError = new Error("secret plain message");
    const error = combinedFailure(
      [
        new ChaosServerFailure(
          {
            code: "NOT_STARTED",
            failure: { code: "NOT_STARTED", errno: "ENOENT" },
            reason: "secret path /x",
          },
          { cause: errnoError }
        ),
        new ChaosServerFailure({
          code: "EXITED_BEFORE_READY",
          exitCode: 1,
          signal: null,
          output: "open",
          afterReadyLine: true,
        }),
        plainError,
      ],
      "<msg>"
    );
    assert.deepStrictEqual(
      verdictOf(
        sceneFailure(error, {
          userStopped: true,
          sceneTimedOut: false,
          wholeRunCap: false,
        })
      ),
      {
        outcome: "not_run",
        code: "USER_STOPPED",
        what: null,
        failures: [
          {
            code: "NOT_STARTED",
            cause: "ENOENT",
            detail: { startFailure: "NOT_STARTED", errno: "ENOENT" },
          },
          {
            code: "EXITED_BEFORE_READY",
            detail: {
              exitCode: 1,
              signal: null,
              output: "open",
              afterReadyLine: true,
            },
          },
          { code: "Error" },
        ],
      }
    );
  }
);

ownedTest(
  "keeps the scene verdict of NotRun and ProductInvariantBroken without failure parts",
  "quick",
  async () => {
    assert.deepStrictEqual(
      verdictOf(
        sceneFailure(new NotRun("준비되지 않음", { code: "BUDGET_REFUSED" }), {
          userStopped: true,
          sceneTimedOut: true,
          wholeRunCap: true,
        })
      ),
      { outcome: "not_run", code: "BUDGET_REFUSED", what: null, failures: [] }
    );
    assert.deepStrictEqual(
      verdictOf(
        sceneFailure(new ProductInvariantBroken("깨진 조건"), {
          userStopped: true,
          sceneTimedOut: true,
          wholeRunCap: true,
        })
      ),
      {
        outcome: "failed",
        code: "PRODUCT_INVARIANT_BROKEN",
        what: "깨진 조건",
        failures: [],
      }
    );
  }
);

ownedTest(
  "records an unexpected answer with the response's error code and nothing else of its body",
  "quick",
  async () => {
    const bodies = [
      [
        { error: { code: "invalid_input", message: "secret" } },
        "invalid_input",
      ],
      [{ error: { code: 7 } }, null],
      [{ error: "secret" }, null],
      [{ detail: "secret" }, null],
      ["secret", null],
      [null, null],
    ];
    for (const [body, error] of bodies) {
      const failed = unexpectedStatus("message (steer)", { status: 422, body });
      assert.ok(failed instanceof LiveCheckFailure);
      assert.deepEqual(failurePart(failed), {
        code: "UNEXPECTED_STATUS",
        detail: { request: "message (steer)", status: 422, error },
      });
      assert.ok(!failed.message.includes("secret"), failed.message);
    }
    assert.deepEqual(
      failurePart(
        new LiveCheckFailure({
          code: "NO_USABLE_RECORDING",
          provider: "claude",
          needed: "started a background task",
        })
      ),
      {
        code: "NO_USABLE_RECORDING",
        detail: { provider: "claude", needed: "started a background task" },
      }
    );
    assert.deepEqual(failurePart(new LiveCheckFailure({ code: "NO_RUN" })), {
      code: "NO_RUN",
      detail: {},
    });
  }
);

ownedTest(
  "reads a response without losing its status or repeating its text",
  "quick",
  async () => {
    const read = (body, status) =>
      readAnswer("GET /runs", new Response(body, { status }));
    assert.deepEqual(await read('{"id":1}', 201), {
      status: 201,
      body: { id: 1 },
    });
    assert.deepEqual(await read("", 200), { status: 200, body: null });
    assert.deepEqual(await read('{"error":{"code":"busy"}}', 409), {
      status: 409,
      body: { error: { code: "busy" } },
    });
    assert.deepEqual(await read("PRIVATE", 500), { status: 500, body: null });
    const state = {
      userStopped: false,
      sceneTimedOut: false,
      wholeRunCap: false,
    };
    const unread = await read("PRIVATE", 200).then(
      () => assert.fail("text that is not JSON was read"),
      (error) => error
    );
    assert.ok(unread instanceof LiveCheckFailure);
    assert.ok(unread.cause instanceof SyntaxError);
    const unreadScene = sceneFailure(unread, state);
    assert.deepEqual(unreadScene.failures, [
      {
        code: "ANSWER_UNREADABLE",
        cause: "SyntaxError",
        detail: { request: "GET /runs", status: 200 },
      },
    ]);
    assert.ok(!unreadScene.reason.includes("PRIVATE"), unreadScene.reason);
    assert.deepEqual(acceptedBody("runs", { status: 200, body: [1] }), [1]);
    assert.throws(() => acceptedBody("runs", { status: 500, body: null }), {
      code: "UNEXPECTED_STATUS",
      detail: {
        code: "UNEXPECTED_STATUS",
        request: "runs",
        status: 500,
        error: null,
      },
    });
  }
);

ownedTest(
  "classifies a scene timeout and an unexpected error as before",
  "quick",
  async () => {
    const timeout = new ChaosServerFailure({
      code: "NOT_READY_IN_TIME",
      ms: 5000,
    });
    assert.deepStrictEqual(
      verdictOf(
        sceneFailure(timeout, {
          userStopped: false,
          sceneTimedOut: true,
          wholeRunCap: false,
        })
      ),
      {
        outcome: "failed",
        code: "SCENE_TIME_LIMIT",
        what: null,
        failures: [{ code: "NOT_READY_IN_TIME", detail: { ms: 5000 } }],
      }
    );
    assert.deepStrictEqual(
      verdictOf(
        sceneFailure(timeout, {
          userStopped: false,
          sceneTimedOut: true,
          wholeRunCap: true,
        })
      ),
      {
        outcome: "failed",
        code: "RUN_TIME_LIMIT",
        what: null,
        failures: [{ code: "NOT_READY_IN_TIME", detail: { ms: 5000 } }],
      }
    );
    assert.deepStrictEqual(
      verdictOf(
        sceneFailure(new Error("boom"), {
          userStopped: false,
          sceneTimedOut: false,
          wholeRunCap: false,
        })
      ),
      {
        outcome: "failed",
        code: "SCENE_ERROR",
        what: null,
        failures: [{ code: "Error" }],
      }
    );
    // 이유는 원인의 code만 적는다. 오류의 글에는 경로나 출력이 섞일 수 있다.
    assert.equal(
      sceneFailure(
        Object.assign(new Error("a private path"), { code: "EACCES" }),
        { userStopped: false, sceneTimedOut: false, wholeRunCap: false }
      ).reason,
      "오류: EACCES"
    );
  }
);

// 본문이 던지면 장면들의 정리를 확인하지 못한 것이라 실행 폴더를 남기고 그 자리와 사유를 알린다. 실패는 그대로 던진다.
ownedTest(
  "keeps the run folder and reports where and why when the run stops with a failure",
  "quick",
  async (owner) => {
    const root = await owner.within(
      owner.make("babojubot-chaos-root-"),
      "SCRIPT_TEST_FOLDER"
    );
    const stopped = new Error("the progress line could not be written");
    const reports = [];
    const refused = await owner.rejection(
      owner.acquire(
        () =>
          runChaos({
            launch: { scenes: [], maxLiveRuns: 0 },
            connection: "fake",
            scenes: [{ id: "C1", title: "a scene not chosen" }],
            timers: realClock,
            log: () => {
              throw stopped;
            },
            root,
            kept: (report) => reports.push(report),
          }),
        "ends by itself",
        "the chaos run"
      ),
      "CHAOS_GATE_RUN"
    );
    assert.equal(refused, stopped);
    const made = readdirSync(root);
    assert.equal(made.length, 1);
    const [folder] = made;
    assert.ok(folder !== undefined);
    assert.ok(folder.startsWith("babojubot-chaos-run-"));
    assert.deepEqual(reports, [
      { folder: path.join(root, folder), reason: "stopped", scenes: [] },
    ]);
  }
);

// 전체 시한·장면 시한·넘침은 받은 시계로 센다: 남은 시간이 장면 하나의 최소 몫보다 적으면 장면을 띄우지 않는다.
ownedTest(
  "a run reads its time limits on the clock it is given and skips a scene when too little time is left",
  "quick",
  async (owner) => {
    const root = await owner.within(
      owner.make("babojubot-chaos-root-"),
      "SCRIPT_TEST_FOLDER"
    );
    const startedAt = limits.cleanupMs + limits.minSceneMs - 1 - limits.totalMs;
    const { summary } = await owner.step("CHAOS_RUN_ENDED", () =>
      runChaos({
        launch: { scenes: ["C1"], maxLiveRuns: 1 },
        connection: "fake",
        scenes: [{ id: "C1", title: "a late scene", minLiveRuns: 0 }],
        timers: manualClock(),
        startedAt,
        root,
      })
    );
    assert.deepEqual(summary, {
      outcome: "incomplete",
      connection: "fake-live",
      model: "fake-live-mini",
      startedAt: new Date(startedAt).toISOString(),
      seconds: -startedAt / 1000,
      overrunSeconds: 0,
      timeLimitExceeded: false,
      limits: {
        maxLiveRuns: 1,
        totalSeconds: limits.totalMs / 1000,
        sceneSeconds: limits.sceneMs / 1000,
        longCommandSeconds: limits.longCommandSeconds,
        inputTokenAdvisory: limits.inputTokenAdvisory,
      },
      liveRuns: 0,
      inputTokens: 0,
      inputTokenAdvisoryExceeded: false,
      checks: { passed: 0, failed: 0, notRun: 0 },
      scenes: [
        {
          id: "C1",
          title: "a late scene",
          optional: false,
          outcome: "not_run",
          code: "RUN_TIME_LIMIT",
          what: null,
          reason: "전체 시간 한도",
          checks: [],
        },
      ],
    });
  }
);
