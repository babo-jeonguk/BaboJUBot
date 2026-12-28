import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  globSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isAlias, isSeq, parse, parseDocument } from "yaml";
import { ownedTest } from "@babojubot/process/owned-test";
import { requiredVariables } from "@babojubot/process/test-needs";
import { entryState, stageTierMs } from "@babojubot/process/test-support";
import {
  ciStepMs,
  runnerTestMs,
  suiteSetupMs,
  vitestTeardownMs,
} from "@babojubot/process/test-tiers";
import {
  LookupFailure,
  annotationLines,
  gateJobName,
  gateLog,
  gateOutput,
  macosJobs,
  renderReport,
  retryError,
} from "./ci-job-failures.mjs";
import {
  fixturePrepareMs,
  fixtureRemoveMs,
} from "@babojubot/runtime/docker-fixture";
import { e2eStepCommand } from "./e2e-step.ts";
import { UnfollowableLoad, importedSpecifiers } from "./module-imports.ts";
import { volumeRun, volumeTestArgs } from "./file-boundary-command.ts";
import { codeFormatNames, codeFormats } from "./test-files.mjs";
import { testSuites } from "./test-suites.ts";

const workflow = parse(
  readFileSync(
    new URL("../.github/workflows/scaffold.yml", import.meta.url),
    "utf8"
  )
);
// macOS·Windows도 필수다. 실제 프로그램 연결·파일 경계·부팅 검사가 시스템마다 달라 그 시스템에서만 드러나는 결함을 막는다.
const suites = [
  "unit",
  "runtime",
  "db",
  "server",
  "opencode",
  "opencode-newest",
  "macos",
  "windows",
  "e2e-windows-1",
  "e2e-windows-2",
  "e2e-windows",
];
const fileSuites = ["files-linux", "files-windows", "files-macos"];
const gate = workflow.jobs.test;
const step = gate.steps.find(
  (candidate) => candidate.name === "Check test results"
);
const gateCommand = step.run.match(
  /^node (scripts\/check-ci-test-gate\.mjs)\s*$/
);
assert.ok(gateCommand, `Unsupported gate command: ${step.run}`);
// fileURLToPath는 Windows 드라이브 문자와 공백을 그대로 둔다.
const gateScript = fileURLToPath(
  new URL(`../${gateCommand[1]}`, import.meta.url)
);

/**
 * @param {{ code?: string, files?: string, changes?: string, results?: Record<string, string>,
 *   fileResults?: Record<string, string>, executablePath?: string, summary?: string }} [options]
 */
function runGate({
  code = "true",
  files = "false",
  changes = "success",
  results = {},
  fileResults = {},
  executablePath = process.env.PATH,
  summary,
} = {}) {
  const needs = {
    changes: { result: changes, outputs: { code, files } },
    "test-packages": { result: code === "false" ? "skipped" : "success" },
    ...Object.fromEntries(
      suites.map((suite) => [
        `test-${suite}`,
        {
          result: results[suite] ?? (code === "false" ? "skipped" : "success"),
        },
      ])
    ),
    ...Object.fromEntries(
      fileSuites.map((suite) => [
        suite,
        {
          result:
            fileResults[suite] ?? (files === "true" ? "success" : "skipped"),
        },
      ])
    ),
  };
  const env = { PATH: executablePath };
  if (summary) env.GITHUB_STEP_SUMMARY = summary;
  // Windows child processes may need the system root to load runtime DLLs.
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  // 실패 이유 조회용 토큰. 시험에서는 비워 조회 없이 판정만 본다.
  const { GITHUB_TOKEN: token, ...bindings } = step.env;
  assert.equal(token, "${{ github.token }}");
  for (const [name, expression] of Object.entries(bindings)) {
    if (name === "NODE_OPTIONS") {
      assert.equal(expression, "");
      env[name] = expression;
      continue;
    }
    const match = expression.match(
      /^\$\{\{\s*needs\.([\w-]+)\.(result|outputs\.code|outputs\.files)\s*\}\}$/
    );
    assert.ok(match, `Unsupported gate binding: ${name}=${expression}`);
    const value = match[2]
      .split(".")
      .reduce((object, key) => object?.[key], needs[match[1]]);
    env[name] = value ?? "";
  }
  // 판정 스크립트는 환경만 읽고 하위 프로그램을 띄우지 않는 프로그램 한 번이다(`stageTierMs.step`).
  const result = spawnSync(process.execPath, [gateScript], {
    env,
    encoding: "utf8",
    timeout: stageTierMs.step,
    killSignal: "SIGKILL",
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

/** @typedef {import("./ci-job-failures.mjs").Failure} Failure */
/** @typedef {import("./ci-job-failures.mjs").GateNote} GateNote */
/** @typedef {import("./ci-job-failures.mjs").Unwritten} Unwritten */

/** GitHub는 name이 없는 job을 id로 보여 준다. */
const jobName = (/** @type {string} */ id) => workflow.jobs[id].name ?? id;

/**
 * 시험 환경에는 저장소·실행 값이 없어 판정 스크립트는 job 기록을 조회하지 못하고 모든 실패를 알 수 없음으로 둔다.
 * @param {Failure[]} failures
 */
const unreadRows = (failures) =>
  failures.map((each) => ({
    ...each,
    kind: /** @type {const} */ ("unknown"),
    cause: /** @type {const} */ ({
      code: "JOB_LIST_UNREAD",
      failure: new LookupFailure({ code: "MISSING_INPUT", key: "repository" }),
    }),
  }));

/**
 * 판정 스크립트의 종료와 출력 전체.
 * @param {{ pass?: { code: string, files: string }, failures?: Failure[], notes?: GateNote[], unwritten?: Unwritten }} expected
 */
function gateRun({ pass, failures = [], notes = [], unwritten }) {
  const report = renderReport(unreadRows(failures), notes);
  return {
    status: failures.length === 0 && notes.length === 0 ? 0 : 1,
    signal: null,
    stdout: gateOutput(pass, {
      report,
      annotations: annotationLines({ unverified: [], unwritten }),
    }),
    stderr: gateLog(failures, notes),
  };
}

/** @param {{ status: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string }} result */
const outputOf = ({ status, signal, stdout, stderr }) => ({
  status,
  signal,
  stdout,
  stderr,
});

/**
 * @param {Parameters<typeof runGate>[0]} input
 * @param {{ failures?: Failure[], notes?: GateNote[] }} expected
 */
function assertRejected(input, expected) {
  assert.deepEqual(outputOf(runGate(input)), gateRun(expected));
}

/**
 * @param {Parameters<typeof runGate>[0]} input
 * @param {{ code: string, files: string }} pass
 */
function assertAccepted(input, pass) {
  assert.deepEqual(outputOf(runGate(input)), gateRun({ pass }));
}

/**
 * 판정 스크립트가 job summary를 쓰다 받는 것과 같은 Node 오류를 시험이 같은 쓰기로 직접 일으켜 얻는다.
 * @param {string} file
 */
function writeFailure(file) {
  /** @type {unknown} */
  let failure;
  assert.throws(
    () => appendFileSync(file, ""),
    (error) => {
      failure = error;
      return error instanceof Error;
    }
  );
  return failure;
}

test("each mandatory suite has its own job result and direct gate dependency", () => {
  assert.equal(gate.name, "ci / test");
  assert.equal(gate.if, "always()");
  assert.ok(gate.needs.includes("changes"));
  for (const suite of suites) {
    const id = `test-${suite}`;
    assert.ok(workflow.jobs[id], `Missing independent job ${id}`);
    assert.equal(workflow.jobs[id].strategy?.matrix, undefined);
    assert.ok(gate.needs.includes(id), `Gate must directly need ${id}`);
    assert.ok(
      Object.values(step.env).some((binding) =>
        binding.includes(`needs.${id}.result`)
      ),
      `Gate must receive ${id}'s own result`
    );
  }
});

/** Windows job에는 없는 macOS job의 step. Windows에서는 boot-check가 강제로 끝난 서버 뒤의 다시 켜기를 본다. */
const macosDatabaseEnd = {
  name: "Check the database after a sudden server end",
  suites: ["db-sudden-end"],
};

/** 기록표에 적은 step의 시한은 job마다의 평소 몫으로 티어 식이 정하므로, 같은 모양의 job끼리도 다를 수 있다. */
const formulaLimitsDropped = (
  /** @type {string} */ id,
  /** @type {{ name?: string, "timeout-minutes"?: unknown }[]} */ steps
) => {
  const timed = new Set(
    timedJobs.find((each) => each.id === id)?.steps.map((each) => each.name)
  );
  return steps.map((step) => {
    if (step.name === undefined || !timed.has(step.name)) return step;
    const { "timeout-minutes": _formula, ...rest } = step;
    return rest;
  });
};

test("runs the macOS and Windows suites on their own systems", () => {
  assert.equal(workflow.jobs.portable, undefined);
  for (const os of ["macos", "windows"]) {
    const job = workflow.jobs[`test-${os}`];
    assert.equal(job["runs-on"], `${os}-latest`);
    assert.equal(job.name, `runtime on ${os}-latest`);
    assert.equal(job.if, "needs.changes.outputs.code == 'true'");
  }
  const windows = [...workflow.jobs["test-windows"].steps];
  const fileStepIndex = windows.findIndex(
    (step) =>
      step.run ===
      "pnpm --filter @babojubot/server exec vitest run --config vitest.files.config.ts"
  );
  assert.ok(fileStepIndex >= 0, "Missing the default Windows file suite");
  const { env, ...fileStep } = windows[fileStepIndex];
  assert.deepEqual(env, { BABOJUBOT_REQUIRE_WINDOWS_SHORT_NAMES: "1" });
  windows[fileStepIndex] = fileStep;
  const [ownSuite] = macosDatabaseEnd.suites;
  const macos = workflow.jobs["test-macos"].steps
    .filter((step) => step.name !== macosDatabaseEnd.name)
    .map((step) =>
      step.name === "Check test counts"
        ? { ...step, run: step.run.replace(`,${ownSuite}`, "") }
        : step
    );
  assert.deepEqual(
    formulaLimitsDropped("test-windows", windows),
    formulaLimitsDropped("test-macos", macos)
  );
  // Python과 권한 비트는 Windows에 없어 필수로 두면 시험 파일이 실패한다. 그 밖의 필수는 같다.
  assert.deepEqual(
    {
      ...workflow.jobs["test-windows"].env,
      BABOJUBOT_REQUIRE_PYTHON: "1",
      BABOJUBOT_REQUIRE_PERMISSION_DENIAL: "1",
    },
    workflow.jobs["test-macos"].env
  );
  for (const required of [
    "BABOJUBOT_REQUIRE_PYTHON",
    "BABOJUBOT_REQUIRE_PERMISSION_DENIAL",
  ])
    assert.equal(workflow.jobs["test-windows"].env[required], undefined);
});

// 재어 보고 없으면 건너뛰는 시험은 선언한 건너뜀이라 판정기를 지난다. 어느 job도 필수로 두지 않으면 어디서도 돌지 않을 수 있다.
test("requires every measured need in at least one job", () => {
  const required = new Set(
    Object.values(workflow.jobs).flatMap((job) =>
      [job, ...(job.steps ?? [])].flatMap(({ env = {} }) =>
        Object.keys(env).filter((name) => env[name] === "1")
      )
    )
  );
  assert.deepEqual(
    requiredVariables.filter((variable) => !required.has(variable)),
    []
  );
});

// 단계를 복사해 두면 한쪽만 고쳐져 한 판에서만 시험이 빠지거나 건너뛸 수 있어 anchor의 alias로 같은 단계를 쓴다.
test("runs the real OpenCode CLI suite once per version from one step definition", () => {
  const document = parseDocument(
    readFileSync(
      new URL("../.github/workflows/scaffold.yml", import.meta.url),
      "utf8"
    )
  );
  const defined = document.getIn(["jobs", "test-opencode", "steps"], true);
  const reused = document.getIn(
    ["jobs", "test-opencode-newest", "steps"],
    true
  );
  assert.ok(isSeq(defined), "test-opencode must define the steps");
  assert.ok(defined.anchor, "test-opencode's steps need an anchor");
  assert.ok(
    isAlias(reused) && reused.source === defined.anchor,
    "test-opencode-newest must reuse test-opencode's steps by alias"
  );
  const oldest = workflow.jobs["test-opencode"];
  const newest = workflow.jobs["test-opencode-newest"];
  assert.equal(oldest.name, "tests / opencode");
  assert.equal(newest.name, "tests / opencode newest");
  for (const job of [oldest, newest]) {
    assert.equal(job["runs-on"], "ubuntu-24.04");
    assert.equal(job.if, "needs.changes.outputs.code == 'true'");
    assert.match(job.env.OPENCODE_VERSION, /^\d+\.\d+\.\d+$/);
  }
  assert.notEqual(oldest.env.OPENCODE_VERSION, newest.env.OPENCODE_VERSION);
  const { OPENCODE_VERSION: _oldest, ...oldestEnv } = oldest.env;
  const { OPENCODE_VERSION: _newest, ...newestEnv } = newest.env;
  assert.deepEqual(newestEnv, oldestEnv);
  assert.equal(newest["timeout-minutes"], oldest["timeout-minutes"]);
});

test("splits the Windows E2E into two shard jobs and judges their reports together", () => {
  const shards = [1, 2].map((n) => workflow.jobs[`test-e2e-windows-${n}`]);
  const stopCheck = (each) =>
    /--config vitest\.stop\.config\.ts/.test(each.run ?? "");
  shards.forEach((job, i) => {
    const n = i + 1;
    assert.equal(job.name, `e2e on windows-latest (${n}/2)`);
    assert.equal(job["runs-on"], "windows-latest");
    assert.equal(job.if, "needs.changes.outputs.code == 'true'");
    assert.ok(job["timeout-minutes"] > 0);
    const runs = job.steps.map((each) => each.run ?? "");
    assert.ok(
      runs.some((run) => /playwright install chromium/.test(run)),
      "Chromium"
    );
    assert.ok(
      runs.includes(`${e2eStepCommand.windows} --shard=${n}/2`),
      `shard ${n}/2`
    );
    for (const each of job.steps)
      assert.notEqual(each["continue-on-error"], true);
    const uploads = job.steps.filter((each) =>
      each.uses?.startsWith("actions/upload-artifact@")
    );
    // 실패해도 보고서는 넘겨 판정 job이 수를 남긴다. 다시 돌린 시도도 같은 이름으로 찾는다.
    const report = uploads.find(
      (each) => each.with.path === "apps/web/test-results/e2e-report.json"
    );
    assert.equal(report?.if, "${{ !cancelled() }}");
    assert.equal(report.with.name, `e2e-windows-report-${n}`);
    assert.equal(report.with.overwrite, true);
    const traces = uploads.find(
      (each) => each.with.path === "apps/web/test-results/"
    );
    assert.equal(traces?.if, "failure()");
  });
  assert.deepEqual(
    shards.map((job) => job.steps.some(stopCheck)),
    [true, false]
  );
  // 멈춤 시험의 수 확인(check-test-reports)도 1/2에만 있어 견주지 않는다.
  const stopOnly = (each) =>
    stopCheck(each) || /check-test-reports\.mjs/.test(each.run ?? "");
  const shape = (job, n) =>
    JSON.stringify(
      formulaLimitsDropped(
        `test-e2e-windows-${n}`,
        job.steps.filter((each) => !stopOnly(each))
      )
    )
      .replaceAll(`${n}/2`, "N/2")
      .replaceAll(`-${n}"`, '-N"');
  assert.equal(shape(shards[0], 1), shape(shards[1], 2));

  const judge = workflow.jobs["test-e2e-windows"];
  assert.equal(judge.name, "e2e on windows-latest");
  assert.deepEqual(judge.needs, [
    "changes",
    "test-e2e-windows-1",
    "test-e2e-windows-2",
  ]);
  assert.equal(
    judge.if,
    "${{ always() && needs.changes.outputs.code == 'true' }}"
  );
  const downloads = judge.steps.filter((each) =>
    each.uses?.startsWith("actions/download-artifact@")
  );
  assert.deepEqual(
    downloads.map((each) => [each.with.name, each.with.path]),
    [
      ["e2e-windows-report-1", "e2e-reports/1"],
      ["e2e-windows-report-2", "e2e-reports/2"],
    ]
  );
  assert.equal(downloads[1].if, "${{ !cancelled() }}");
  const check = judge.steps.find((each) =>
    /check-e2e-report\.mjs/.test(each.run ?? "")
  );
  assert.equal(
    check?.run,
    "node scripts/check-e2e-report.mjs --os windows e2e-reports/1/e2e-report.json e2e-reports/2/e2e-report.json"
  );
  assert.equal(check.if, "${{ !cancelled() }}");
  for (const each of judge.steps)
    assert.notEqual(each["continue-on-error"], true);
  const linux = workflow.jobs["test-e2e-linux"].steps.find((each) =>
    /check-e2e-report\.mjs/.test(each.run ?? "")
  );
  assert.equal(linux?.if, "${{ !cancelled() && env.RUN == 'true' }}");
  assert.equal(
    linux.run,
    "node scripts/check-e2e-report.mjs --os linux apps/web/test-results/e2e-report.json"
  );
});

test("each file-system verification has its own job, runs only for file-boundary changes, and is a direct gate dependency", () => {
  assert.equal(
    workflow.jobs.changes.outputs.files,
    "${{ steps.diff.outputs.files }}"
  );
  for (const id of fileSuites) {
    const job = workflow.jobs[id];
    assert.ok(job, `Missing independent job ${id}`);
    assert.equal(job.strategy?.matrix, undefined);
    assert.equal(job.if, "needs.changes.outputs.files == 'true'");
    assert.ok(job["timeout-minutes"] > 0, `${id} needs a time limit`);
    assert.ok(gate.needs.includes(id), `Gate must directly need ${id}`);
    assert.ok(
      Object.values(step.env).some((binding) =>
        binding.includes(`needs.${id}.result`)
      ),
      `Gate must receive ${id}'s own result`
    );
    // 준비가 실패해도 남은 볼륨 검사와 결과 집계·정리는 돈다. 실패를 성공으로 바꾸는 continue-on-error는 쓰지 않는다.
    for (const each of job.steps)
      assert.notEqual(each["continue-on-error"], true);
    assert.ok(
      job.steps.some((each) =>
        /file-boundary-report\.mjs/.test(each.run ?? "")
      ),
      `${id} must aggregate its volumes`
    );
  }
});

test("runs the default-volume file checks in the macOS and Windows jobs unless the full verification runs", () => {
  for (const os of ["macos", "windows"]) {
    const files = workflow.jobs[`test-${os}`].steps.find((each) =>
      /vitest\.files\.config\.ts/.test(each.run ?? "")
    );
    assert.equal(files.if, "needs.changes.outputs.files != 'true'");
  }
});

test("lets an agent run the whole verification on a branch or an exact commit by hand and cancels superseded PR runs", () => {
  assert.ok("workflow_dispatch" in workflow.on);
  assert.equal(workflow.on.workflow_dispatch.inputs.sha.required, false);
  assert.equal(
    workflow.concurrency["cancel-in-progress"],
    "${{ github.event_name == 'pull_request' }}"
  );
  // 두 수동 실행이 서로 다른 SHA면 같은 대기열을 나누지 않는다.
  assert.match(workflow.concurrency.group, /inputs\.sha/);
  // 모든 job이 지정한 SHA를 받는다(없으면 이벤트의 기본 commit).
  for (const [name, job] of Object.entries(workflow.jobs))
    assert.deepEqual(
      (job.steps ?? [])
        .filter((step) => step.uses?.startsWith("actions/checkout@"))
        .map((step) => step.with?.ref),
      ["${{ inputs.sha }}"],
      `${name} checkout`
    );
  // 지정한 값이 짧은 SHA나 브랜치 이름이면 다른 commit을 검증한 것으로 보이지 않게 실패한다. 나머지 job은 changes 뒤에 돈다.
  const verify = workflow.jobs.changes.steps.find((step) =>
    /git rev-parse HEAD/.test(step.run ?? "")
  );
  assert.equal(verify?.if, "inputs.sha != ''");
  for (const [name, job] of Object.entries(workflow.jobs))
    if (name !== "changes")
      assert.ok(
        [job.needs].flat().includes("changes"),
        `${name} needs changes`
      );
});

test("accepts code only when every test job succeeded", () => {
  assertAccepted({}, { code: "true", files: "false" });
});

test("accepts Markdown-only changes when every test job was skipped", () => {
  assertAccepted({ code: "false" }, { code: "false", files: "false" });
});

test("accepts a file-boundary change only when every file-system verification succeeded", () => {
  assertAccepted({ files: "true" }, { code: "true", files: "true" });
});

for (const suite of fileSuites) {
  for (const result of ["failure", "cancelled", "skipped", ""]) {
    test(`rejects a file-boundary change with ${suite}=${result || "missing"}`, () => {
      assertRejected(
        { files: "true", fileResults: { [suite]: result } },
        { failures: [{ name: jobName(suite), result, expected: "success" }] }
      );
    });
  }
  for (const result of ["success", "failure", "cancelled", ""]) {
    test(`rejects ${suite}=${result || "missing"} when the file boundary did not change`, () => {
      assertRejected(
        { fileResults: { [suite]: result } },
        { failures: [{ name: jobName(suite), result, expected: "skipped" }] }
      );
    });
  }
}

for (const files of ["", "unknown"]) {
  test(`rejects files=${files || "missing"}`, () =>
    assertRejected(
      { files },
      {
        notes: [
          { code: "FILES_OUTPUT_UNKNOWN", value: files, codeValue: "true" },
        ],
      }
    ));
}

test("rejects a file-boundary change reported for a Markdown-only change", () => {
  assertRejected(
    { code: "false", files: "true" },
    {
      notes: [
        { code: "FILES_OUTPUT_UNKNOWN", value: "true", codeValue: "false" },
      ],
    }
  );
});

for (const suite of suites) {
  const name = jobName(`test-${suite}`);
  for (const result of ["failure", "cancelled", "skipped", ""]) {
    test(`rejects ${suite}=${result || "missing"} despite a successful matrix summary`, () => {
      assertRejected(
        { results: { [suite]: result } },
        { failures: [{ name, result, expected: "success" }] }
      );
    });
  }
  for (const result of ["success", "failure", "cancelled", ""]) {
    test(`rejects Markdown-only ${suite}=${result || "missing"} despite a skipped matrix summary`, () => {
      assertRejected(
        { code: "false", results: { [suite]: result } },
        { failures: [{ name, result, expected: "skipped" }] }
      );
    });
  }
}

for (const changes of ["failure", "cancelled", "skipped", ""]) {
  test(`rejects changes=${changes || "missing"}`, () => {
    const failures = [
      { name: jobName("changes"), result: changes, expected: "success" },
    ];
    assertRejected({ changes }, { failures });
    assertRejected({ changes, code: "false" }, { failures });
  });
}

for (const code of ["", "unknown"]) {
  test(`rejects code=${code || "missing"}`, () =>
    assertRejected(
      { code },
      { notes: [{ code: "CODE_OUTPUT_UNKNOWN", value: code }] }
    ));
}

// Windows 개발에는 셸 설치 없이 Node·Git만 필요하다.
ownedTest(
  "runs the real workflow gate without any executable on PATH",
  "quick",
  async (owner) => {
    const emptyPath = await owner.within(
      owner.make("ci-gate-no-shell-"),
      "SCRIPT_TEST_FOLDER"
    );
    assertAccepted(
      { executablePath: emptyPath },
      { code: "true", files: "false" }
    );
    assertAccepted(
      { code: "false", executablePath: emptyPath },
      { code: "false", files: "false" }
    );
    assertRejected(
      { executablePath: emptyPath, results: { opencode: "cancelled" } },
      {
        failures: [
          {
            name: jobName("test-opencode"),
            result: "cancelled",
            expected: "success",
          },
        ],
      }
    );
  }
);

// 실패 이유는 job 이름으로 job 기록을 찾는다. 판정 스크립트의 이름이 workflow의 name과 같아야 한다.
ownedTest(
  "names each failed job by its workflow name in the log and the job summary",
  "quick",
  async (owner) => {
    const dir = await owner.within(
      owner.make("ci-gate-summary-"),
      "SCRIPT_TEST_FOLDER"
    );
    for (const suite of suites) {
      const summary = path.join(dir, `${suite}.md`);
      const failures = [
        {
          name: jobName(`test-${suite}`),
          result: "cancelled",
          expected: "success",
        },
      ];
      assert.deepEqual(
        outputOf(runGate({ results: { [suite]: "cancelled" }, summary })),
        gateRun({ failures })
      );
      // 토큰이 없어 조회하지 못한 job은 알 수 없음이다. 판정은 그대로 실패다.
      assert.equal(
        readFileSync(summary, "utf8"),
        renderReport(unreadRows(failures)),
        suite
      );
    }
    for (const suite of fileSuites)
      assertRejected(
        { files: "true", fileResults: { [suite]: "failure" } },
        {
          failures: [
            { name: jobName(suite), result: "failure", expected: "success" },
          ],
        }
      );
  }
);

test("lists every failed job, not only the first", () => {
  assertRejected(
    { results: { unit: "failure", macos: "cancelled" } },
    {
      failures: [
        { name: jobName("test-unit"), result: "failure", expected: "success" },
        {
          name: jobName("test-macos"),
          result: "cancelled",
          expected: "success",
        },
      ],
    }
  );
});

ownedTest(
  "writes 'no failures' to the job summary when the gate passes",
  "quick",
  async (owner) => {
    const dir = await owner.within(
      owner.make("ci-gate-summary-"),
      "SCRIPT_TEST_FOLDER"
    );
    const summary = path.join(dir, "summary.md");
    assert.deepEqual(
      outputOf(runGate({ summary })),
      gateRun({ pass: { code: "true", files: "false" } })
    );
    assert.equal(readFileSync(summary, "utf8"), renderReport([]));
  }
);

// 건너뛴 job이 있을 때 표를 못 쓰면 실패하는 규칙은 GitHub API가 있어야 생기므로 judgeFailures 시험이 본다(scripts/ci-job-failures.test.mjs).
ownedTest(
  "keeps the verdict and warns when it cannot write the job summary and skipped nothing",
  "quick",
  async (owner) => {
    const dir = await owner.within(
      owner.make("ci-gate-summary-"),
      "SCRIPT_TEST_FOLDER"
    );
    const summary = path.join(dir, "missing", "summary.md");
    /** @type {Unwritten} */
    const unwritten = {
      code: "SUMMARY_WRITE_FAILED",
      cause: writeFailure(summary),
    };
    assert.deepEqual(
      outputOf(runGate({ summary })),
      gateRun({ pass: { code: "true", files: "false" }, unwritten })
    );
    assert.deepEqual(
      outputOf(runGate({ results: { unit: "failure" }, summary })),
      gateRun({
        failures: [
          {
            name: jobName("test-unit"),
            result: "failure",
            expected: "success",
          },
        ],
        unwritten,
      })
    );
  }
);

test("lets the gate read job records and notes but not rerun anything", () => {
  assert.deepEqual(gate.permissions, {
    contents: "read",
    actions: "read",
    checks: "read",
  });
});

test("covers exactly the jobs that run on macOS with the unassigned macOS rule", () => {
  const onMacos = Object.values(workflow.jobs)
    .filter((job) => job["runs-on"] === "macos-latest")
    .map((job) => job.name);
  assert.deepEqual([...macosJobs].sort(), onMacos.sort());
  assert.equal(gateJobName, gate.name);
});

const runSteps = (job) => job.steps.filter((each) => each.run);
// 단계 시한에 걸린 단계는 실패로 끝나고 뒤의 두 보고 단계(`!cancelled()`·`failure()`)가 모두 돈다(GitHub Actions run 44133006534에서 확인).
test("gives test and install steps time limits that fit inside the job's with room for reports", () => {
  /** @type {[string, RegExp][]} */
  const timed = [
    ["test-e2e-linux", /playwright\/test|playwright install/],
    ["check", /run-node-tests/],
    ["test-unit", /run test/],
    ["test-runtime", /run test|apt-get/],
    ["test-db", /run test|check-test-exit-code|run-node-tests/],
    ["test-server", /vitest run/],
    ["test-opencode", /vitest run|curl /],
    ["test-opencode-newest", /vitest run|curl /],
    ["test-macos", /runtime test|vitest|run-node-tests/],
    ["test-windows", /runtime test|vitest|run-node-tests/],
    ["test-e2e-windows-1", /vitest|playwright/],
    ["test-e2e-windows-2", /playwright/],
  ];
  for (const [id, pattern] of timed) {
    const job = workflow.jobs[id];
    const steps = runSteps(job).filter((each) => pattern.test(each.run));
    assert.ok(steps.length > 0, id);
    for (const each of steps)
      assert.ok(each["timeout-minutes"] > 0, `${id}: ${each.run}`);
    const total = job.steps.reduce(
      (sum, each) => sum + (each["timeout-minutes"] ?? 0),
      0
    );
    assert.ok(total <= job["timeout-minutes"] - 5, `${id}: ${total} minutes`);
  }
});

/** @typedef {import("./test-suites.ts").TestSuite} TestSuite */
/** @typedef {TestSuite & Pick<import("@babojubot/process/test-tiers").SuiteStep, "tier" | "owner">} TieredSuite */

const minuteMs = 60_000;

/** @typedef {{ jobs: Record<string, { "timeout-minutes"?: unknown, strategy?: { matrix?: unknown }, steps: { name?: string, run?: string, "timeout-minutes"?: unknown }[] }> }} Workflow */
/** @typedef {{ id: string, reserveMinutes: number, steps: { name: string, suites: string[], usualMs: number }[] }} TimedJob */

/** @typedef {Map<string, { folder: string, scripts: Record<string, string> }>} WorkspacePackages */

/** @typedef {{ code: "JOB_LISTED_TWICE" | "JOB_MISSING" | "MATRIX_JOB", job: string } | { code: "SUITE_UNRECORDED", suite: string } | { code: "STEP_MISSING" | "STEP_NAME_TWICE" | "UNREAD_COMMAND" | "UNREAD_LIMIT", job: string, step: string | undefined }} LimitPlace */

/** @typedef {{ code: "SUITE_UNTIMED" | "SUITE_STEP_UNKNOWN", job: string, step?: string, suite: string } | { code: "SUITE_RUN_TWICE", job: string, suite: string, steps: string[] } | { code: "STEP_SUITES", job: string, step: string, expected: string[], actual: string[] }} LimitRun */

/** @typedef {{ code: "STEP_LIMIT", job: string, step: string, expected: number, actual: unknown } | { code: "JOB_LIMIT", job: string, expected: number, actual: unknown }} LimitValue */

/** @typedef {LimitPlace | LimitRun | LimitValue} LimitProblem */

/** vitest가 `--config` 없이 찾는 설정 파일 가운데 이 저장소가 쓰는 이름. */
const defaultVitestConfig = "vitest.config.ts";

/**
 * step 명령이 돌리는 스위트 이름. 셸·Actions 표현식은 풀지 않고 아는 모양만 읽으며, 그 밖은 undefined다.
 * @type {(run: string, suites: TestSuite[], packages: WorkspacePackages) => string[] | undefined}
 */
const suitesRunBy = (run, suites, packages) => {
  // 볼륨 step은 볼륨 하나에 server 파일 시험 명령을 한 번 띄운다(`file-boundary-run.mjs`).
  if (volumeOf(run) !== undefined)
    return suitesRunBy(`pnpm ${volumeTestArgs.join(" ")}`, suites, packages);
  const [, nodeList] =
    /^node scripts\/run-node-tests\.mjs ([\w-]+(?:,[\w-]+)*)$/.exec(run) ?? [];
  if (nodeList !== undefined) {
    const nodeSuites = nodeList.split(",");
    // 실행기는 같은 이름을 두 번 적은 목록을 거절한다.
    return new Set(nodeSuites).size === nodeSuites.length &&
      nodeSuites.every((name) =>
        suites.some((suite) => suite.runner === "node" && suite.name === name)
      )
      ? nodeSuites
      : undefined;
  }
  // 셸이나 pnpm을 사이에 두지 않는 E2E 단계(`e2e-step.ts`).
  const [, e2eFolder] =
    /^cd ([\w./-]+) && (?:exec )?node node_modules\/@playwright\/test\/cli\.js test(?: --shard=\d+\/\d+)?$/.exec(
      run
    ) ?? [];
  if (e2eFolder !== undefined) {
    const suite = suites.find(
      (each) => each.runner === "playwright" && each.folder === e2eFolder
    );
    return suite === undefined ? undefined : [suite.name];
  }
  const [, filters, script] =
    /^pnpm((?: --filter [\w@/.-]+)+) (?:run )?([\w:-]+)$/.exec(run) ?? [];
  const [, execFilter, execRun] =
    /^pnpm --filter ([\w@/.-]+) exec (vitest run(?: --config [\w.-]+)?|playwright test(?: --shard=\d+\/\d+)?)$/.exec(
      run
    ) ?? [];
  const packageNames =
    filters?.split(" --filter ").slice(1) ??
    (execFilter === undefined ? [] : [execFilter]);
  // pnpm은 같은 필터를 한 번만 돌리므로 반복한 필터를 실행 횟수로 읽을 근거가 없다.
  if (
    packageNames.length === 0 ||
    new Set(packageNames).size < packageNames.length
  )
    return undefined;
  const names = [];
  for (const name of packageNames) {
    const workspace = packages.get(name);
    const commands =
      execRun !== undefined
        ? [execRun]
        : script !== undefined
          ? workspace?.scripts[script]?.split(" && ")
          : undefined;
    if (workspace === undefined || commands === undefined) return undefined;
    for (const command of commands) {
      // 조각 하나도 스위트 전체와 같은 식으로 센다: 평소 몫만 조각의 것이고, 멈춤과 정리의 몫은 같다.
      if (/^playwright test(?: --shard=\d+\/\d+)?$/.test(command)) {
        const suite = suites.find(
          (each) =>
            each.runner === "playwright" && each.folder === workspace.folder
        );
        if (suite === undefined) return undefined;
        names.push(suite.name);
        continue;
      }
      const [whole, config = defaultVitestConfig] =
        /^vitest run(?: --config ([\w.-]+))?$/.exec(command) ?? [];
      const suite = suites.find(
        (each) =>
          each.runner === "vitest" &&
          each.folder === workspace.folder &&
          each.config === config
      );
      if (whole === undefined || suite === undefined) return undefined;
      names.push(suite.name);
    }
  }
  return names;
};

/**
 * 볼륨 step이 도는 볼륨 이름. 셸 단어로 나눈 명령이 `node scripts/file-boundary-run.mjs`와 실행기가 받아들이는 인수(`volumeRun`)일 때만
 * 읽고, 그 밖은 undefined다. 따옴표 없는 단어는 영문자·숫자·`_./-`만, 큰따옴표 안은 명령 치환이 없을 때만, 줄바꿈은 끝에만 둔다.
 */
const volumeOf = (/** @type {string} */ run) => {
  const command = run.trimEnd();
  if (command.includes("\n")) return undefined;
  /** @type {string[]} */
  const words = [];
  const word = /[ \t]*(?:"([^"]*)"|([\w./-]+))(?=[ \t]|$)/y;
  while (word.lastIndex < command.length) {
    const at = word.lastIndex;
    const found = word.exec(command);
    if (found === null || word.lastIndex === at) return undefined;
    const [, quoted, plain = ""] = found;
    if (quoted !== undefined && /\$\(|`/.test(quoted)) return undefined;
    words.push(quoted ?? plain);
  }
  const [node, script, ...argv] = words;
  if (node !== "node" || script !== "scripts/file-boundary-run.mjs")
    return undefined;
  const read = volumeRun(argv);
  return "refused" in read ? undefined : read.volume;
};

const sortedNames = (/** @type {string[]} */ names) =>
  [...names].sort().join(",");

/** @typedef {{ step: Workflow["jobs"][string]["steps"][number], read: string[] | undefined }[]} StepRuns */

/**
 * job의 step 자리마다 명령에서 읽은 스위트 실행(읽을 수 없으면 undefined). 기록표에 있든 없든 모든 step을 한 등록부에 모은다.
 * YAML alias는 같은 step 객체로 풀리므로 객체가 아니라 자리마다 한 항목을 둔다.
 * @type {(job: Workflow["jobs"][string], suites: TestSuite[], packages: WorkspacePackages) => StepRuns}
 */
const stepRuns = (job, suites, packages) =>
  job.steps.map((step) => ({
    step,
    read:
      step.run === undefined
        ? undefined
        : suitesRunBy(step.run, suites, packages),
  }));

/**
 * 한 job에서 두 번 이상 도는 티어 스위트. step이 아니라 등록부의 실행 항목을 센다.
 * @type {(id: string, runs: StepRuns, suites: TestSuite[]) => Extract<LimitRun, { code: "SUITE_RUN_TWICE" }>[]}
 */
const runTwiceProblems = (id, runs, suites) => {
  /** @type {Map<string, { volume: string | null, step: string }[]>} */
  const runsBySuite = new Map();
  for (const { step, read } of runs) {
    // 읽을 수 없는 기록 step은 UNREAD_COMMAND로 거절되고, 기록 밖 step은 Playwright를 돌릴 때만 거절된다(`unrecordedPlaywrightProblems`).
    if (read === undefined) continue;
    const volume =
      (step.run === undefined ? undefined : volumeOf(step.run)) ?? null;
    for (const name of read)
      runsBySuite.set(name, [
        ...(runsBySuite.get(name) ?? []),
        { volume, step: step.name ?? step.run ?? "" },
      ]);
  }
  /** @type {Extract<LimitRun, { code: "SUITE_RUN_TWICE" }>[]} */
  const problems = [];
  for (const [suite, suiteRuns] of runsBySuite) {
    if (suites.find((each) => each.name === suite)?.tier === undefined)
      continue;
    // 볼륨이 다르면 같은 스위트라도 다른 실행이다. 직접 실행과 볼륨 실행을 섞으면 한 job이 그 스위트를 두 번 돈다.
    const direct = suiteRuns.some((run) => run.volume === null);
    const onVolume = suiteRuns.some((run) => run.volume !== null);
    const groups =
      direct && onVolume
        ? [suiteRuns]
        : [...new Set(suiteRuns.map((run) => run.volume))].map((volume) =>
            suiteRuns.filter((run) => run.volume === volume)
          );
    for (const group of groups)
      if (group.length > 1)
        problems.push({
          code: "SUITE_RUN_TWICE",
          job: id,
          suite,
          steps: group.map((run) => run.step),
        });
  }
  return problems;
};

/**
 * 기록한 step 하나의 식 시한(분). 판정할 수 없으면 문제를 더하고 undefined를 돌려준다.
 * @type {(id: string, each: TimedJob["steps"][number], context: { suites: TestSuite[], runs: StepRuns, twice: Set<string>, problems: LimitProblem[] }) => number | undefined}
 */
const recordedStepMinutes = (id, each, { suites, runs, twice, problems }) => {
  // 기록 step은 이름으로 찾는다. 같은 이름의 자리가 둘이면(alias 포함) 아래에서 거절하므로 찾은 항목은 하나다.
  const [run, ...sameName] = runs.filter(
    (candidate) => candidate.step.name === each.name
  );
  if (run === undefined || sameName.length > 0) {
    problems.push({
      code: run === undefined ? "STEP_MISSING" : "STEP_NAME_TWICE",
      job: id,
      step: each.name,
    });
    return undefined;
  }
  /** @type {import("@babojubot/process/test-tiers").SuiteStep[]} */
  const tiered = [];
  for (const name of each.suites) {
    const suite = suites.find((candidate) => candidate.name === name);
    if (suite?.tier === undefined)
      problems.push({
        code: "SUITE_UNTIMED",
        job: id,
        step: each.name,
        suite: name,
      });
    else tiered.push(suite);
  }
  if (tiered.length !== each.suites.length) return undefined;
  const { step, read } = run;
  if (read === undefined) {
    problems.push({ code: "UNREAD_COMMAND", job: id, step: each.name });
    return undefined;
  }
  // 두 번 도는 스위트는 등록부가 이미 거절했다. 대조와 식은 유일성을 통과한 목록만 쓴다.
  if (read.some((name) => twice.has(name))) return undefined;
  if (sortedNames(read) !== sortedNames(each.suites)) {
    problems.push({
      code: "STEP_SUITES",
      job: id,
      step: each.name,
      expected: each.suites,
      actual: read,
    });
    return undefined;
  }
  const minutes = Math.ceil(ciStepMs(tiered, each.usualMs) / minuteMs);
  if (step["timeout-minutes"] !== minutes)
    problems.push({
      code: "STEP_LIMIT",
      job: id,
      step: each.name,
      expected: minutes,
      actual: step["timeout-minutes"],
    });
  return minutes;
};

/**
 * Playwright의 판정 step은 스위트 이름을 적지 않고 다른 job에 있을 수도 있다. 그래서 그 스위트를 돌리는 step마다 기록이 있어야 하고,
 * Playwright를 돌리는데 읽지 못한 step은 무엇을 도는지 몰라 거절한다. 기록한 step은 `recordedStepMinutes`가 본다.
 * @type {(id: string, runs: StepRuns, suites: TestSuite[], timed: TimedJob | undefined) => LimitProblem[]}
 */
const unrecordedPlaywrightProblems = (id, runs, suites, timed) =>
  runs
    .filter(({ step }) => !timed?.steps.some((each) => each.name === step.name))
    .flatMap(({ step, read }) => {
      /** @type {LimitProblem[]} */
      const none = [];
      if (read === undefined)
        return /\bplaywright(?:\s+|\/)test\b/.test(step.run ?? "")
          ? [
              {
                code: /** @type {const} */ ("UNREAD_COMMAND"),
                job: id,
                step: step.name ?? step.run,
              },
            ]
          : none;
      return read
        .filter((name) => {
          const suite = suites.find((each) => each.name === name);
          return suite?.runner === "playwright" && suite.tier !== undefined;
        })
        .map((suite) => ({
          code: /** @type {const} */ ("SUITE_STEP_UNKNOWN"),
          job: id,
          step: step.name ?? step.run ?? "",
          suite,
        }));
    });

/**
 * 판정 step이 기대하는 티어 스위트마다 그것을 돌리는 기록 step이 그 job에 있어야 한다.
 * @type {(flow: Workflow, suites: TestSuite[], timedById: Map<string, TimedJob>) => LimitProblem[]}
 */
const expectedStepProblems = (flow, suites, timedById) => {
  /** @type {LimitProblem[]} */
  const problems = [];
  for (const [id, job] of Object.entries(flow.jobs)) {
    const recorded = (timedById.get(id)?.steps ?? []).filter((each) =>
      job.steps.some((step) => step.name === each.name)
    );
    for (const check of countChecks(job)) {
      const list = expectList(check.run);
      if (list === undefined) {
        problems.push({ code: "UNREAD_COMMAND", job: id, step: check.name });
        continue;
      }
      for (const name of [...list.always, ...list.withoutFiles])
        if (
          suites.find((suite) => suite.name === name)?.tier !== undefined &&
          !recorded.some((each) => each.suites.includes(name))
        )
          problems.push({ code: "SUITE_STEP_UNKNOWN", job: id, suite: name });
    }
  }
  return problems;
};

/** @type {(flow: Workflow, suites: TestSuite[], jobs: readonly TimedJob[], packages: WorkspacePackages) => LimitProblem[]} */
const timeLimitProblems = (flow, suites, jobs, packages) => {
  /** @type {LimitProblem[]} */
  const problems = [];
  /** @type {Map<string, { job: Workflow["jobs"][string], runs: StepRuns, twice: Set<string> }>} */
  const readJobs = new Map();
  for (const [id, job] of Object.entries(flow.jobs)) {
    const runs = stepRuns(job, suites, packages);
    const twice = runTwiceProblems(id, runs, suites);
    problems.push(...twice);
    readJobs.set(id, {
      job,
      runs,
      twice: new Set(twice.map((each) => each.suite)),
    });
  }
  /** @type {Map<string, TimedJob>} */
  const timedById = new Map();
  for (const timed of jobs) {
    if (timedById.has(timed.id)) {
      problems.push({ code: "JOB_LISTED_TWICE", job: timed.id });
      continue;
    }
    timedById.set(timed.id, timed);
    const read = readJobs.get(timed.id);
    if (read === undefined) {
      problems.push({ code: "JOB_MISSING", job: timed.id });
      continue;
    }
    const { job, runs, twice } = read;
    if (job.strategy?.matrix !== undefined) {
      problems.push({ code: "MATRIX_JOB", job: timed.id });
      continue;
    }
    /** @type {Map<string, number>} */
    const derived = new Map();
    let complete = true;
    for (const each of timed.steps) {
      const minutes = recordedStepMinutes(timed.id, each, {
        suites,
        runs,
        twice,
        problems,
      });
      if (minutes === undefined) complete = false;
      else derived.set(each.name, minutes);
    }
    // job 시한은 기록한 step의 식 값, 나머지 step의 시한, 준비·보고 몫을 더한 것이다.
    let total = timed.reserveMinutes;
    for (const step of job.steps) {
      const limit =
        step.name !== undefined && derived.has(step.name)
          ? derived.get(step.name)
          : step["timeout-minutes"];
      if (limit === undefined) continue;
      if (typeof limit === "number") total += limit;
      else {
        problems.push({ code: "UNREAD_LIMIT", job: timed.id, step: step.name });
        complete = false;
      }
    }
    if (complete && job["timeout-minutes"] !== total)
      problems.push({
        code: "JOB_LIMIT",
        job: timed.id,
        expected: total,
        actual: job["timeout-minutes"],
      });
  }
  problems.push(...expectedStepProblems(flow, suites, timedById));
  for (const [id, { runs }] of readJobs)
    problems.push(
      ...unrecordedPlaywrightProblems(id, runs, suites, timedById.get(id))
    );
  const recorded = new Set(
    jobs.flatMap((timed) => timed.steps.flatMap((each) => each.suites))
  );
  for (const suite of suites)
    if (suite.tier !== undefined && !recorded.has(suite.name))
      problems.push({ code: "SUITE_UNRECORDED", suite: suite.name });
  return problems;
};

/**
 * 평소 실행 몫과 job의 준비·보고 몫(고른 값)을 적은 표. 여기 적은 스위트의 step·job 시한은 티어 식이 정한다.
 * @type {readonly TimedJob[]}
 */
const timedJobs = Object.freeze([
  // 평소 몫은 job·step마다 그 묶음을 돌린 main 최근 CI 3회의 최댓값이다. 준비·보고 몫은 시한 없는 step(설치·빌드 등)의 몫이다.
  {
    id: "check",
    reserveMinutes: 5,
    steps: [
      {
        name: "Run check tests",
        suites: ["check-rules", "check-agents", "check-scripts"],
        usualMs: 167_600,
      },
    ],
  },
  {
    id: "test-unit",
    reserveMinutes: 5,
    steps: [{ name: "Run web tests", suites: ["web"], usualMs: 14_000 }],
  },
  {
    id: "test-e2e-linux",
    reserveMinutes: 5,
    steps: [{ name: "Run E2E", suites: ["e2e"], usualMs: 510_000 }],
  },
  {
    id: "test-db",
    reserveMinutes: 5,
    steps: [
      { name: "Run DB tests", suites: ["db"], usualMs: 93_000 },
      {
        name: "Check boot script isolation",
        suites: ["boot-check"],
        usualMs: 25_500,
      },
    ],
  },
  {
    id: "test-server",
    reserveMinutes: 7,
    steps: [
      { name: "Run server tests", suites: ["server"], usualMs: 290_000 },
      {
        name: "Run chaos harness tests",
        suites: ["server-chaos"],
        usualMs: 115_000,
      },
    ],
  },
  {
    id: "test-runtime",
    reserveMinutes: 5,
    steps: [
      {
        name: "Run process tests",
        suites: ["process", "process-alone"],
        usualMs: 83_000,
      },
      {
        name: "Run runtime tests",
        suites: ["files", "runtime", "runtime-alone"],
        usualMs: 217_000,
      },
    ],
  },
  ...[
    { id: "test-opencode", usualMs: 42_000 },
    { id: "test-opencode-newest", usualMs: 50_000 },
  ].map(({ id, usualMs }) => ({
    id,
    reserveMinutes: 5,
    steps: [
      {
        name: "Run real OpenCode CLI tests",
        suites: ["server-opencode"],
        usualMs,
      },
    ],
  })),
  {
    id: "test-e2e-windows-1",
    reserveMinutes: 5,
    steps: [
      {
        name: "Check server stop on this system",
        suites: ["server-stop"],
        usualMs: 56_000,
      },
      // CI run 52147517436의 272 s에 맞춘 값이다.
      { name: "Run E2E", suites: ["e2e"], usualMs: 280_000 },
    ],
  },
  {
    id: "test-e2e-windows-2",
    reserveMinutes: 5,
    steps: [{ name: "Run E2E", suites: ["e2e"], usualMs: 340_000 }],
  },
  ...[
    {
      id: "test-macos",
      usualMs: {
        process: 109_400,
        ciGate: 21_200,
        boot: 33_100,
        worker: 17_500,
        filesRuntime: 284_000,
        serverFiles: 144_000,
      },
      // 이 step은 새것이라 main의 값이 아직 없다: PR run 51984228057 한 번의 값이다.
      ownSteps: [{ ...macosDatabaseEnd, usualMs: 27_000 }],
    },
    {
      id: "test-windows",
      usualMs: {
        process: 80_200,
        ciGate: 22_000,
        boot: 17_900,
        worker: 11_500,
        filesRuntime: 171_000,
        serverFiles: 192_000,
      },
      ownSteps: [],
    },
  ].map(({ id, usualMs, ownSteps }) => ({
    id,
    reserveMinutes: 5,
    steps: [
      ...ownSteps,
      {
        name: "Check CI gate portability",
        suites: ["ci-gate"],
        usualMs: usualMs.ciGate,
      },
      {
        name: "Run process tests",
        suites: ["process", "process-alone"],
        usualMs: usualMs.process,
      },
      {
        name: "Run files and runtime tests",
        suites: ["files", "runtime", "runtime-alone"],
        usualMs: usualMs.filesRuntime,
      },
      {
        name: "Run server file tests",
        suites: ["server-files"],
        usualMs: usualMs.serverFiles,
      },
      {
        name: "Check boot script on this system",
        suites: ["boot-check"],
        usualMs: usualMs.boot,
      },
      {
        name: "Check worker runner on this system",
        suites: ["worker-runner"],
        usualMs: usualMs.worker,
      },
    ],
  })),
  // 볼륨 step마다 server 파일 시험을 한 번 돈다. 평소 몫은 그 볼륨을 돈 main run 51145003843·49251775795·49216661207의 최댓값이고,
  // 준비·보고 몫은 시한 없는 준비·보고 step(평소 2분 미만)이다.
  ...[
    { id: "files-linux", volumes: [["Check ext4", 114_000]] },
    {
      id: "files-windows",
      volumes: [
        ["Check NTFS", 176_000],
        ["Check FAT32", 37_000],
        ["Check SMB loopback", 276_000],
      ],
    },
    {
      id: "files-macos",
      volumes: [
        ["Check APFS", 153_000],
        ["Check case-sensitive APFS", 142_000],
        ["Check HFS+", 141_000],
        ["Check case-sensitive HFS+", 141_000],
      ],
    },
  ].map(({ id, volumes }) => ({
    id,
    reserveMinutes: 2,
    steps: volumes.map(([name, usualMs]) => ({
      name: String(name),
      suites: ["server-files"],
      usualMs: Number(usualMs),
    })),
  })),
]);

// 준비·회수 스크립트는 제 명령마다 상한을 두므로 단계 시한은 그 가장 긴 길이다. 회수는 앞 단계가 실패하거나 취소돼도 돈다.
test("prepares the runtime Docker fixture before the runtime tests and removes it after them, within the script's longest path", () => {
  const steps = workflow.jobs["test-runtime"].steps;
  const at = (name) => steps.findIndex((each) => each.name === name);
  const prepare = steps[at("Prepare the runtime Docker fixture")];
  const remove = steps[at("Remove the runtime Docker fixture")];
  const invocation = '--invocation "$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"';
  const script = "node scripts/prepare-runtime-docker-fixture.ts";
  assert.equal(
    prepare.run,
    [
      'out="$RUNNER_TEMP/docker-fixture.json"',
      `${script} prepare ${invocation} --out "$out"`,
      'echo "BABOJUBOT_DOCKER_FIXTURE=$out" >> "$GITHUB_ENV"',
      "",
    ].join("\n")
  );
  assert.equal(remove.run, `${script} remove ${invocation}`);
  assert.equal(remove.if, "${{ always() }}");
  assert.deepEqual(
    [prepare["timeout-minutes"], remove["timeout-minutes"]],
    [fixturePrepareMs, fixtureRemoveMs].map((ms) => Math.ceil(ms / minuteMs))
  );
  assert.ok(at("Prepare the runtime Docker fixture") < at("Run runtime tests"));
  assert.equal(at("Remove the runtime Docker fixture"), steps.length - 1);
});

test("sets the time limit of every step that runs a suite with a declared tier from the tier formula", () => {
  assert.deepEqual(
    timeLimitProblems(workflow, testSuites, timedJobs, workspacePackages()),
    []
  );
});

/** @type {TieredSuite} */
const dbSuite = {
  name: "db",
  runner: "vitest",
  folder: "packages/db",
  config: "vitest.config.ts",
  include: ["**/*.test.ts"],
  tier: "process",
  owner: { test: true, suite: true },
};
/** @type {TieredSuite} */
const bootCheckSuite = {
  name: "boot-check",
  runner: "node",
  files: ["scripts/boot-check.test.mjs"],
  tier: "process",
  owner: { test: true, suite: false },
};
/** @type {TieredSuite} */
const e2eSuite = {
  name: "e2e",
  runner: "playwright",
  folder: "apps/web",
  include: ["e2e/**/*.spec.ts"],
  tier: "process",
  owner: { test: true, suite: true },
};
const dbJob = {
  id: "test-db",
  reserveMinutes: 5,
  steps: [
    { name: "Run DB tests", suites: ["db"], usualMs: 120_000 },
    {
      name: "Check boot script isolation",
      suites: ["boot-check"],
      usualMs: 60_000,
    },
  ],
};
/** @param {string} list */
const countCheck = (list) => ({
  name: "Check test counts",
  if: "${{ !cancelled() }}",
  run: `node scripts/check-test-reports.mjs --expect ${list}`,
});
const dbSteps = () => [
  { run: "pnpm install --frozen-lockfile" },
  {
    name: "Run DB tests",
    "timeout-minutes": 21,
    run: "pnpm --filter @babojubot/db run test",
  },
  {
    name: "Check test exit codes",
    "timeout-minutes": 3,
    run: "node scripts/check-test-exit-code.mjs",
  },
  {
    name: "Check boot script isolation",
    "timeout-minutes": 13,
    run: "node scripts/run-node-tests.mjs boot-check",
  },
  countCheck("db,boot-check"),
];
/** @type {WorkspacePackages} */
const dbPackages = new Map([
  ["@babojubot/db", { folder: "packages/db", scripts: { test: "vitest run" } }],
]);
/**
 * @param {Partial<Workflow["jobs"][string]>} [changes]
 * @returns {Workflow}
 */
const dbFlow = (changes) => ({
  jobs: { "test-db": { "timeout-minutes": 42, steps: dbSteps(), ...changes } },
});
const recorded = [dbSuite, bootCheckSuite];

test("finds the step and job limits that no longer follow a changed tier", () => {
  assert.deepEqual(
    timeLimitProblems(dbFlow(), recorded, [dbJob], dbPackages),
    []
  );
  /** @type {TieredSuite} */
  const systemDb = { ...dbSuite, tier: "system" };
  const changed = [systemDb, bootCheckSuite];
  assert.deepEqual(timeLimitProblems(dbFlow(), changed, [dbJob], dbPackages), [
    {
      code: "STEP_LIMIT",
      job: "test-db",
      step: "Run DB tests",
      expected: 31,
      actual: 21,
    },
    { code: "JOB_LIMIT", job: "test-db", expected: 52, actual: 42 },
  ]);
});

test("refuses a time limit table it cannot match to the workflow and the suites", () => {
  const flow = dbFlow({
    steps: [
      ...dbSteps().map((step) =>
        step.name === "Run DB tests"
          ? { ...step, name: "Run the DB tests" }
          : step
      ),
      { name: "Prepare", "timeout-minutes": "${{ inputs.prepare }}" },
    ],
  });
  /** @type {TestSuite} */
  const untiered = {
    name: "plain",
    runner: "vitest",
    folder: "packages/db",
    config: "vitest.config.ts",
    include: ["**/*.test.ts"],
  };
  const untimedStep = {
    name: "Check test exit codes",
    suites: ["plain"],
    usualMs: 0,
  };
  assert.deepEqual(
    timeLimitProblems(
      flow,
      [...recorded, e2eSuite, untiered],
      [
        { ...dbJob, steps: [...dbJob.steps, untimedStep] },
        { id: "test-e2e", reserveMinutes: 5, steps: [] },
        dbJob,
      ],
      dbPackages
    ),
    [
      { code: "STEP_MISSING", job: "test-db", step: "Run DB tests" },
      {
        code: "SUITE_UNTIMED",
        job: "test-db",
        step: "Check test exit codes",
        suite: "plain",
      },
      { code: "UNREAD_LIMIT", job: "test-db", step: "Prepare" },
      { code: "JOB_MISSING", job: "test-e2e" },
      { code: "JOB_LISTED_TWICE", job: "test-db" },
      { code: "SUITE_STEP_UNKNOWN", job: "test-db", suite: "db" },
      { code: "SUITE_UNRECORDED", suite: "e2e" },
    ]
  );
});

test("refuses to derive the limit of a job whose matrix branches share it", () => {
  const flow = dbFlow({ strategy: { matrix: { part: ["a", "b"] } } });
  assert.deepEqual(timeLimitProblems(flow, recorded, [dbJob], dbPackages), [
    { code: "MATRIX_JOB", job: "test-db" },
  ]);
});

test("reads a comma list of node:test suites as one step that runs each of them, and no other list", () => {
  /** @type {TieredSuite} */
  const otherSuite = {
    ...bootCheckSuite,
    name: "other-check",
    files: ["scripts/other.test.mjs"],
  };
  const listJob = {
    id: "test-db",
    reserveMinutes: 5,
    steps: [
      { name: "Run DB tests", suites: ["db"], usualMs: 120_000 },
      {
        name: "Check boot script isolation",
        suites: ["boot-check", "other-check"],
        usualMs: 60_000,
      },
    ],
  };
  /** @param {string} run */
  const listed = (run) =>
    timeLimitProblems(
      dbFlow({
        steps: dbSteps().map((each) =>
          each.name === "Check boot script isolation" ? { ...each, run } : each
        ),
      }),
      [...recorded, otherSuite],
      [listJob],
      dbPackages
    );
  const unread = [
    {
      code: "UNREAD_COMMAND",
      job: "test-db",
      step: "Check boot script isolation",
    },
  ];
  assert.deepEqual(
    {
      list: listed("node scripts/run-node-tests.mjs boot-check,other-check"),
      twice: listed("node scripts/run-node-tests.mjs boot-check,boot-check"),
      vitest: listed("node scripts/run-node-tests.mjs boot-check,db"),
      part: listed(
        "node scripts/run-node-tests.mjs boot-check scripts/boot-check.test.mjs"
      ),
    },
    { list: [], twice: unread, vitest: unread, part: unread }
  );
});

/** @type {WorkspacePackages} */
const webPackages = new Map([
  [
    "@babojubot/web",
    { folder: "apps/web", scripts: { "test:e2e": "playwright test" } },
  ],
]);
const e2eStep = { name: "Run E2E", suites: ["e2e"], usualMs: 290_000 };
/**
 * E2E step 하나를 도는 job.
 * @param {string} run
 * @returns {Workflow}
 */
const e2eFlow = (run) => ({
  jobs: {
    "test-e2e": {
      "timeout-minutes": 28,
      steps: [{ name: "Run E2E", "timeout-minutes": 23, run }],
    },
  },
});

test("reads the Playwright suite from its package script, from the whole run and from one shard, and no narrower run", () => {
  /** @param {string} run */
  const problemsOf = (run) =>
    timeLimitProblems(
      e2eFlow(run),
      [e2eSuite],
      [{ id: "test-e2e", reserveMinutes: 5, steps: [e2eStep] }],
      webPackages
    );
  const unread = [{ code: "UNREAD_COMMAND", job: "test-e2e", step: "Run E2E" }];
  const exec = "pnpm --filter @babojubot/web exec playwright test";
  assert.deepEqual(
    {
      script: problemsOf("pnpm --filter @babojubot/web run test:e2e"),
      whole: problemsOf(exec),
      shard: problemsOf(`${exec} --shard=1/2`),
      linuxStep: problemsOf(e2eStepCommand.linux),
      windowsStep: problemsOf(`${e2eStepCommand.windows} --shard=1/2`),
      stepFile: problemsOf(`${e2eStepCommand.linux} e2e/home.spec.ts`),
      stepElsewhere: problemsOf(
        e2eStepCommand.linux.replace("apps/web", "apps/server")
      ),
      file: problemsOf(`${exec} e2e/home.spec.ts`),
      retries: problemsOf(`${exec} --retries=2`),
      otherConfig: problemsOf(`${exec} --config playwright.bench.config.ts`),
    },
    {
      script: [],
      whole: [],
      shard: [],
      linuxStep: [],
      windowsStep: [],
      stepFile: unread,
      stepElsewhere: unread,
      file: unread,
      retries: unread,
      otherConfig: unread,
    }
  );
});

// 사이에 pnpm이나 셸이 남으면 단계 시한의 신호가 Playwright에 닿지 않아, 끊긴 실행이 보고서와 trace를 남기지 않는다.
test("starts every E2E step so that the signal of its limit reaches Playwright", () => {
  const steps = Object.values(workflow.jobs).flatMap((job) =>
    runSteps(job)
      .filter(({ run }) => /\bplaywright(?:\s+|\/)test\b|test:e2e/.test(run))
      .filter(({ run }) => !run.startsWith("echo "))
      .map(({ run }) => ({ os: job["runs-on"], run }))
  );
  assert.deepEqual(steps, [
    { os: "ubuntu-24.04", run: e2eStepCommand.linux },
    { os: "windows-latest", run: `${e2eStepCommand.windows} --shard=1/2` },
    { os: "windows-latest", run: `${e2eStepCommand.windows} --shard=2/2` },
  ]);
});

test("refuses a job that runs the Playwright suite in a step the table does not time", () => {
  const { jobs } = e2eFlow("pnpm --filter @babojubot/web run test:e2e");
  const shard = "pnpm --filter @babojubot/web exec playwright test --shard=2/2";
  assert.deepEqual(
    timeLimitProblems(
      {
        jobs: {
          ...jobs,
          other: fixtureValue(e2eFlow(shard).jobs["test-e2e"], "job"),
        },
      },
      [e2eSuite],
      [{ id: "test-e2e", reserveMinutes: 5, steps: [e2eStep] }],
      webPackages
    ),
    [
      {
        code: "SUITE_STEP_UNKNOWN",
        job: "other",
        step: "Run E2E",
        suite: "e2e",
      },
    ]
  );
});

test("refuses a Playwright run it cannot read in a step the table does not time", () => {
  const { jobs } = e2eFlow("pnpm --filter @babojubot/web run test:e2e");
  /** @param {string} run */
  const problemsBeside = (run) =>
    timeLimitProblems(
      { jobs: { ...jobs, other: { steps: [{ name: "Look", run }] } } },
      [e2eSuite],
      [{ id: "test-e2e", reserveMinutes: 5, steps: [e2eStep] }],
      webPackages
    );
  const unread = [{ code: "UNREAD_COMMAND", job: "other", step: "Look" }];
  const exec = "pnpm --filter @babojubot/web exec playwright";
  assert.deepEqual(
    {
      file: problemsBeside(`${exec} test e2e/home.spec.ts`),
      amongOthers: problemsBeside(`echo start\n${exec} test --shard=1/2\n`),
      npx: problemsBeside("cd apps/web && npx playwright test"),
      spaced: problemsBeside(`${exec}  test --shard=1/2`),
      cli: problemsBeside(`${e2eStepCommand.windows} e2e/home.spec.ts`),
      install: problemsBeside(`${exec} install chromium`),
    },
    {
      file: unread,
      amongOthers: unread,
      npx: unread,
      spaced: unread,
      cli: unread,
      install: [],
    }
  );
});

/** @type {TieredSuite} */
const processSuite = {
  name: "process",
  runner: "vitest",
  folder: "packages/process",
  config: "vitest.config.ts",
  include: ["**/*.test.ts"],
  tier: "process",
  owner: { test: true, suite: false },
};
/** @type {TieredSuite} */
const processAloneSuite = {
  ...processSuite,
  name: "process-alone",
  config: "vitest.alone.config.ts",
  tier: "system",
  owner: { test: false, suite: false },
};
/** @type {TieredSuite} */
const filesSuite = {
  name: "files",
  runner: "vitest",
  folder: "packages/files",
  config: "vitest.config.ts",
  include: ["**/*.test.ts"],
  tier: "quick",
  owner: { test: false, suite: false },
};
/** @type {WorkspacePackages} */
const runtimePackages = new Map([
  [
    "@babojubot/process",
    {
      folder: "packages/process",
      scripts: {
        test: "vitest run && vitest run --config vitest.alone.config.ts",
      },
    },
  ],
  [
    "@babojubot/files",
    { folder: "packages/files", scripts: { test: "vitest run" } },
  ],
]);
const runtimeSuites = [processSuite, processAloneSuite, filesSuite];

/** @type {<T>(value: T | undefined, what: string) => T} */
const fixtureValue = (value, what) => {
  if (value === undefined) throw new Error(`the fixture has no ${what}`);
  return value;
};

/**
 * 기록한 step마다 식이 정한 시한을 단 워크플로.
 * @param {readonly TimedJob[]} jobs
 * @param {{ runsByStep: Record<string, string>, listsByJob: Record<string, string> }} commands
 */
function flowOf(jobs, { runsByStep: runs, listsByJob: lists }) {
  const byName = new Map(runtimeSuites.map((suite) => [suite.name, suite]));
  /** @type {Workflow["jobs"]} */
  const flowJobs = {};
  for (const timed of jobs) {
    const steps = timed.steps.map((each) => ({
      name: each.name,
      "timeout-minutes": Math.ceil(
        ciStepMs(
          each.suites.map((name) =>
            fixtureValue(byName.get(name), `suite ${name}`)
          ),
          each.usualMs
        ) / minuteMs
      ),
      run: runs[each.name],
    }));
    flowJobs[timed.id] = {
      "timeout-minutes": steps.reduce(
        (sum, step) => sum + step["timeout-minutes"],
        timed.reserveMinutes
      ),
      steps: [
        ...steps,
        countCheck(fixtureValue(lists[timed.id], `list of ${timed.id}`)),
      ],
    };
  }
  return { jobs: flowJobs };
}

const runtimeStep = {
  name: "Run runtime tests",
  suites: ["process", "process-alone", "files"],
  usualMs: 300_000,
};
const aloneStep = {
  name: "Run alone tests",
  suites: ["process-alone"],
  usualMs: 60_000,
};
const filesStep = {
  name: "Run files tests",
  suites: ["files"],
  usualMs: 60_000,
};
/** @type {TimedJob} */
const runtimeJob = {
  id: "test-runtime",
  reserveMinutes: 5,
  steps: [runtimeStep],
};
/** @type {TimedJob} */
const aloneJob = {
  id: "test-alone",
  reserveMinutes: 5,
  steps: [aloneStep, filesStep],
};
const runtimeJobs = [runtimeJob, aloneJob];
const runtimeCommands = {
  runsByStep: {
    "Run runtime tests":
      "pnpm --filter @babojubot/process --filter @babojubot/files run test",
    "Run alone tests":
      "pnpm --filter @babojubot/process exec vitest run --config vitest.alone.config.ts",
    "Run files tests": "pnpm --filter @babojubot/files exec vitest run",
  },
  listsByJob: {
    "test-runtime": "process,process-alone,files",
    "test-alone": "process-alone,files",
  },
};

test("reads the suites a step runs from its command and the package scripts and derives one limit over them", () => {
  assert.deepEqual(
    timeLimitProblems(
      flowOf(runtimeJobs, runtimeCommands),
      runtimeSuites,
      runtimeJobs,
      runtimePackages
    ),
    []
  );
});

/** @type {TieredSuite} */
const serverFilesSuite = {
  name: "server-files",
  runner: "vitest",
  folder: "apps/server",
  config: "vitest.files.config.ts",
  include: ["test/workspace.test.ts"],
  tier: "process",
  owner: { test: true, suite: false },
};
/** @type {WorkspacePackages} */
const serverPackages = new Map([
  ["@babojubot/server", { folder: "apps/server", scripts: {} }],
]);
/** 볼륨 하나를 도는 step(`file-boundary-run.mjs`). 볼륨마다 스위트를 한 번 돈다. */
const volumeStep = (volume, usualMs = 120_000) => ({
  step: { name: `Check ${volume}`, suites: ["server-files"], usualMs },
  run: `node scripts/file-boundary-run.mjs --volume ${volume} --fs ${volume} --dir "$FILES_${volume}" --case sensitive --nfd sensitive`,
});
/** @type {(volumes: string[]) => Workflow} */
const volumeFlow = (volumes) => {
  const steps = volumes.map((volume) => {
    const { step, run } = volumeStep(volume);
    return {
      name: step.name,
      "timeout-minutes": Math.ceil(
        ciStepMs([serverFilesSuite], step.usualMs) / minuteMs
      ),
      run,
    };
  });
  return {
    jobs: {
      "files-volumes": {
        "timeout-minutes": steps.reduce(
          (sum, step) => sum + step["timeout-minutes"],
          5
        ),
        steps,
      },
    },
  };
};

test("reads the server file suite from a volume step and lets each volume run it once in a job", () => {
  /** @type {(volumes: string[]) => TimedJob} */
  const timed = (volumes) => ({
    id: "files-volumes",
    reserveMinutes: 5,
    steps: volumes.map((volume) => volumeStep(volume).step),
  });
  assert.deepEqual(
    timeLimitProblems(
      volumeFlow(["NTFS", "FAT32", "SMB"]),
      [serverFilesSuite],
      [timed(["NTFS", "FAT32", "SMB"])],
      serverPackages
    ),
    []
  );
  // 같은 볼륨을 두 step이 돌면 그 볼륨의 스위트가 두 번 돈다.
  const flow = volumeFlow(["NTFS", "SMB"]);
  const again = fixtureValue(flow.jobs["files-volumes"], "volume job").steps[1];
  fixtureValue(again, "second volume step").run = volumeStep("NTFS").run;
  assert.deepEqual(
    timeLimitProblems(
      flow,
      [serverFilesSuite],
      [timed(["NTFS", "SMB"])],
      serverPackages
    ),
    [
      {
        code: "SUITE_RUN_TWICE",
        job: "files-volumes",
        suite: "server-files",
        steps: ["Check NTFS", "Check SMB"],
      },
    ]
  );
});

/** @type {(volumes: string[]) => TimedJob} */
const volumeJob = (volumes) => ({
  id: "files-volumes",
  reserveMinutes: 5,
  steps: volumes.map((volume) => volumeStep(volume).step),
});

test("reads a volume step only when its shell words are plain and the runner accepts them", () => {
  /** @type {(run: string) => LimitProblem[]} */
  const problemsOf = (run) => {
    const flow = volumeFlow(["SMB"]);
    const step = fixtureValue(flow.jobs["files-volumes"], "volume job")
      .steps[0];
    fixtureValue(step, "volume step").run = run;
    return timeLimitProblems(
      flow,
      [serverFilesSuite],
      [volumeJob(["SMB"])],
      serverPackages
    );
  };
  assert.deepEqual(
    problemsOf(
      'node scripts/file-boundary-run.mjs --volume SMB --fs "SMB $env:FILES_SMB_DIALECT loopback to NTFS" --dir "$env:FILES_SMB" --case insensitive --nfd sensitive'
    ),
    []
  );
  assert.deepEqual(
    problemsOf(
      'node scripts/file-boundary-run.mjs --volume SMB --fs SMB --dir "$FILES_SMB"'
    ),
    []
  );
  const { run } = volumeStep("SMB");
  assert.deepEqual(problemsOf(`${run}\n`), []);
  for (const unread of [
    `${run} && pnpm --filter @babojubot/server exec vitest run --config vitest.files.config.ts`,
    // 실행기가 거절하는 인수(되풀이)도 읽지 않는다: 인수의 규칙은 `volumeRun` 시험이 본다.
    `${run} --volume NTFS`,
    run.replace('"$FILES_SMB"', '"$FILES_SMB'),
    run.replace('"$FILES_SMB"', "$FILES_SMB;true"),
    run.replace("--fs SMB", "--fs SMB&&x"),
    run.replace('"$FILES_SMB"', '"$(pwd)"'),
    run.replace('"$FILES_SMB"', '"`pwd`"'),
    run.replace(" --dir", "\n--dir"),
  ])
    assert.deepEqual(
      problemsOf(unread),
      [{ code: "UNREAD_COMMAND", job: "files-volumes", step: "Check SMB" }],
      unread
    );
});

test("refuses a suite that a job runs both directly and on a volume, in either order", () => {
  const direct = {
    name: "Run files tests",
    run: `pnpm ${volumeTestArgs.join(" ")}`,
    usualMs: 120_000,
  };
  for (const directFirst of [true, false]) {
    const flow = volumeFlow(["NTFS"]);
    const job = fixtureValue(flow.jobs["files-volumes"], "volume job");
    const directStep = {
      name: direct.name,
      "timeout-minutes": Math.ceil(
        ciStepMs([serverFilesSuite], direct.usualMs) / minuteMs
      ),
      run: direct.run,
    };
    job.steps = directFirst
      ? [directStep, ...job.steps]
      : [...job.steps, directStep];
    job["timeout-minutes"] =
      Number(job["timeout-minutes"]) + directStep["timeout-minutes"];
    const timed = volumeJob(["NTFS"]);
    const directTimed = {
      name: direct.name,
      suites: ["server-files"],
      usualMs: direct.usualMs,
    };
    timed.steps = directFirst
      ? [directTimed, ...timed.steps]
      : [...timed.steps, directTimed];
    assert.deepEqual(
      timeLimitProblems(flow, [serverFilesSuite], [timed], serverPackages),
      [
        {
          code: "SUITE_RUN_TWICE",
          job: "files-volumes",
          suite: "server-files",
          steps: directFirst
            ? ["Run files tests", "Check NTFS"]
            : ["Check NTFS", "Run files tests"],
        },
      ],
      `direct first: ${directFirst}`
    );
  }
});

test("refuses a recorded step whose command the gate cannot read", () => {
  const unread = {
    code: "UNREAD_COMMAND",
    job: "test-runtime",
    step: "Run runtime tests",
  };
  for (const run of [
    "pnpm run test",
    "pnpm --filter @babojubot/process --filter @babojubot/files run test -- --shard=1/2",
    "pnpm --filter @babojubot/process --filter @babojubot/files run test ${{ inputs.extra }}",
    "pnpm --filter @babojubot/process --filter @babojubot/other run test",
    "pnpm --filter @babojubot/process --filter @babojubot/files run typecheck",
    "pnpm --filter @babojubot/process --filter @babojubot/process --filter @babojubot/files run test",
    "pnpm --filter @babojubot/process --filter @babojubot/files exec vitest run",
  ])
    assert.deepEqual(
      timeLimitProblems(
        flowOf([runtimeJob], {
          ...runtimeCommands,
          runsByStep: { "Run runtime tests": run },
        }),
        runtimeSuites,
        [runtimeJob],
        runtimePackages
      ),
      [unread],
      run
    );
  /** @type {WorkspacePackages} */
  const covered = new Map([
    ...runtimePackages,
    [
      "@babojubot/files",
      { folder: "packages/files", scripts: { test: "vitest run --coverage" } },
    ],
  ]);
  assert.deepEqual(
    timeLimitProblems(
      flowOf([runtimeJob], runtimeCommands),
      runtimeSuites,
      [runtimeJob],
      covered
    ),
    [unread]
  );
  const otherConfig = {
    ...runtimeJob,
    steps: [{ ...runtimeStep, suites: ["process-alone"] }],
  };
  assert.deepEqual(
    timeLimitProblems(
      flowOf([otherConfig], {
        runsByStep: {
          "Run runtime tests":
            "pnpm --filter @babojubot/process exec vitest run --config vitest.other.config.ts",
        },
        listsByJob: { "test-runtime": "process-alone" },
      }),
      [processAloneSuite],
      [otherConfig],
      runtimePackages
    ),
    [unread]
  );
});

test("refuses a count check whose --expect list the gate cannot read", () => {
  const flow = flowOf([runtimeJob], {
    ...runtimeCommands,
    listsByJob: {
      "test-runtime": "process,process-alone,files${{ inputs.more }}",
    },
  });
  assert.deepEqual(
    timeLimitProblems(flow, runtimeSuites, [runtimeJob], runtimePackages),
    [{ code: "UNREAD_COMMAND", job: "test-runtime", step: "Check test counts" }]
  );
});

test("refuses a step table that does not match what each step of a job runs", () => {
  const flow = flowOf(runtimeJobs, runtimeCommands);
  fixtureValue(flow.jobs["test-runtime"], "runtime job").steps.push({
    name: runtimeStep.name,
    run: "pnpm --filter @babojubot/files run test",
  });
  const wrongSuites = {
    ...aloneJob,
    steps: [{ ...aloneStep, suites: ["files"] }, filesStep],
  };
  assert.deepEqual(
    timeLimitProblems(
      flow,
      runtimeSuites,
      [runtimeJob, wrongSuites],
      runtimePackages
    ),
    [
      {
        code: "SUITE_RUN_TWICE",
        job: "test-runtime",
        suite: "files",
        steps: ["Run runtime tests", "Run runtime tests"],
      },
      {
        code: "STEP_NAME_TWICE",
        job: "test-runtime",
        step: "Run runtime tests",
      },
      {
        code: "STEP_SUITES",
        job: "test-alone",
        step: "Run alone tests",
        expected: ["files"],
        actual: ["process-alone"],
      },
      { code: "SUITE_STEP_UNKNOWN", job: "test-alone", suite: "process-alone" },
    ]
  );
});

test("refuses a tiered suite that runs more than once in a job however its runs are spread over the steps", () => {
  const filesRun = "pnpm --filter @babojubot/files run test";
  /** @type {WorkspacePackages} */
  const filesTwice = new Map([
    ...runtimePackages,
    [
      "@babojubot/files",
      {
        folder: "packages/files",
        scripts: { test: "vitest run && vitest run" },
      },
    ],
  ]);
  /** @type {(steps: string[]) => LimitProblem} */
  const twice = (steps) => ({
    code: "SUITE_RUN_TWICE",
    job: "test-files",
    suite: "files",
    steps,
  });
  const listedTwice = [{ ...filesStep, suites: ["files", "files"] }];
  const aliased = { name: "Run files tests again", run: filesRun };
  const cases = [
    {
      what: "two recorded steps",
      steps: [filesStep, { ...filesStep, name: "Run files tests again" }],
      runs: { "Run files tests again": filesRun },
      problems: [twice(["Run files tests", "Run files tests again"])],
    },
    {
      what: "a recorded and an unrecorded step",
      unrecorded: [{ name: "Run files tests again", run: filesRun }],
      problems: [twice(["Run files tests", "Run files tests again"])],
    },
    {
      what: "one step that runs it twice and a table that lists it twice",
      steps: listedTwice,
      packages: filesTwice,
      problems: [twice(["Run files tests", "Run files tests"])],
    },
    {
      what: "one step that runs it twice and a table that lists it once",
      packages: filesTwice,
      problems: [twice(["Run files tests", "Run files tests"])],
    },
    {
      what: "two unrecorded steps of a job missing from the step table",
      unrecorded: [{ name: "Run files tests again", run: filesRun }],
      untabled: true,
      problems: [
        twice(["Run files tests", "Run files tests again"]),
        { code: "SUITE_STEP_UNKNOWN", job: "test-files", suite: "files" },
        { code: "SUITE_UNRECORDED", suite: "files" },
      ],
    },
    {
      what: "one aliased step that appears twice in a job missing from the step table",
      runs: { "Run files tests": "pnpm install" },
      unrecorded: [aliased, aliased],
      untabled: true,
      problems: [
        twice(["Run files tests again", "Run files tests again"]),
        { code: "SUITE_STEP_UNKNOWN", job: "test-files", suite: "files" },
        { code: "SUITE_UNRECORDED", suite: "files" },
      ],
    },
    {
      what: "a repeated filter",
      runs: {
        "Run files tests":
          "pnpm --filter @babojubot/files --filter @babojubot/files run test",
      },
      problems: [
        { code: "UNREAD_COMMAND", job: "test-files", step: "Run files tests" },
      ],
    },
    {
      what: "a table that lists it twice for one run",
      steps: listedTwice,
      problems: [
        {
          code: "STEP_SUITES",
          job: "test-files",
          step: "Run files tests",
          expected: ["files", "files"],
          actual: ["files"],
        },
      ],
    },
  ];
  for (const {
    what,
    steps = [filesStep],
    runs = {},
    packages = runtimePackages,
    unrecorded = [],
    untabled = false,
    problems,
  } of cases) {
    /** @type {TimedJob} */
    const job = { id: "test-files", reserveMinutes: 5, steps };
    const flow = flowOf([job], {
      runsByStep: { "Run files tests": filesRun, ...runs },
      listsByJob: { "test-files": "files" },
    });
    fixtureValue(flow.jobs["test-files"], "files job").steps.push(
      ...unrecorded
    );
    assert.deepEqual(
      timeLimitProblems(flow, [filesSuite], untabled ? [] : [job], packages),
      problems,
      what
    );
  }
});

test("refuses a job that expects a tiered suite but is missing from the step table", () => {
  assert.deepEqual(
    timeLimitProblems(
      flowOf(runtimeJobs, runtimeCommands),
      runtimeSuites,
      [runtimeJob],
      runtimePackages
    ),
    [
      { code: "SUITE_STEP_UNKNOWN", job: aloneJob.id, suite: "process-alone" },
      { code: "SUITE_STEP_UNKNOWN", job: aloneJob.id, suite: "files" },
    ]
  );
});

// apt는 시간 초과·연결 실패 같은 일시적인 받기 오류에만 Acquire::Retries를 쓴다. 종료 코드 100만 보고 다시 돌리지 않는다.
test("lets apt retry transient download failures before every apt install", () => {
  const config = /Acquire::Retries "2";.*\/etc\/apt\/apt\.conf\.d\/zzz-/;
  const linuxE2e = runSteps(workflow.jobs["test-e2e-linux"]);
  const install = linuxE2e.findIndex((each) => /--with-deps/.test(each.run));
  const retries = linuxE2e.findIndex((each) => config.test(each.run));
  assert.ok(retries >= 0 && retries < install);
  assert.equal(linuxE2e[retries].if, linuxE2e[install].if);
  const disk = runSteps(workflow.jobs["test-runtime"]).find((each) =>
    /apt-get install/.test(each.run)
  );
  assert.ok(
    disk.run.search(config) >= 0 &&
      disk.run.search(config) < disk.run.indexOf("apt-get update")
  );
  // 이 저장소에서 apt를 쓰는 곳은 위 둘뿐이다. 새로 생기면 같은 설정을 먼저 둔다.
  const aptUsers = Object.entries(workflow.jobs).flatMap(([id, job]) =>
    (job.steps ?? [])
      .filter((each) => /apt-get|--with-deps/.test(each.run ?? ""))
      .map(() => id)
  );
  assert.deepEqual(aptUsers, ["test-e2e-linux", "test-runtime"]);
});

// 이 job의 이름은 병합에 필요한 상태다. 조건으로 건너뛰면 필요한 상태가 통과로 세어지므로 job은 늘 돌고 step이 가른다.
test("keeps the Linux E2E a job of its own that reports its required status even when only Markdown changed", () => {
  const { steps, ...job } = workflow.jobs["test-e2e-linux"];
  assert.deepEqual(
    { name: job.name, needs: job.needs, if: job.if, strategy: job.strategy },
    {
      name: "ci / test:e2e",
      needs: "changes",
      if: undefined,
      strategy: undefined,
    }
  );
  assert.deepEqual(job.env, {
    RUN: "${{ needs.changes.outputs.code == 'true' }}",
    BABOJUBOT_REQUIRE_PERMISSION_DENIAL: "1",
  });
  const [skipped, ...working] = steps;
  assert.equal(skipped.if, "env.RUN != 'true'");
  assert.deepEqual(
    working.filter((each) => !/env\.RUN == 'true'/.test(each.if ?? "")),
    []
  );
  assert.deepEqual(workflow.jobs["ci-matrix"].strategy.matrix, {
    script: ["typecheck", "lint", "build"],
  });
});

test("runs every script of the ci matrix, and the unreached code check beside the typecheck, without a step time limit when code changed", () => {
  const runs = runSteps(workflow.jobs["ci-matrix"]).filter((each) =>
    /^pnpm run /.test(each.run)
  );
  assert.deepEqual(
    runs.map((each) => [each.if, each.run, each["timeout-minutes"]]),
    [
      ["env.RUN == 'true'", "pnpm run ${{ matrix.script }}", undefined],
      [
        "env.RUN == 'true' && matrix.script == 'typecheck'",
        "pnpm run lint:unreached-code",
        undefined,
      ],
    ]
  );
});

/**
 * check job의 문제(code와 그 값). 셸 문법은 풀지 않는다: step은 아는 모양 중 하나여야 하고, 그 step에서 만든 명령 줄이 `check`
 * 스크립트와 글자 그대로 같아야 한다. Markdown만 바뀌어도 문서 검사가 돌아야 하므로 job·step과 기다리는 changes job에 조건이 없어야
 * 한다(건너뛴 필수 상태는 통과로 센다).
 */
function checkJobProblems(flow) {
  const problems = [];
  const job = flow.jobs.check;
  const { scripts } = packageJson(".");
  const scriptOf = new Map(
    Object.entries(scripts).map(([name, command]) => [command, name])
  );
  if (job.name !== "ci / check")
    problems.push({ code: "CHECK_NAME", name: job.name });
  if (job.strategy !== undefined) problems.push({ code: "CHECK_MATRIX" });
  for (const [id, each] of [
    ["check", job],
    ["changes", flow.jobs.changes],
  ])
    for (const key of ["if", "continue-on-error"])
      if (each?.[key] !== undefined)
        problems.push({ code: "CHECK_JOB_CONDITION", job: id, key });
  if (job.needs !== "changes")
    problems.push({ code: "CHECK_NEEDS", needs: job.needs });
  for (const key of Object.keys(job))
    if (!checkJobKeys.has(key))
      problems.push({ code: "UNREAD_CHECK_KEY", at: "check", key });
  // 환경 값도 아는 것만 받는다: NODE_OPTIONS 같은 값은 아는 run 글 그대로 다른 일을 하게 한다.
  if (
    !isDeepStrictEqual(job.env, { BABOJUBOT_TEST_REPORTS: reportFolderValue })
  )
    problems.push({ code: "CHECK_JOB_ENV", env: job.env });
  const ran = [];
  const listed = [];
  const counted = [];
  for (const each of job.steps) {
    for (const key of Object.keys(each))
      if (!checkStepKeys.has(key))
        problems.push({ code: "UNREAD_CHECK_KEY", at: stepLabel(each), key });
    const kind = checkStepKind(each);
    if (kind === undefined) {
      problems.push({ code: "UNREAD_CHECK_STEP", step: stepLabel(each) });
      continue;
    }
    if (
      each.if !== (kind.counts ? "${{ !cancelled() }}" : undefined) ||
      each["continue-on-error"] !== undefined
    )
      problems.push({ code: "CHECK_STEP_CONDITION", step: stepLabel(each) });
    if (kind.script) ran.push(kind.script);
    if (kind.suites) {
      listed.push(kind.suites);
      ran.push(
        ...kind.suites.map((suite) =>
          scriptOf.get(`node scripts/run-node-tests.mjs ${suite}`)
        )
      );
      if (!isDeepStrictEqual(each.env, checkTestEnv))
        problems.push({ code: "CHECK_TEST_ENV", env: each.env });
    } else if (each.env !== undefined)
      problems.push({
        code: "CHECK_STEP_ENV",
        step: stepLabel(each),
        env: each.env,
      });
    if (kind.counts) counted.push(kind.counts);
  }
  const chain = ran.map((script) => `pnpm run ${script}`).join(" && ");
  if (chain !== scripts.check)
    problems.push({ code: "CHECK_SCRIPT_MISMATCH", chain });
  // 판정 step 하나가 시험 step 하나가 돌린 목록을 그대로 기대해야 수가 그 실행의 것이다.
  if (
    listed.length !== 1 ||
    counted.length !== 1 ||
    listed[0]?.join(",") !== counted[0]?.join(",")
  )
    problems.push({ code: "CHECK_COUNTS_LIST", listed, counted });
  return problems;
}
/**
 * check job step의 아는 모양: 준비 action, 설치, 감독 실행기 빌드, `check:*` 스크립트, 실행기의 스위트 목록, 그 목록의 수 확인.
 * 그 밖은 undefined다.
 */
function checkStepKind(each) {
  if (each.uses !== undefined)
    return each.run === undefined &&
      /^(actions\/checkout|actions\/setup-node|pnpm\/action-setup)@/.test(
        each.uses
      )
      ? {}
      : undefined;
  if (
    each.run === "pnpm install --frozen-lockfile" ||
    each.run === "pnpm --filter @babojubot/process run build"
  )
    return {};
  const [, script] = /^pnpm run (check:[\w-]+)$/.exec(each.run ?? "") ?? [];
  if (script !== undefined) return { script };
  const [, suites] =
    /^node scripts\/run-node-tests\.mjs ([\w-]+(?:,[\w-]+)*)$/.exec(
      each.run ?? ""
    ) ?? [];
  if (suites !== undefined) return { suites: suites.split(",") };
  const [, counts] =
    /^node scripts\/check-test-reports\.mjs --expect ([\w-]+(?:,[\w-]+)*)$/.exec(
      each.run ?? ""
    ) ?? [];
  if (counts !== undefined) return { counts: counts.split(",") };
  return undefined;
}
/** 읽는 열쇠(조건 둘은 위에서 따로 판정). 그 밖(shell, working-directory, defaults, container 등)은 명령이 도는 모양을 바꾼다. */
const checkJobKeys = new Set([
  "name",
  "needs",
  "runs-on",
  "timeout-minutes",
  "env",
  "steps",
  "if",
  "continue-on-error",
]);
const checkStepKeys = new Set([
  "name",
  "uses",
  "with",
  "run",
  "env",
  "timeout-minutes",
  "if",
  "continue-on-error",
]);
const checkTestEnv = {
  BABOJUBOT_REQUIRE_CURL: "1",
  BABOJUBOT_REQUIRE_PERMISSION_DENIAL: "1",
  BABOJUBOT_REQUIRE_PYTHON: "1",
};
const stepLabel = (each) => each.name ?? each.run ?? each.uses;

test("runs in the check job, always and whole, the checks `pnpm run check` runs locally, with the requirements the check tests had", () => {
  assert.deepEqual(checkJobProblems(workflow), []);
});

test("refuses a check job that may fail without failing its status", () => {
  const flow = structuredClone(workflow);
  flow.jobs.check["continue-on-error"] = true;
  assert.deepEqual(checkJobProblems(flow), [
    { code: "CHECK_JOB_CONDITION", job: "check", key: "continue-on-error" },
  ]);
});

test("refuses a check job that waits for a job other than changes, or a changes job that may be skipped", () => {
  const waits = structuredClone(workflow);
  waits.jobs.check.needs = ["changes", "ci-matrix"];
  const skipped = structuredClone(workflow);
  skipped.jobs.changes.if = "${{ github.event_name == 'push' }}";
  assert.deepEqual(
    {
      waits: checkJobProblems(waits),
      skipped: checkJobProblems(skipped),
    },
    {
      waits: [{ code: "CHECK_NEEDS", needs: ["changes", "ci-matrix"] }],
      skipped: [{ code: "CHECK_JOB_CONDITION", job: "changes", key: "if" }],
    }
  );
});

test("refuses a check job or step key it does not read", () => {
  const flow = structuredClone(workflow);
  flow.jobs.check.defaults = { run: { shell: "bash" } };
  const docs = flow.jobs.check.steps.find(
    (each) => each.run === "pnpm run check:docs"
  );
  docs.shell = "echo {0}";
  assert.deepEqual(checkJobProblems(flow), [
    { code: "UNREAD_CHECK_KEY", at: "check", key: "defaults" },
    { code: "UNREAD_CHECK_KEY", at: "Check docs", key: "shell" },
  ]);
});

test("refuses an environment the check job does not read, on the job or on a step other than the check tests", () => {
  const job = structuredClone(workflow);
  job.jobs.check.env = {
    ...job.jobs.check.env,
    NODE_OPTIONS: "--require ./elsewhere.cjs",
  };
  const step = structuredClone(workflow);
  const docs = step.jobs.check.steps.find(
    (each) => each.run === "pnpm run check:docs"
  );
  docs.env = { NODE_OPTIONS: "--require ./elsewhere.cjs" };
  assert.deepEqual(
    { job: checkJobProblems(job), step: checkJobProblems(step) },
    {
      job: [{ code: "CHECK_JOB_ENV", env: job.jobs.check.env }],
      step: [{ code: "CHECK_STEP_ENV", step: "Check docs", env: docs.env }],
    }
  );
});

test("refuses a check job step it cannot read", () => {
  const flow = structuredClone(workflow);
  const steps = flow.jobs.check.steps;
  steps.splice(steps.length - 1, 0, {
    name: "Check more",
    run: "pnpm run check:docs || true",
  });
  assert.deepEqual(checkJobProblems(flow), [
    { code: "UNREAD_CHECK_STEP", step: "Check more" },
  ]);
});

// Linux의 Chromium·시스템 의존성 설치는 최근 35회 중 최대 511초였고, Ubuntu 미러가 느리면 3분 시한을 넘긴다.
test("gives the Linux Chromium and system dependency install room for a slow package mirror", () => {
  const install = runSteps(workflow.jobs["test-e2e-linux"]).find((each) =>
    /--with-deps/.test(each.run)
  );
  assert.ok(
    install["timeout-minutes"] >= 12,
    `${install["timeout-minutes"]} minutes`
  );
});

const root = fileURLToPath(new URL("..", import.meta.url));
const packageJson = (folder) =>
  JSON.parse(readFileSync(path.join(root, folder, "package.json"), "utf8"));
/** pnpm 작업 공간(pnpm-workspace.yaml)의 패키지. @returns {WorkspacePackages} */
function workspacePackages() {
  const { packages } = parse(
    readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8")
  );
  return new Map(
    globSync(
      packages.map((/** @type {string} */ each) => `${each}/package.json`),
      { cwd: root }
    ).map((file) => {
      const folder = path.dirname(file).replaceAll("\\", "/");
      const { name, scripts = {} } = packageJson(folder);
      return [name, { folder, scripts }];
    })
  );
}
const reportFolderValue = "${{ github.workspace }}/test-reports";

/**
 * Vitest 설정 파일이 실제로 남기는 보고서 이름(JSON 보고기가 없으면 undefined)과 시한 셋, 준비 파일에 주는 값(`provide`).
 * 설정을 보고 폴더를 준 채 따로 띄운 Node로 가져와 읽으므로 주석에 남은 이름은 세지 않는다.
 */
function configRead(config) {
  // 보고 폴더는 경로만 쓴다: 설정을 읽을 때 보고기가 가리킬 파일 이름을 정할 뿐 폴더를 만들지 않는다.
  const folder = path.join(tmpdir(), "ci-gate-report-folder-never-written");
  const read = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "const { default: config } = await import(process.argv[1]); const { reporters = [], testTimeout, hookTimeout, teardownTimeout, provide } = config.test ?? {}; console.log(JSON.stringify({ reporters, testTimeout, hookTimeout, teardownTimeout, provided: provide }));",
      pathToFileURL(path.resolve(root, config)).href,
    ],
    {
      encoding: "utf8",
      timeout: stageTierMs.step,
      killSignal: "SIGKILL",
      env: {
        ...process.env,
        BABOJUBOT_TEST_REPORTS: folder,
        BABOJUBOT_REQUIRE_TEST_REPORTS: "1",
      },
    }
  );
  const { reporters, ...limits } = JSON.parse(read);
  const json = reporters.find(
    (reporter) => Array.isArray(reporter) && reporter[0] === "json"
  );
  return {
    report: json ? path.basename(json[1].outputFile, ".json") : undefined,
    ...limits,
  };
}

/** @typedef {Omit<ReturnType<typeof configRead>, "report">} ConfigLimits */

/**
 * 스위트 정의에서 나온 Vitest 설정 값(`suiteTest`가 적는 것과 같은 티어 모듈 함수). 티어 없는 스위트의 시한은 그 스위트가 티어를 적는 PR이 맞춘다.
 * @param {import("./test-suites.ts").VitestSuite} suite
 * @returns {Partial<ConfigLimits>}
 */
function expectedConfig(suite) {
  if (suite.tier === undefined) return { provided: { suiteSetupMs } };
  const { name, tier, owner } = suite;
  return {
    testTimeout: runnerTestMs("quick"),
    hookTimeout: runnerTestMs("quick"),
    teardownTimeout: vitestTeardownMs(owner),
    provided: { suiteSetupMs, testSuite: { name, tier, owner } },
  };
}

/**
 * 설정이 `suiteTest`를 펼친 뒤 값을 다시 적어 덮으면 그 값이 여기 걸린다.
 * @param {import("./test-suites.ts").VitestSuite} suite
 * @param {ConfigLimits} read
 */
const configMismatches = (suite, read) =>
  Object.entries(expectedConfig(suite)).flatMap(([field, expected]) =>
    isDeepStrictEqual(read[field], expected)
      ? []
      : [{ field, expected, actual: read[field] }]
  );

const conditionalFolder = (value) =>
  /^\$\{\{ (.+) && format\('\{0\}\/test-reports', github\.workspace\) \|\| '' \}\}$/.exec(
    value ?? ""
  )?.[1];

/** @typedef {{ code: "REPORTS_NOT_REQUIRED" | "WORKFLOW_REPORT_FOLDER" } | { code: "STEP_REPORT_FOLDER" | "CHECK_WITHOUT_FOLDER" | "CHECK_SKIPPED_AFTER_FAILURE", job: string }} WiringPlace */

/** @typedef {{ code: "CHECK_COUNT", job: string, checks: number } | { code: "UNEXPECTED_FOLDER", job: string, folder: string } | { code: "CHECK_CONDITION", job: string, condition: string }} WiringValue */

/** @typedef {WiringPlace | WiringValue | { code: "UNREAD_EXPECT", job: string, run: string } | { code: "UNKNOWN_SUITE", job: string, suite: string }} WiringProblem */

/** @type {Record<WiringProblem["code"], string>} */
const wiringGuide = {
  REPORTS_NOT_REQUIRED:
    'the workflow env must set BABOJUBOT_REQUIRE_TEST_REPORTS to "1" so a suite run outside a judged job fails',
  WORKFLOW_REPORT_FOLDER: "the workflow env gives every job a report folder",
  STEP_REPORT_FOLDER:
    "a step's env sets BABOJUBOT_TEST_REPORTS; only a job that checks the counts gives its suites a folder",
  CHECK_WITHOUT_FOLDER:
    "the job checks counts but gives its suites no report folder",
  CHECK_COUNT:
    "the job gives a report folder but does not have exactly one count check",
  UNEXPECTED_FOLDER: "unexpected report folder",
  CHECK_SKIPPED_AFTER_FAILURE: "count even after a failed test",
  CHECK_CONDITION:
    "the report folder is given on a condition the count check does not run on",
  UNREAD_EXPECT: "the count check's --expect list cannot be read",
  UNKNOWN_SUITE:
    "the job expects a suite scripts/test-suites.ts does not define",
};

/** @type {<T extends { code: string }>(problems: T[], guide: Record<T["code"], string>) => string} */
const explained = (problems, guide) =>
  problems
    .map((problem) => `${JSON.stringify(problem)}: ${guide[problem.code]}`)
    .join("\n");

/** @type {<Step extends { name?: string, run?: string, if?: string }>(job: { steps?: Step[] }) => (Step & { run: string })[]} */
const countChecks = (job) =>
  (job.steps ?? []).flatMap((each) =>
    each.run !== undefined && /check-test-reports\.mjs/.test(each.run)
      ? [{ ...each, run: each.run }]
      : []
  );

/**
 * 판정 step의 `--expect` 목록. 고정 목록과, 파일 경계 job이 돌지 않을 때 붙는 꼬리 한 모양만 읽고 그 밖은 undefined다.
 * @param {string} run
 */
function expectList(run) {
  const [, listed, conditional] =
    /^node scripts\/check-test-reports\.mjs --expect ([\w,-]+)(?:\$\{\{ needs\.changes\.outputs\.files != 'true' && ',([\w-]+)' \|\| '' \}\})?$/.exec(
      run
    ) ?? [];
  return listed === undefined
    ? undefined
    : {
        always: listed.split(","),
        withoutFiles: conditional ? [conditional] : [],
      };
}

/**
 * 보고서 배선의 문제(code와 그 값)와 판정하는 job(counted), 그 job이 기대하는 묶음(expected: 늘, 전체 검증이 돌지 않을 때만)을 돌려준다.
 * 보고 폴더를 workflow·단계 env에 두면 판정하지 않는 폴더에 보고서가 남거나 다른 실행의 보고기를 가로챈다.
 */
function wiringProblems(flow) {
  /** @type {WiringProblem[]} */
  const problems = [];
  if (flow.env?.BABOJUBOT_REQUIRE_TEST_REPORTS !== "1")
    problems.push({ code: "REPORTS_NOT_REQUIRED" });
  if (flow.env?.BABOJUBOT_TEST_REPORTS !== undefined)
    problems.push({ code: "WORKFLOW_REPORT_FOLDER" });
  const counted = [];
  /** @type {Map<string, { always: string[], withoutFiles: string[] }>} */
  const expected = new Map();
  const names = new Set(testSuites.map((suite) => suite.name));
  for (const [id, job] of Object.entries(flow.jobs)) {
    const steps = job.steps ?? [];
    if (steps.some((each) => each.env?.BABOJUBOT_TEST_REPORTS !== undefined))
      problems.push({ code: "STEP_REPORT_FOLDER", job: id });
    const checks = countChecks(job);
    const folder = job.env?.BABOJUBOT_TEST_REPORTS;
    if (folder === undefined) {
      if (checks.length > 0)
        problems.push({ code: "CHECK_WITHOUT_FOLDER", job: id });
      continue;
    }
    const [check] = checks;
    if (check === undefined || checks.length !== 1) {
      problems.push({ code: "CHECK_COUNT", job: id, checks: checks.length });
      continue;
    }
    counted.push(id);
    const condition = conditionalFolder(folder);
    if (folder !== reportFolderValue && condition === undefined)
      problems.push({ code: "UNEXPECTED_FOLDER", job: id, folder });
    if (!/!cancelled\(\)/.test(check.if ?? ""))
      problems.push({ code: "CHECK_SKIPPED_AFTER_FAILURE", job: id });
    if (condition !== undefined && !(check.if ?? "").includes(condition))
      problems.push({ code: "CHECK_CONDITION", job: id, condition });
    const entry = expectList(check.run);
    if (entry === undefined) {
      problems.push({ code: "UNREAD_EXPECT", job: id, run: check.run });
      continue;
    }
    for (const name of [...entry.always, ...entry.withoutFiles])
      if (!names.has(name))
        problems.push({ code: "UNKNOWN_SUITE", job: id, suite: name });
    expected.set(id, entry);
  }
  return { problems, counted: counted.sort(), expected };
}

test("each job that runs test suites gives them a report folder and checks their run and pass counts", () => {
  const { problems, counted } = wiringProblems(workflow);
  assert.deepEqual(problems, [], explained(problems, wiringGuide));
  assert.deepEqual(counted, [
    "check",
    "test-db",
    "test-e2e-windows-1",
    "test-macos",
    "test-opencode",
    "test-opencode-newest",
    "test-runtime",
    "test-server",
    "test-unit",
    "test-windows",
  ]);
});

/**
 * E2E(Playwright)는 자기 판정 단계가 있다.
 * @param {import("./test-suites.ts").TestSuite["runner"]} runner
 */
const judgedByTestStep = (runner) => {
  switch (runner) {
    case "node":
    case "vitest":
      return true;
    case "playwright":
      return false;
  }
};

test("every suite in the suite definition is judged in CI", () => {
  const { expected } = wiringProblems(workflow);
  const judged = new Set(
    [...expected.values()].flatMap((entry) => [
      ...entry.always,
      ...entry.withoutFiles,
    ])
  );
  assert.deepEqual(
    testSuites
      .filter((suite) => judgedByTestStep(suite.runner))
      .map((suite) => suite.name)
      .filter((name) => !judged.has(name)),
    []
  );
  const e2eChecks = Object.values(workflow.jobs).flatMap((job) =>
    (job.steps ?? []).filter((each) =>
      /check-e2e-report\.mjs/.test(each.run ?? "")
    )
  );
  assert.ok(e2eChecks.length > 0, "no E2E report check");
});

ownedTest(
  "does not take a report named only in a comment of a Vitest config",
  "quick",
  async (owner) => {
    const folder = await owner.within(
      owner.make("ci-gate-config-"),
      "SCRIPT_TEST_FOLDER"
    );
    const config = path.join(folder, "vitest.config.mjs");
    writeFileSync(
      config,
      '// reporters: [...configDefaults.reporters, ...testReport("web")]\nexport default { test: { reporters: ["default"] } };\n'
    );
    assert.equal(configRead(config).report, undefined);
  }
);

test("refuses a workflow that does not require every suite run in CI to leave a report", () => {
  const flow = structuredClone(workflow);
  delete flow.env?.BABOJUBOT_REQUIRE_TEST_REPORTS;
  assert.deepEqual(wiringProblems(flow).problems, [
    { code: "REPORTS_NOT_REQUIRED" },
  ]);
});

test("refuses a report folder given in a step's env", () => {
  const flow = structuredClone(workflow);
  const run = flow.jobs["files-linux"].steps.find((each) =>
    /file-boundary-run/.test(each.run ?? "")
  );
  run.env = {
    ...run.env,
    BABOJUBOT_TEST_REPORTS: "${{ github.workspace }}/test-reports",
  };
  assert.deepEqual(wiringProblems(flow).problems, [
    { code: "STEP_REPORT_FOLDER", job: "files-linux" },
  ]);
});

test("runs every node:test suite through the counting runner and gives every Vitest config its suite's report and the limits its suite declares", () => {
  const commands = [
    ...Object.values(packageJson(".").scripts),
    ...Object.values(workflow.jobs).flatMap((job) =>
      (job.steps ?? []).map((each) => each.run ?? "")
    ),
  ];
  for (const command of commands)
    assert.doesNotMatch(
      command,
      /node --test/,
      `use scripts/run-node-tests.mjs: ${command}`
    );
  const configs = globSync(
    `{apps,packages}/*/vitest{,.*}.config.${codeFormats}`,
    { cwd: root }
  )
    .map((config) => config.replaceAll("\\", "/"))
    .sort();
  const vitestSuites = testSuites.filter((suite) => suite.runner === "vitest");
  assert.deepEqual(
    configs,
    vitestSuites.map((suite) => `${suite.folder}/${suite.config}`).sort()
  );
  for (const suite of vitestSuites) {
    const config = `${suite.folder}/${suite.config}`;
    const { report, ...limits } = configRead(config);
    assert.equal(report, suite.name, config);
    assert.deepEqual(configMismatches(suite, limits), [], config);
  }
});

/** @type {import("./test-suites.ts").VitestSuite} */
const tieredConfigSuite = {
  name: "sample",
  runner: "vitest",
  folder: "packages/sample",
  config: "vitest.config.ts",
  include: ["**/*.test.ts"],
  tier: "process",
  owner: { test: true, suite: false },
};
const {
  tier: _tier,
  owner: _owner,
  ...untieredConfigSuite
} = tieredConfigSuite;

test("names each Vitest config value that differs from what its suite declares", () => {
  const declared = /** @type {ConfigLimits} */ (
    expectedConfig(tieredConfigSuite)
  );
  const { testSuite } = declared.provided;
  const fieldsOf = (/** @type {object} */ suite, /** @type {object} */ read) =>
    configMismatches(suite, read).map((each) => each.field);
  assert.deepEqual(fieldsOf(tieredConfigSuite, declared), []);
  for (const field of ["testTimeout", "hookTimeout", "teardownTimeout"])
    assert.deepEqual(
      fieldsOf(tieredConfigSuite, { ...declared, [field]: 60_000 }),
      [field]
    );
  for (const provided of [
    { suiteSetupMs },
    { suiteSetupMs, testSuite: { ...testSuite, tier: "quick" } },
    {
      suiteSetupMs,
      testSuite: { ...testSuite, owner: { test: true, suite: true } },
    },
  ])
    assert.deepEqual(fieldsOf(tieredConfigSuite, { ...declared, provided }), [
      "provided",
    ]);
  assert.deepEqual(
    fieldsOf(untieredConfigSuite, { provided: { suiteSetupMs, testSuite } }),
    ["provided"]
  );
  assert.deepEqual(
    fieldsOf(untieredConfigSuite, {
      testTimeout: 60_000,
      provided: { suiteSetupMs },
    }),
    []
  );
});

function packagesImportedBy(base, script, seen = new Set()) {
  if (seen.has(script)) return [];
  seen.add(script);
  const text = readFileSync(path.join(base, script), "utf8");
  const specifiers = importedSpecifiers(script, text);
  return specifiers.flatMap((specifier) => {
    if (specifier.startsWith("node:")) return [];
    if (!/^\.{1,2}\//.test(specifier)) return [specifier];
    // 상대 경로는 ESM처럼 가져오는 파일에 대한 URL로 푼다. 없는 파일은 읽다가 실패한다.
    const url = new URL(specifier, pathToFileURL(path.join(base, script)));
    const file = path
      .relative(base, fileURLToPath(url))
      .split(path.sep)
      .join("/");
    return packagesImportedBy(base, file, seen);
  });
}

const codeRunners = new Set([
  "node",
  "npm",
  "npx",
  "pnpm",
  "pnpx",
  "yarn",
  "corepack",
  "tsx",
  "ts-node",
  "bun",
  "bunx",
  "deno",
]);
const codeFile = new RegExp(`\\.(?:${codeFormatNames.join("|")})$`);

function repositoryFile(base, word) {
  const file = path.posix.normalize(word.replace(/^\.\//, ""));
  return !file.startsWith("../") &&
    codeFile.test(file) &&
    entryState(path.join(base, file)) === "present"
    ? file
    : undefined;
}

/** `end`는 node가 가져간 낱말의 끝이다. 아는 모양 `node <저장소 상대 경로 스크립트> [인수…]`이 아니면 undefined. */
function nodeTargets(words, at, base) {
  const entry = words[at + 1];
  const file =
    entry === undefined || entry.startsWith("-")
      ? undefined
      : repositoryFile(base, entry);
  return file ? { targets: [{ script: file }], end: at + 2 } : undefined;
}

/** 셸을 해석하지 않고 셸 구분 기호로 나눈 낱말에서 실행기를 찾는다. node 밖의 실행기는 대상을 읽지 않는다(`pnpm install`은 설치 자체라 넘긴다). */
function runnersIn(run, base) {
  /** @type {({ script: string } | { unread: string })[]} */
  const found = [];
  for (const line of run.split("\n")) {
    const words = line
      .split(/\$\(|[\s|;&()`]+/)
      .map((word) => word.replace(/^["']+|["']+$/g, ""))
      .filter(Boolean);
    let unread = false;
    // node가 진입점으로 가져간 낱말은 실행기로 다시 보지 않는다.
    let taken = 0;
    words.forEach((word, at) => {
      if (at < taken || !codeRunners.has(word)) return;
      if (word === "pnpm" && words[at + 1] === "install") return;
      const read = word === "node" ? nodeTargets(words, at, base) : undefined;
      if (read) {
        found.push(...read.targets);
        taken = read.end;
      } else unread = true;
    });
    if (unread) found.push({ unread: line.trim() });
  }
  return found;
}

/** @typedef {{ code: "ENVIRONMENT_UNKNOWN", job: string, reason: "node_options" | "github_env" | "action" } | { code: "RUNNER_UNREAD", job: string, run: string }} InstallUnread */

/** @typedef {InstallUnread | { code: "IMPORTS_BEFORE_INSTALL", job: string, script: string, packages: string[] }} InstallProblem */

/** @type {Record<InstallProblem["code"], string>} */
const installGuide = {
  ENVIRONMENT_UNKNOWN:
    "cannot tell what node loads, and no pnpm install comes before it (a step after an action must set NODE_OPTIONS to an empty string in its own env)",
  RUNNER_UNREAD:
    "cannot tell what the runner runs, and no pnpm install comes before it",
  IMPORTS_BEFORE_INSTALL:
    "the script imports packages without pnpm install before it",
};

function installProblems(workflow, base) {
  /** @type {InstallProblem[]} */
  const problems = [];
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const steps = job.steps ?? [];
    steps.forEach((each, index) => {
      const installed = steps
        .slice(0, index)
        .some((before) => /^pnpm install\b/.test(before.run ?? ""));
      if (installed) return;
      const runners = runnersIn(each.run ?? "", base);
      if (runners.length > 0) {
        const before = steps.slice(0, index);
        const emptied = each.env?.NODE_OPTIONS === "";
        const reason =
          [workflow.env, job.env, emptied ? undefined : each.env].some(
            (env) => env?.NODE_OPTIONS !== undefined
          ) || /NODE_OPTIONS/.test(each.run ?? "")
            ? "node_options"
            : before.some((earlier) => /GITHUB_ENV/.test(earlier.run ?? ""))
              ? "github_env"
              : !emptied && before.some((earlier) => earlier.uses !== undefined)
                ? "action"
                : undefined;
        if (reason)
          problems.push({ code: "ENVIRONMENT_UNKNOWN", job: id, reason });
      }
      for (const runner of runners) {
        if ("unread" in runner) {
          problems.push({ code: "RUNNER_UNREAD", job: id, run: runner.unread });
          continue;
        }
        const packages = [...new Set(packagesImportedBy(base, runner.script))];
        if (packages.length > 0)
          problems.push({
            code: "IMPORTS_BEFORE_INSTALL",
            job: id,
            script: runner.script,
            packages,
          });
      }
    });
  }
  return problems;
}

test("a job installs the packages before it runs a repository script that imports them", () => {
  const problems = installProblems(workflow, root);
  assert.deepEqual(problems, [], explained(problems, installGuide));
});

const retryWorkflow = Object.freeze(
  parse(
    readFileSync(
      new URL("../.github/workflows/ci-unassigned-retry.yml", import.meta.url),
      "utf8"
    )
  )
);
const retryStep = Object.freeze(
  Object.values(retryWorkflow.jobs ?? {})[0]?.steps?.find((each) => each.run)
);

// 쓰기 토큰으로 도는 workflow라 모양 전체를 허용 목록으로 고정한다: 기본 브랜치 checkout(ref 없음·토큰 남기지 않음) → Node 준비 →
// 재시도 스크립트 한 단계. 그 밖의 열쇠(PR의 commit·브랜치를 읽는 값, 다른 단계, 넓은 권한)가 하나라도 들어오면 실패한다.
test("reruns from a separate workflow that wakes when CI completes and runs only the default branch's script", () => {
  // action 판은 CI workflow의 같은 action과 같다(판을 여기 따로 적지 않는다).
  const ciAction = (name) => {
    const versions = new Set(
      Object.values(workflow.jobs).flatMap((job) =>
        (job.steps ?? [])
          .map((each) => each.uses)
          .filter((uses) => uses?.startsWith(`${name}@`))
      )
    );
    assert.equal(versions.size, 1, `${name}: ${[...versions].join(", ")}`);
    return [...versions][0];
  };
  assert.deepEqual(retryWorkflow, {
    name: "CI unassigned retry",
    on: { workflow_run: { workflows: [workflow.name], types: ["completed"] } },
    // 같은 CI 실행에 재시도 workflow 둘이 함께 돌지 않게 한다.
    concurrency: {
      group: "ci-unassigned-retry-${{ github.event.workflow_run.id }}",
      "cancel-in-progress": false,
    },
    permissions: {},
    jobs: {
      retry: {
        name: "retry unassigned macOS jobs",
        // 성공한 CI마다 실행기를 띄우지 않으려는 거르기다. 재시도할지는 스크립트가 정한다.
        if: "github.event.workflow_run.conclusion == 'failure'",
        "runs-on": "ubuntu-24.04",
        "timeout-minutes": 5,
        permissions: { actions: "write", checks: "read", contents: "read" },
        steps: [
          {
            uses: ciAction("actions/checkout"),
            with: { "persist-credentials": false },
          },
          {
            uses: ciAction("actions/setup-node"),
            with: { "node-version": "24" },
          },
          {
            name: "Rerun failed jobs when only macOS runners were missing",
            env: {
              NODE_OPTIONS: "",
              RUN_ID: "${{ github.event.workflow_run.id }}",
              GITHUB_TOKEN: "${{ github.token }}",
            },
            run: "node scripts/ci-unassigned-retry.ts",
          },
        ],
      },
    },
  });
  const problems = installProblems(retryWorkflow, root);
  assert.deepEqual(problems, [], explained(problems, installGuide));
});

test("the retry script fails with the cause when it cannot look up the run", () => {
  const env = { PATH: process.env.PATH, RUN_ID: "1", GITHUB_REPOSITORY: "o/r" };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(
        new URL(`../${retryStep.run.split(" ")[1]}`, import.meta.url)
      ),
    ],
    {
      env,
      encoding: "utf8",
      timeout: stageTierMs.step,
      killSignal: "SIGKILL",
    }
  );
  assert.ifError(result.error);
  assert.deepEqual(outputOf(result), {
    status: 1,
    signal: null,
    stdout: retryError({ code: "MISSING_INPUT", key: "token" }),
    stderr: "",
  });
});

function unfollowableFailureOf(load) {
  try {
    load();
  } catch (error) {
    if (error instanceof UnfollowableLoad)
      return { file: error.file, detail: error.detail };
    throw error;
  }
  return assert.fail("the import did not fail");
}

ownedTest(
  "the install guard reads every script a step runs and fails on an import it cannot follow",
  "quick",
  async (owner) => {
    const base = await owner.within(
      owner.make("babojubot-install-guard-"),
      "SCRIPT_TEST_FOLDER"
    );
    mkdirSync(path.join(base, "scripts"));
    for (const [file, text] of Object.entries({
      "first.mjs": 'import "node:path";\n',
      "second.mjs": 'import "yaml";\n',
      "computed.mjs": 'const name = "yaml";\nawait import(name);\n',
    }))
      writeFileSync(path.join(base, "scripts", file), text);
    const job = (run) => ({ jobs: { judge: { steps: [{ run }] } } });
    assert.deepEqual(
      installProblems(
        job("node scripts/first.mjs\nnode scripts/second.mjs"),
        base
      ),
      [
        {
          code: "IMPORTS_BEFORE_INSTALL",
          job: "judge",
          script: "scripts/second.mjs",
          packages: ["yaml"],
        },
      ]
    );
    assert.deepEqual(
      unfollowableFailureOf(() =>
        installProblems(job("node scripts/computed.mjs"), base)
      ),
      {
        file: "scripts/computed.mjs",
        detail: { code: "DYNAMIC_IMPORT_NAME" },
      }
    );
  }
);

ownedTest(
  "the install guard reads node's script past ./, and reports a runner whose target it cannot read",
  "quick",
  async (owner) => {
    const base = await owner.within(
      owner.make("babojubot-install-guard-"),
      "SCRIPT_TEST_FOLDER"
    );
    mkdirSync(path.join(base, "scripts"));
    writeFileSync(
      path.join(base, "scripts", "first.mjs"),
      'import "node:path";\n'
    );
    writeFileSync(path.join(base, "scripts", "second.mjs"), 'import "yaml";\n');
    const job = (run) => ({ jobs: { judge: { steps: [{ run }] } } });
    const imported = [
      {
        code: "IMPORTS_BEFORE_INSTALL",
        job: "judge",
        script: "scripts/second.mjs",
        packages: ["yaml"],
      },
    ];
    assert.deepEqual(
      installProblems(job("node ./scripts/second.mjs"), base),
      imported
    );
    for (const run of [
      "pnpm run check",
      "pnpm exec vitest run",
      "npx tsx scripts/first.mjs",
      "tsx scripts/first.mjs",
      'node -e "process.exit(0)"',
    ])
      assert.deepEqual(
        installProblems(job(run), base),
        [{ code: "RUNNER_UNREAD", job: "judge", run }],
        run
      );
    assert.deepEqual(
      installProblems(job("echo done\nnode scripts/first.mjs"), base),
      []
    );
    assert.deepEqual(
      installProblems(
        {
          jobs: {
            judge: {
              steps: [
                { run: "pnpm install --frozen-lockfile" },
                { run: "pnpm run check" },
              ],
            },
          },
        },
        base
      ),
      []
    );
  }
);

// action은 뒤 단계의 환경을 바꿀 수 있고 무엇을 바꿨는지는 여기서 읽을 수 없다. 단계의 env는 그 뒤에 덮으므로 직접 비운 값만 믿는다.
ownedTest(
  "the install guard accepts a runner after an action only when its own env empties NODE_OPTIONS",
  "quick",
  async (owner) => {
    const base = await owner.within(
      owner.make("babojubot-install-guard-"),
      "SCRIPT_TEST_FOLDER"
    );
    mkdirSync(path.join(base, "scripts"));
    writeFileSync(
      path.join(base, "scripts", "first.mjs"),
      'import "node:path";\n'
    );
    const run = "node scripts/first.mjs";
    const pinned = { run, env: { NODE_OPTIONS: "" } };
    const after = (before, step, env) =>
      installProblems(
        { jobs: { judge: { ...(env && { env }), steps: [before, step] } } },
        base
      );
    const unknown = (reason) => [
      { code: "ENVIRONMENT_UNKNOWN", job: "judge", reason },
    ];
    const action = { uses: "actions/checkout@v7.0.1" };
    const writes = { run: 'echo "PATH=/elsewhere" >> "$GITHUB_ENV"' };
    assert.deepEqual(
      {
        unpinned: after(action, { run }),
        pinned: after(action, pinned),
        otherValue: after(action, { run, env: { NODE_OPTIONS: " " } }),
        jobPin: after(action, { run }, { NODE_OPTIONS: "" }),
        writtenThenPinned: after(writes, pinned),
      },
      {
        unpinned: unknown("action"),
        pinned: [],
        otherValue: unknown("node_options"),
        jobPin: unknown("node_options"),
        writtenThenPinned: unknown("github_env"),
      }
    );
  }
);

// node 옵션, NODE_OPTIONS, 앞 단계의 $GITHUB_ENV 쓰기는 node가 무엇을 불러오는지 바꿀 수 있다. node 옵션 해석은 흉내 내지 않는다.
ownedTest(
  "the install guard reads only node <script>, and fails on node options, NODE_OPTIONS or an earlier $GITHUB_ENV write",
  "quick",
  async (owner) => {
    const base = await owner.within(
      owner.make("babojubot-install-guard-"),
      "SCRIPT_TEST_FOLDER"
    );
    mkdirSync(path.join(base, "scripts"));
    writeFileSync(
      path.join(base, "scripts", "first.mjs"),
      'import "node:path";\n'
    );
    const job = (run) => ({ jobs: { judge: { steps: [{ run }] } } });
    for (const run of [
      "node --import ./scripts/first.mjs scripts/first.mjs",
      "node -r ./scripts/first.mjs scripts/first.mjs",
      "node --test-reporter=tap scripts/first.mjs",
      "node --env-file=.env scripts/first.mjs",
      "node --eval=1",
    ])
      assert.deepEqual(
        installProblems(job(run), base),
        [{ code: "RUNNER_UNREAD", job: "judge", run }],
        run
      );
    assert.deepEqual(
      installProblems(job("node scripts/first.mjs --full"), base),
      []
    );
    const run = "node scripts/first.mjs";
    const environment = (reason) => [
      { code: "ENVIRONMENT_UNKNOWN", job: "judge", reason },
    ];
    for (const flow of [
      {
        env: { NODE_OPTIONS: "--no-warnings" },
        jobs: { judge: { steps: [{ run }] } },
      },
      { jobs: { judge: { env: { NODE_OPTIONS: "" }, steps: [{ run }] } } },
      {
        jobs: {
          judge: { steps: [{ run, env: { NODE_OPTIONS: "--no-warnings" } }] },
        },
      },
      {
        jobs: {
          judge: { steps: [{ run: `NODE_OPTIONS=--import=tsx ${run}` }] },
        },
      },
    ])
      assert.deepEqual(
        installProblems(flow, base),
        environment("node_options"),
        JSON.stringify(flow)
      );
    assert.deepEqual(
      installProblems(
        {
          jobs: {
            judge: {
              steps: [
                {
                  run: 'echo "NODE_OPTIONS=--require=./preload.cjs" >> "$GITHUB_ENV"',
                },
                { run },
              ],
            },
          },
        },
        base
      ),
      environment("github_env")
    );
    assert.deepEqual(
      installProblems(
        {
          env: { NODE_OPTIONS: "--no-warnings" },
          jobs: { judge: { steps: [{ run: "echo done" }] } },
        },
        base
      ),
      []
    );
  }
);
