import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { needs, ownedTest } from "@babojubot/process/owned-test";
import {
  createLedger,
  gateConnection,
  LaunchRefused,
  limits,
  parseLaunch,
  writeBudget,
  writeSecretFile,
} from "./chaos-budget.mjs";
import { scenes } from "./chaos-scenes.mjs";
import {
  entryState,
  unreadableByMode,
  stageTierMs,
} from "@babojubot/process/test-support";
import { failureCode } from "@babojubot/contracts";
import { fakeDeclarations } from "@babojubot/runtime/testing";

/** @import { TieredOwner } from "@babojubot/process/test-cleanup" */

// CI는 BABOJUBOT_REQUIRE_PERMISSION_DENIAL=1로 권한 거부 시험을 필수로 정한다.
const readsDenied = unreadableByMode();

const budget = {
  scene: "a",
  maxLiveRuns: 5,
  sceneMaxRuns: 5,
  deadlineAt: Date.now() + 3_600_000,
};

const organizationId = "00000000-0000-4000-8000-000000000001";
const agentId = "00000000-0000-4000-8000-000000000002";
/** @type {import("@babojubot/contracts").RunRequest} */
const request = {
  identity: { organizationId, agentId, runId: "run-1" },
  access: { toolsBaseUrl: "http://127.0.0.1:1", token: "token-1" },
  instructions: [],
  instructionsBundleVersion: null,
  context: {
    organization: {
      id: organizationId,
      name: "gate",
      stage: "researching",
      goal: null,
      completionCriteria: null,
      approvalPolicy: { addWorker: false, publishToGitHub: false },
    },
    agent: { id: agentId, role: "lead", name: "Lead" },
    team: [],
    conversations: [],
    conversation: [],
    researchFlow: null,
  },
  workspace: null,
  previousSession: null,
  wakeReasons: [],
  model: null,
};

/**
 * @param {TieredOwner} owner
 * @param {import("@babojubot/contracts").RuntimeAdapter["checkReadiness"]} [readiness]
 */
async function withGate(owner, prepare, check, readiness) {
  const dir = await owner.within(
    owner.make("babojubot-chaos-gate-"),
    "SCRIPT_TEST_FOLDER"
  );
  const files = {
    ledgerFile: path.join(dir, "ledger.jsonl"),
    budgetFile: path.join(dir, "budget.json"),
    tokenDir: dir,
    controlFile: path.join(dir, "control.json"),
  };
  // 권한을 뺀 파일도 정리 때 지울 수 있게 되돌린다(폴더 권한은 그대로라 지우기는 된다). 소유자는 이 단계를 돈 뒤에 폴더를 지운다.
  owner.own(async () => {
    for (const file of [files.budgetFile, files.controlFile])
      if (entryState(file) === "present") chmodSync(file, 0o600);
  }, "restoring the budget files' permissions");
  writeBudget(files.budgetFile, budget);
  prepare(files);
  const tokenFile = path.join(dir, "run-1.token");
  const executed = [];
  /** 관문이 알린 때마다 그때 읽히는 기록의 종류와 토큰이 있는지. */
  const heard = [];
  const ledger = createLedger(files.ledgerFile);
  const connection = gateConnection(
    {
      id: "live",
      label: "live",
      models: [],
      adapter: {
        ...fakeDeclarations(),
        checkReadiness:
          readiness ?? (async () => ({ status: "ready", reason: null })),
        steer: async () => "accepted",
        async execute(input) {
          executed.push(input.identity.runId);
          return {
            stopReason: "completed",
            error: null,
            summary: null,
            usage: null,
            nextSession: null,
          };
        },
      },
    },
    {
      live: true,
      brief: "brief",
      wrote: () =>
        heard.push([
          ledger.read().map((entry) => entry.kind),
          entryState(tokenFile),
        ]),
      ...files,
    }
  );
  // 실행은 소유자의 획득이다: 정리가 그 신호를 멈추고 끝을 확인한다. 거절을 기대하는 시험은 그 거절을 소유자에게서 받는다.
  const gated = () =>
    owner.acquire(
      (signal) =>
        connection.adapter.execute(request, { signal, emit: async () => {} }),
      "ends by itself",
      "the gated run",
      { cancel: { endMs: stageTierMs.step } }
    );
  await check({
    run: () => owner.within(gated(), "CHAOS_GATE_RUN"),
    refusal: () => owner.rejection(gated(), "CHAOS_GATE_RUN"),
    executed,
    tokenFile,
    ledger,
    heard,
    steer: () => {
      const { steer } = connection.adapter;
      assert.ok(steer);
      return steer({
        runId: "run-1",
        messageId: "message-1",
        conversationId: "conversation-1",
        body: "더할 말",
      });
    },
  });
}

ownedTest(
  "the gate tells of each write after the ledger or the token can be read",
  "quick",
  (owner) =>
    withGate(
      owner,
      () => {},
      async ({ run, heard }) => {
        await run();
        assert.deepEqual(heard, [
          [["claim"], "absent"],
          [["claim"], "present"],
          [["claim", "end"], "absent"],
        ]);
      }
    )
);

ownedTest(
  "the gate holds a steer without an outcome and tells that it does",
  "quick",
  (owner) =>
    withGate(
      owner,
      ({ controlFile }) =>
        writeFileSync(controlFile, JSON.stringify({ holdSteer: true })),
      async ({ steer, heard }) => {
        let outcome;
        void steer().then((given) => (outcome = given));
        assert.deepEqual(heard, [[["steer_held"], "absent"]]);
        // 붙들지 않은 끼워 넣기는 이 I/O보다 먼저 결과를 낸다.
        await readFile(new URL(import.meta.url));
        assert.equal(outcome, undefined);
      }
    )
);

ownedTest(
  "a broken control file fails the run with its error and leaves no run token",
  "quick",
  async (owner) => {
    await withGate(
      owner,
      (files) => writeFileSync(files.controlFile, "{not json"),
      async ({ refusal, executed, tokenFile }) => {
        assert.ok((await refusal()) instanceof SyntaxError);
        assert.deepEqual(executed, []);
        assert.equal(entryState(tokenFile), "absent");
      }
    );
  }
);

ownedTest(
  "a control file that cannot be read (not a file) fails the run and leaves no run token",
  "quick",
  async (owner) => {
    await withGate(
      owner,
      (files) => mkdirSync(files.controlFile),
      async ({ refusal, executed, tokenFile }) => {
        assert.equal(failureCode(await refusal()), "EISDIR");
        assert.deepEqual(executed, []);
        assert.equal(entryState(tokenFile), "absent");
      }
    );
  }
);

ownedTest(
  "a control file without read permission fails the run and leaves no run token",
  "quick",
  async (owner) => {
    await withGate(
      owner,
      (files) => {
        writeFileSync(files.controlFile, "{}");
        chmodSync(files.controlFile, 0o000);
      },
      async ({ refusal, executed, tokenFile }) => {
        assert.equal(failureCode(await refusal()), "EACCES");
        assert.deepEqual(executed, []);
        assert.equal(entryState(tokenFile), "absent");
      }
    );
  },
  needs(readsDenied)
);

ownedTest(
  "a budget file without read permission is an error, not a missing budget",
  "quick",
  async (owner) => {
    await withGate(
      owner,
      (files) => chmodSync(files.budgetFile, 0o000),
      async ({ refusal, executed, ledger }) => {
        assert.equal(failureCode(await refusal()), "EACCES");
        assert.deepEqual(executed, []);
        assert.deepEqual(
          ledger.read().filter((e) => e.kind === "refused"),
          []
        );
      }
    );
  },
  needs(readsDenied)
);

ownedTest(
  "a budget path that cannot be read as a file is an error, not a missing budget",
  "quick",
  async (owner) => {
    await withGate(
      owner,
      (files) => {
        removeBudget(files);
        mkdirSync(files.budgetFile);
      },
      async ({ refusal, executed }) => {
        assert.equal(failureCode(await refusal()), "EISDIR");
        assert.deepEqual(executed, []);
      }
    );
  }
);

ownedTest(
  "a missing or unparsable budget refuses the live run as no budget",
  "quick",
  async (owner) => {
    for (const prepare of [
      removeBudget,
      (files) => writeFileSync(files.budgetFile, "{not json"),
    ])
      await withGate(owner, prepare, async ({ run, executed, ledger }) => {
        const result = await run();
        assert.deepEqual(result, {
          stopReason: "failed",
          error: "Chaos harness did not start the live run (no budget).",
          summary: null,
          usage: null,
          nextSession: null,
        });
        assert.deepEqual(executed, []);
        const records = ledger.read();
        assert.equal(records.length, 1, JSON.stringify(records));
        assert.ok(Number.isInteger(records[0].at), JSON.stringify(records));
        assert.deepEqual(records, [
          {
            at: records[0].at,
            kind: "refused",
            scene: null,
            runId: "run-1",
            reason: "no_budget",
          },
        ]);
      });
  }
);

ownedTest(
  "a failing readiness check refuses the run and names the failure",
  "quick",
  async (owner) => {
    await withGate(
      owner,
      () => {},
      async ({ run, executed, ledger }) => {
        const result = await run();
        assert.deepEqual(result, {
          stopReason: "failed",
          error: "Chaos harness did not start the live run (no free model).",
          summary: null,
          usage: null,
          nextSession: null,
        });
        assert.deepEqual(executed, []);
        const records = ledger.read();
        assert.equal(records.length, 1, JSON.stringify(records));
        assert.ok(Number.isInteger(records[0].at), JSON.stringify(records));
        assert.deepEqual(records, [
          {
            at: records[0].at,
            kind: "refused",
            scene: "a",
            runId: "run-1",
            reason: "no_free_model",
            readinessFailure: "ECONNRESET",
          },
        ]);
      },
      async () => {
        throw Object.assign(new Error("socket hang up"), {
          code: "ECONNRESET",
        });
      }
    );
  }
);

function removeBudget(files) {
  rmSync(files.budgetFile);
}

ownedTest(
  "a secret file whose write fails is not left behind and the write error is kept",
  "quick",
  async (owner) => {
    const dir = await owner.within(
      owner.make("babojubot-chaos-secret-"),
      "SCRIPT_TEST_FOLDER"
    );
    const file = path.join(dir, "token");
    // 문자열·버퍼가 아닌 내용은 파일을 만든 뒤 쓰기에서 실패한다.
    await assert.rejects(async () => writeSecretFile(file, { not: "text" }), {
      name: "TypeError",
      code: "ERR_INVALID_ARG_TYPE",
    });
    assert.deepEqual(readdirSync(dir), []);
  }
);

ownedTest(
  "a replacement whose write fails keeps the old file and leaves no partial one",
  "quick",
  async (owner) => {
    const dir = await owner.within(
      owner.make("babojubot-chaos-secret-"),
      "SCRIPT_TEST_FOLDER"
    );
    const file = path.join(dir, "control.json");
    writeSecretFile(file, '{"before":true}');
    await assert.rejects(
      async () => writeSecretFile(file, { not: "text" }, { replace: true }),
      { name: "TypeError", code: "ERR_INVALID_ARG_TYPE" }
    );
    assert.deepEqual(readdirSync(dir), ["control.json"]);
    assert.equal(readFileSync(file, "utf8"), '{"before":true}');
  }
);

const sceneIds = ["a", "b", "c"];
/**
 * 잡은 거절 하나에서 class(CLI가 `instanceof LaunchRefused`로 사용법을 낸다)와 내용을 함께 본다.
 * @param {string[]} argv @param {Record<string, string>} env @param {{ code: string, detail: object, message: string }} refusal
 */
const refused = (argv, env, refusal) =>
  assert.throws(
    () => parseLaunch(argv, env, sceneIds),
    (error) => {
      assert.ok(error instanceof LaunchRefused);
      assert.deepEqual(
        {
          name: error.name,
          code: error.code,
          detail: error.detail,
          message: error.message,
        },
        { name: "LaunchRefused", ...refusal }
      );
      return true;
    }
  );

test("a launch without permission, in CI or with a forbidden argument is refused with its reason", () => {
  const permission = {
    code: "LIVE_PERMISSION_REQUIRED",
    detail: { code: "LIVE_PERMISSION_REQUIRED" },
    message:
      "Live model calls need --allow-live. They use subscription quota or cost.",
  };
  refused([], {}, permission);
  refused(["--scenes=a"], {}, permission);
  const inCiRefusal = {
    code: "LIVE_IN_CI",
    detail: { code: "LIVE_IN_CI" },
    message: "Live model calls are refused in CI even with --allow-live.",
  };
  refused(["--allow-live"], { CI: "true" }, inCiRefusal);
  refused(["--allow-live"], { GITHUB_ACTIONS: "true" }, inCiRefusal);
  refused(
    ["--allow-live", "--record"],
    {},
    {
      code: "RECORD_FORBIDDEN",
      detail: { code: "RECORD_FORBIDDEN" },
      message: "--record is not allowed: the chaos harness keeps metadata only",
    }
  );
  refused(
    ["--allow-live", "--verbose"],
    {},
    {
      code: "UNKNOWN_FLAG",
      detail: { code: "UNKNOWN_FLAG", flag: "--verbose" },
      message: "unknown argument --verbose",
    }
  );
});

test("a launch with an unknown or empty scene choice is refused with the scene", () => {
  refused(
    ["--allow-live", "--scenes=z"],
    {},
    {
      code: "UNKNOWN_SCENE",
      detail: { code: "UNKNOWN_SCENE", scene: "z" },
      message: 'unknown scene "z"',
    }
  );
  refused(
    ["--allow-live", "--scenes="],
    {},
    {
      code: "NO_SCENES",
      detail: { code: "NO_SCENES" },
      message: "no scene selected",
    }
  );
});

test("a live run budget that is not a whole number in range is refused with the value", () => {
  for (const value of ["-1", "1.5", "abc", "2e1"])
    refused(
      ["--allow-live"],
      { BABOJUBOT_CHAOS_MAX_LIVE_RUNS: value },
      {
        code: "BUDGET_NOT_INTEGER",
        detail: { code: "BUDGET_NOT_INTEGER", value },
        message: `BABOJUBOT_CHAOS_MAX_LIVE_RUNS must be a whole number from 1 to ${limits.maxLiveRuns}, got "${value}"`,
      }
    );
  for (const value of [0, limits.maxLiveRuns + 1])
    refused(
      ["--allow-live"],
      { BABOJUBOT_CHAOS_MAX_LIVE_RUNS: String(value) },
      {
        code: "BUDGET_OUT_OF_RANGE",
        detail: {
          code: "BUDGET_OUT_OF_RANGE",
          value,
          min: 1,
          max: limits.maxLiveRuns,
        },
        message: `BABOJUBOT_CHAOS_MAX_LIVE_RUNS must be from 1 to ${limits.maxLiveRuns}, got ${value}`,
      }
    );
});

// 비용을 확인할 수 없는 모델은 고르지 못한다. 제품의 무료 모델 선택만 쓴다.
test("a launch that names a model is refused with the variable", () => {
  for (const variable of ["BABOJUBOT_CHAOS_MODEL", "BABOJUBOT_CHAOS_ALT_MODEL"])
    refused(
      ["--allow-live"],
      { [variable]: "opencode/some-model" },
      {
        code: "MODEL_OVERRIDE_FORBIDDEN",
        detail: { code: "MODEL_OVERRIDE_FORBIDDEN", variable },
        message: `${variable} is not supported: the harness cannot confirm that a chosen model is free, so it uses the product's free-model choice only`,
      }
    );
});

test("a launch with permission keeps the scene order and a budget up to the limit", () => {
  assert.deepEqual(parseLaunch(["--allow-live"], { CI: "false" }, sceneIds), {
    scenes: sceneIds,
    maxLiveRuns: limits.maxLiveRuns,
  });
  assert.deepEqual(
    parseLaunch(
      ["--allow-live", "--scenes=c,a"],
      { BABOJUBOT_CHAOS_MAX_LIVE_RUNS: "10" },
      sceneIds
    ),
    { scenes: ["a", "c"], maxLiveRuns: 10 }
  );
});

// 문서(docs/providers.md)가 운영자에게 약속한 범위다: 상한을 바꾸면 문서와 함께 이 숫자를 바꾼다.
test("the live run budget is 24 by default, takes 24 and refuses 25", () => {
  assert.equal(parseLaunch(["--allow-live"], {}, sceneIds).maxLiveRuns, 24);
  assert.equal(
    parseLaunch(
      ["--allow-live"],
      { BABOJUBOT_CHAOS_MAX_LIVE_RUNS: "24" },
      sceneIds
    ).maxLiveRuns,
    24
  );
  refused(
    ["--allow-live"],
    { BABOJUBOT_CHAOS_MAX_LIVE_RUNS: "25" },
    {
      code: "BUDGET_OUT_OF_RANGE",
      detail: { code: "BUDGET_OUT_OF_RANGE", value: 25, min: 1, max: 24 },
      message: "BABOJUBOT_CHAOS_MAX_LIVE_RUNS must be from 1 to 24, got 25",
    }
  );
});

test("a launch over the real scene list runs the chosen scenes in the list's order", () => {
  assert.deepEqual(
    parseLaunch(
      ["--allow-live", "--scenes=c,a"],
      {},
      scenes.map((scene) => scene.id)
    ).scenes,
    ["a", "c"]
  );
});
