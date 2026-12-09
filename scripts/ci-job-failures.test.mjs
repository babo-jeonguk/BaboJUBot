import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyFailures,
  judgeFailures,
  renderReport,
  retryUnassigned,
} from "./ci-job-failures.mjs";

const api = "https://api.github.test";
const repository = "owner/repo";
const runId = "43910774802";
const context = (overrides = {}) => ({
  apiUrl: api,
  repository,
  runId,
  runAttempt: "1",
  token: "token",
  ...overrides,
});

/**
 * @typedef {{ id: number, name: string, run_attempt: number, status: string, conclusion: string, runner_id: number,
 *   runner_name: string, steps: { name: string, conclusion: string }[] }} Job
 * @typedef {{ annotation_level: string, message: string }} Note
 */
// 실제 미배정 기록(run 43910774802의 runtime on macos-latest)과 같은 모양이다.
/** @type {Job} */
const unassignedJob = {
  id: 133451917895,
  name: "runtime on macos-latest",
  run_attempt: 1,
  status: "completed",
  conclusion: "cancelled",
  runner_id: 0,
  runner_name: "",
  steps: [],
};
const unassignedNote = {
  annotation_level: "failure",
  message:
    "The job was not acquired by Runner of type hosted even after multiple attempts",
};
const capacityNote = {
  annotation_level: "notice",
  message:
    "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.",
};
const ranJob = (overrides) => ({
  id: 1,
  run_attempt: 1,
  status: "completed",
  runner_id: 1000008047,
  runner_name: "GitHub Actions 1000008047",
  steps: [
    { name: "Set up job", conclusion: "success" },
    { name: "Run tests", conclusion: "failure" },
  ],
  ...overrides,
});

// GitHub REST 응답을 흉내 낸다. 주소(경로+질의)마다 응답 하나를 준다. 모르는 주소는 404다.
function fakeApi(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const route = routes[String(url).slice(api.length)];
    if (route instanceof Error) throw route;
    // 응답하지 않는 서버: 호출자가 신호로 끊을 때까지 기다린다.
    if (route === "hang")
      return new Promise((_, reject) =>
        init.signal.addEventListener("abort", () => reject(init.signal.reason))
      );
    const { status = 200, body, link } = route ?? { status: 404, body: {} };
    return new Response(JSON.stringify(body), {
      status,
      headers: link ? { link } : {},
    });
  };
  return { fetch, calls };
}
const jobsPath = (page = 1, attempt = 1) =>
  `/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`;
const notesPath = (id) =>
  `/repos/${repository}/check-runs/${id}/annotations?per_page=100&page=1`;
const failure = (name, result = "cancelled", expected = "success") => ({
  name,
  result,
  expected,
});

test("calls a cancelled job with no runner, no steps and the not-acquired note unassigned", async () => {
  const { fetch } = fakeApi({
    [jobsPath()]: { body: { total_count: 1, jobs: [unassignedJob] } },
    [notesPath(unassignedJob.id)]: { body: [unassignedNote, capacityNote] },
  });
  const [row] = await classifyFailures(
    [failure("runtime on macos-latest")],
    context({ fetch })
  );
  assert.ok(row, "no row");
  assert.equal(row.kind, "unassigned");
});

/** @type {[string, Job, Note[]][]} */
const notUnassigned = [
  ["a runner", { ...unassignedJob, runner_id: 7 }, [unassignedNote]],
  [
    "a step",
    {
      ...unassignedJob,
      steps: [{ name: "Set up job", conclusion: "success" }],
    },
    [unassignedNote],
  ],
  ["no not-acquired note", unassignedJob, [capacityNote]],
];
for (const [what, job, notes] of notUnassigned) {
  test(`calls a cancelled job with ${what} unknown, not unassigned`, async () => {
    const { fetch } = fakeApi({
      [jobsPath()]: { body: { total_count: 1, jobs: [job] } },
      [notesPath(job.id)]: { body: notes },
    });
    const [row] = await classifyFailures(
      [failure(job.name)],
      context({ fetch })
    );
    assert.ok(row, "no row");
    assert.equal(row.kind, "unknown");
  });
}

test("calls a job cancelled after it ran cancelled", async () => {
  const job = ranJob({
    id: 9,
    name: "tests / server",
    conclusion: "cancelled",
    steps: [
      { name: "Set up job", conclusion: "success" },
      { name: "Run server tests", conclusion: "cancelled" },
    ],
  });
  const { fetch } = fakeApi({
    [jobsPath()]: { body: { total_count: 1, jobs: [job] } },
    [notesPath(9)]: {
      body: [
        { annotation_level: "failure", message: "The operation was canceled." },
      ],
    },
  });
  const [row] = await classifyFailures([failure(job.name)], context({ fetch }));
  assert.ok(row, "no row");
  assert.equal(row.kind, "cancelled");
});

test("calls a job whose step failed a test failure and names the step", async () => {
  const job = ranJob({ id: 3, name: "tests / unit", conclusion: "failure" });
  const { fetch, calls } = fakeApi({
    [jobsPath()]: { body: { total_count: 1, jobs: [job] } },
  });
  const [row] = await classifyFailures(
    [failure(job.name, "failure")],
    context({ fetch })
  );
  assert.ok(row, "no row");
  assert.equal(row.kind, "test");
  assert.match(row.reason, /Run tests/);
  // 시험 실패는 주석을 읽지 않는다.
  assert.equal(calls.length, 1);
});

test("calls a cancelled job unknown when its notes cannot be read", async () => {
  const { fetch } = fakeApi({
    [jobsPath()]: { body: { total_count: 1, jobs: [unassignedJob] } },
    [notesPath(unassignedJob.id)]: { status: 500, body: {} },
  });
  const [row] = await classifyFailures(
    [failure(unassignedJob.name)],
    context({ fetch })
  );
  assert.ok(row, "no row");
  assert.equal(row.kind, "unknown");
  assert.match(row.reason, /주석 조회 실패: HTTP 500/);
});

test("calls every failure unknown when the job list cannot be read", async () => {
  for (const fetch of [
    fakeApi({ [jobsPath()]: new TypeError("fetch failed") }).fetch,
    fakeApi({ [jobsPath()]: { status: 403, body: {} } }).fetch,
  ]) {
    const rows = await classifyFailures(
      [failure("tests / unit", "failure"), failure(unassignedJob.name)],
      context({ fetch })
    );
    assert.deepEqual(
      rows.map((row) => row.kind),
      ["unknown", "unknown"]
    );
  }
});

test("calls every failure unknown without a token or run, and asks nothing", async () => {
  const { fetch, calls } = fakeApi({});
  const [row] = await classifyFailures(
    [failure(unassignedJob.name)],
    context({ fetch, token: "", runId: undefined })
  );
  assert.ok(row, "no row");
  assert.equal(row.kind, "unknown");
  assert.equal(calls.length, 0);
});

test("reads every page of the job list", async () => {
  const filler = Array.from({ length: 100 }, (_, i) =>
    ranJob({ id: 1000 + i, name: `other ${i}`, conclusion: "success" })
  );
  const { fetch, calls } = fakeApi({
    [jobsPath(1)]: {
      body: { total_count: 101, jobs: filler },
      link: `<${api}${jobsPath(2)}>; rel="next", <${api}${jobsPath(2)}>; rel="last"`,
    },
    [jobsPath(2)]: {
      body: { total_count: 101, jobs: [unassignedJob] },
      link: `<${api}${jobsPath(1)}>; rel="first", <${api}${jobsPath(1)}>; rel="prev"`,
    },
    [notesPath(unassignedJob.id)]: { body: [unassignedNote] },
  });
  const [row] = await classifyFailures(
    [failure(unassignedJob.name)],
    context({ fetch })
  );
  assert.ok(row, "no row");
  assert.equal(row.kind, "unassigned");
  assert.deepEqual(
    calls.slice(0, 2).map((call) => call.url),
    [`${api}${jobsPath(1)}`, `${api}${jobsPath(2)}`]
  );
  assert.equal(calls[0].init.headers.authorization, "Bearer token");
});

// 실패한 job만 다시 돌린 2번째 시도: 목록에 1번째 시도의 같은 이름 job이 섞여 있다.
test("reads only the current attempt and ignores the same job from an earlier attempt", async () => {
  const earlier = { ...unassignedJob, id: 1 };
  const current = ranJob({
    id: 2,
    name: unassignedJob.name,
    run_attempt: 2,
    conclusion: "failure",
  });
  const { fetch, calls } = fakeApi({
    [jobsPath(1, 2)]: { body: { total_count: 2, jobs: [earlier, current] } },
  });
  const [row] = await classifyFailures(
    [failure(unassignedJob.name, "failure")],
    context({ fetch, runAttempt: "2" })
  );
  assert.ok(row, "no row");
  assert.equal(row.kind, "test");
  assert.equal(calls[0].url, `${api}${jobsPath(1, 2)}`);
});

test("calls a failure unknown when the current attempt has no record of the job", async () => {
  const { fetch } = fakeApi({
    [jobsPath(1, 2)]: { body: { total_count: 1, jobs: [unassignedJob] } },
  });
  const [row] = await classifyFailures(
    [failure(unassignedJob.name)],
    context({ fetch, runAttempt: "2" })
  );
  assert.ok(row, "no row");
  assert.equal(row.kind, "unknown");
});

test("classifies an unassigned job and a test failure in the same run separately", async () => {
  const unit = ranJob({ id: 3, name: "tests / unit", conclusion: "failure" });
  const { fetch } = fakeApi({
    [jobsPath()]: { body: { total_count: 2, jobs: [unit, unassignedJob] } },
    [notesPath(unassignedJob.id)]: { body: [unassignedNote] },
  });
  const rows = await classifyFailures(
    [failure("tests / unit", "failure"), failure(unassignedJob.name)],
    context({ fetch })
  );
  assert.deepEqual(
    rows.map((row) => [row.name, row.kind]),
    [
      ["tests / unit", "test"],
      ["runtime on macos-latest", "unassigned"],
    ]
  );
  const report = renderReport(rows);
  assert.match(
    report,
    /\| tests \/ unit \| failure \| success \| 시험 실패 \|/
  );
  assert.match(
    report,
    /\| runtime on macos-latest \| cancelled \| success \| 실행 컴퓨터 미배정 \|/
  );
});

test("reports no failures", () => {
  assert.match(renderReport([]), /실패 없음/);
});

// 대기 중에 사람이나 concurrency가 취소한 job은 실행기·단계·주석이 모두 없다. 미배정 표시 일부만 맞으므로 알 수 없음이다.
test("calls a job cancelled while still queued unknown", async () => {
  const { fetch } = fakeApi({
    [jobsPath()]: { body: { total_count: 1, jobs: [unassignedJob] } },
    [notesPath(unassignedJob.id)]: { body: [] },
  });
  const [row] = await classifyFailures(
    [failure(unassignedJob.name)],
    context({ fetch })
  );
  assert.ok(row, "no row");
  assert.equal(row.kind, "unknown");
  assert.match(row.reason, /실행기 없음, 단계 0개, 미배정 주석 없음/);
});

// 전체 시한은 응답하지 않는 조회가 시작된 뒤에 지나게 한다. 조회마다의 시한(10초)이 아니라 전체 시한이 그 조회를 끊었다는 것은
// 실패 이유에 담긴 시한의 이유로 본다(걸린 시간을 재지 않는다, CODING_STANDARDS.md#시간).
test("gives up within the overall lookup deadline and calls the rest unknown", async () => {
  const overall = new AbortController();
  const { fetch } = fakeApi({
    [jobsPath()]: { body: { total_count: 1, jobs: [unassignedJob] } },
    [notesPath(unassignedJob.id)]: "hang",
  });
  const hangingThenDeadline = (url, init) => {
    const response = fetch(url, init);
    if (String(url).includes("/annotations"))
      overall.abort(new Error("전체 조회 시한이 지났다"));
    return response;
  };
  const [row] = await classifyFailures(
    [failure(unassignedJob.name)],
    context({ fetch: hangingThenDeadline, deadline: overall.signal })
  );
  assert.ok(row, "no row");
  assert.equal(row.kind, "unknown");
  assert.match(row.reason, /주석 조회 실패: 전체 조회 시한이 지났다/);
});

// run 44134168705의 files / macos: 실행 컴퓨터를 받지 못한 job이 판정 입력(needs.<job>.result)에는 'abandoned'로,
// job 기록에는 cancelled로 왔다. 판정 입력 값이 아니라 job 기록과 주석으로 분류한다.
test("calls an unassigned job unassigned when the gate input says abandoned", async () => {
  const job = { ...unassignedJob, id: 134219118748, name: "files / macos" };
  const { fetch } = fakeApi({
    [jobsPath()]: { body: { total_count: 1, jobs: [job] } },
    [notesPath(job.id)]: { body: [unassignedNote, capacityNote] },
  });
  const [row] = await classifyFailures(
    [failure(job.name, "abandoned")],
    context({ fetch })
  );
  assert.ok(row, "no row");
  assert.equal(row.kind, "unassigned");
});

// ---- 미배정 macOS job: 첫 시도는 실패(재시도를 부른다), 두 번째 이후 시도는 미검증으로 건너뛴다(#321) ----

const filesMacosJob = {
  ...unassignedJob,
  id: 134219118748,
  name: "files / macos",
};
/** 미배정 job 기록과 주석을 시도 번호에 맞춰 둔다. */
const unassignedRoutes = (attempt, jobs) => ({
  [jobsPath(1, attempt)]: {
    body: {
      total_count: jobs.length,
      jobs: jobs.map((job) => ({ ...job, run_attempt: attempt })),
    },
  },
  ...Object.fromEntries(
    jobs.map((job) => [
      notesPath(job.id),
      { body: [unassignedNote, capacityNote] },
    ])
  ),
});

test("fails an unassigned macOS job on the first attempt so that the retry can run", async () => {
  const { fetch } = fakeApi(unassignedRoutes(1, [unassignedJob]));
  const verdict = await judgeFailures(
    [failure(unassignedJob.name)],
    [],
    context({ fetch })
  );
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.warnings, []);
  assert.match(
    verdict.report,
    /\| runtime on macos-latest \| cancelled \| success \| 실행 컴퓨터 미배정 \|/
  );
  assert.doesNotMatch(verdict.report, /미검증/);
});

/** 직전 시도의 같은 job. 실제처럼 시도마다 job id가 다르다. */
const earlier = (job) => ({ ...job, id: job.id + 1_000_000 });
/** 이번 시도(`attempt`)와 직전 시도 모두 미배정인 job 기록과 주석. */
const unassignedTwiceRoutes = (attempt, jobs) => ({
  ...unassignedRoutes(attempt - 1, jobs.map(earlier)),
  ...unassignedRoutes(attempt, jobs),
});

test("passes and marks unverified the macOS jobs unassigned on both the previous and this attempt", async () => {
  const { fetch } = fakeApi(
    unassignedTwiceRoutes(2, [unassignedJob, filesMacosJob])
  );
  const verdict = await judgeFailures(
    [failure(unassignedJob.name), failure(filesMacosJob.name, "abandoned")],
    [],
    context({ fetch, runAttempt: "2" })
  );
  assert.equal(verdict.ok, true, verdict.report);
  assert.deepEqual(verdict.warnings, [
    "::warning title=macOS 미검증::runtime on macos-latest: macOS 미검증(실행 컴퓨터 미배정, 시도 2)",
    "::warning title=macOS 미검증::files / macos: macOS 미검증(실행 컴퓨터 미배정, 시도 2)",
  ]);
  assert.match(verdict.report, /실패 없음/);
  const signs = "실행기 없음, 단계 0개, 미배정 주석 있음";
  for (const name of ["runtime on macos-latest", "files / macos"])
    assert.ok(
      verdict.report.includes(
        `| ${name} | macOS 미검증(실행 컴퓨터 미배정, 시도 2) | ${signs}; 직전 시도 1도 실행 컴퓨터 미배정(${signs}) |`
      ),
      verdict.report
    );
});

// 직전 시도만 본다: 시도 3은 시도 2를 보고 시도 1은 묻지 않는다.
test("looks only at the attempt right before this one", async () => {
  const { fetch, calls } = fakeApi(unassignedTwiceRoutes(3, [unassignedJob]));
  const verdict = await judgeFailures(
    [failure(unassignedJob.name)],
    [],
    context({ fetch, runAttempt: "3" })
  );
  assert.equal(verdict.ok, true, verdict.report);
  assert.ok(
    calls.every((call) => !call.url.includes("/attempts/1/")),
    "asked attempt 1"
  );
});

/** @type {[string, Record<string, unknown>, string][]} */
const previousNotUnassigned = [
  [
    "a test failure on the previous attempt",
    {
      ...unassignedRoutes(2, [unassignedJob]),
      [jobsPath(1, 1)]: {
        body: {
          total_count: 1,
          jobs: [
            ranJob({
              id: 31,
              name: unassignedJob.name,
              conclusion: "failure",
            }),
          ],
        },
      },
    },
    "건너뛰지 않음: 직전 시도 1의 결과는 시험 실패(실패한 단계: Run tests)",
  ],
  [
    "a cancel while still queued on the previous attempt",
    {
      ...unassignedRoutes(2, [unassignedJob]),
      [jobsPath(1, 1)]: {
        body: { total_count: 1, jobs: [earlier(unassignedJob)] },
      },
      [notesPath(earlier(unassignedJob).id)]: { body: [] },
    },
    "건너뛰지 않음: 직전 시도 1의 결과는 알 수 없음(실행기 없음, 단계 0개, 미배정 주석 없음)",
  ],
  [
    "an unreadable previous job list",
    {
      ...unassignedRoutes(2, [unassignedJob]),
      [jobsPath(1, 1)]: { status: 502, body: {} },
    },
    "건너뛰지 않음: 직전 시도 1의 결과는 알 수 없음(job 목록 조회 실패: HTTP 502)",
  ],
  [
    "unreadable previous notes",
    {
      ...unassignedRoutes(2, [unassignedJob]),
      [jobsPath(1, 1)]: {
        body: { total_count: 1, jobs: [earlier(unassignedJob)] },
      },
      [notesPath(earlier(unassignedJob).id)]: { status: 500, body: {} },
    },
    "건너뛰지 않음: 직전 시도 1의 결과는 알 수 없음(주석 조회 실패: HTTP 500)",
  ],
  [
    "no record of the job on the previous attempt",
    {
      ...unassignedRoutes(2, [unassignedJob]),
      [jobsPath(1, 1)]: { body: { total_count: 0, jobs: [] } },
    },
    "건너뛰지 않음: 직전 시도 1의 결과는 알 수 없음(시도 1의 job 기록 0개)",
  ],
];
for (const [what, routes, reason] of previousNotUnassigned) {
  test(`fails an unassigned macOS job after ${what}`, async () => {
    const { fetch } = fakeApi(routes);
    const verdict = await judgeFailures(
      [failure(unassignedJob.name)],
      [],
      context({ fetch, runAttempt: "2" })
    );
    assert.equal(verdict.ok, false);
    assert.deepEqual(verdict.warnings, []);
    assert.ok(
      verdict.report.includes(
        `| runtime on macos-latest | cancelled | success | 실행 컴퓨터 미배정 | 실행기 없음, 단계 0개, 미배정 주석 있음; ${reason} |`
      ),
      verdict.report
    );
  });
}

test("skips only the macOS job that was also unassigned on the previous attempt and still fails", async () => {
  const { fetch } = fakeApi({
    ...unassignedRoutes(2, [unassignedJob, filesMacosJob]),
    [jobsPath(1, 1)]: {
      body: {
        total_count: 2,
        jobs: [
          earlier(unassignedJob),
          ranJob({ id: 32, name: filesMacosJob.name, conclusion: "failure" }),
        ],
      },
    },
    [notesPath(earlier(unassignedJob).id)]: { body: [unassignedNote] },
  });
  const verdict = await judgeFailures(
    [failure(unassignedJob.name), failure(filesMacosJob.name)],
    [],
    context({ fetch, runAttempt: "2" })
  );
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.warnings, [
    "::warning title=macOS 미검증::runtime on macos-latest: macOS 미검증(실행 컴퓨터 미배정, 시도 2)",
  ]);
  assert.match(
    verdict.report,
    /\| files \/ macos \| cancelled \| success \| 실행 컴퓨터 미배정 \| .*건너뛰지 않음: 직전 시도 1의 결과는 시험 실패/
  );
});

// 이번 시도에 미배정 macOS job이 없으면 직전 시도를 묻지 않는다.
test("asks the previous attempt nothing without an unassigned macOS job", async () => {
  const { fetch, calls } = fakeApi({
    [jobsPath(1, 2)]: {
      body: {
        total_count: 1,
        jobs: [
          ranJob({
            id: 5,
            name: unassignedJob.name,
            run_attempt: 2,
            conclusion: "failure",
          }),
        ],
      },
    },
  });
  await judgeFailures(
    [failure(unassignedJob.name, "failure")],
    [],
    context({ fetch, runAttempt: "2" })
  );
  assert.deepEqual(
    calls.map((call) => call.url),
    [`${api}${jobsPath(1, 2)}`]
  );
});

/** @type {[string, Record<string, unknown>, ReturnType<typeof failure>[]][]} */
const laterAttemptFailures = [
  [
    "a macOS test failure",
    {
      [jobsPath(1, 2)]: {
        body: {
          total_count: 1,
          jobs: [
            ranJob({
              id: 5,
              name: unassignedJob.name,
              run_attempt: 2,
              conclusion: "failure",
            }),
          ],
        },
      },
    },
    [failure(unassignedJob.name, "failure")],
  ],
  [
    "a macOS job cancelled after it ran",
    {
      [jobsPath(1, 2)]: {
        body: {
          total_count: 1,
          jobs: [
            ranJob({
              id: 6,
              name: unassignedJob.name,
              run_attempt: 2,
              conclusion: "cancelled",
            }),
          ],
        },
      },
      [notesPath(6)]: {
        body: [
          {
            annotation_level: "failure",
            message: "The operation was canceled.",
          },
        ],
      },
    },
    [failure(unassignedJob.name)],
  ],
  [
    "a macOS job cancelled while still queued",
    {
      [jobsPath(1, 2)]: {
        body: { total_count: 1, jobs: [{ ...unassignedJob, run_attempt: 2 }] },
      },
      // run 45220106145의 files / macos: concurrency가 대기 중에 취소한 job의 주석.
      [notesPath(unassignedJob.id)]: {
        body: [
          {
            annotation_level: "failure",
            message:
              "Canceling since a higher priority waiting request for CI-pull_request-290- exists",
          },
          capacityNote,
        ],
      },
    },
    [failure(unassignedJob.name)],
  ],
  [
    "unreadable macOS notes",
    {
      [jobsPath(1, 2)]: {
        body: { total_count: 1, jobs: [{ ...unassignedJob, run_attempt: 2 }] },
      },
      [notesPath(unassignedJob.id)]: { status: 500, body: {} },
    },
    [failure(unassignedJob.name)],
  ],
  [
    "an unreadable job list",
    { [jobsPath(1, 2)]: { status: 502, body: {} } },
    [failure(unassignedJob.name)],
  ],
  [
    "an unassigned Windows job",
    unassignedRoutes(2, [
      { ...unassignedJob, id: 77, name: "runtime on windows-latest" },
    ]),
    [failure("runtime on windows-latest")],
  ],
  [
    "an unassigned macOS job next to a test failure",
    {
      ...unassignedRoutes(2, [unassignedJob]),
      [jobsPath(1, 2)]: {
        body: {
          total_count: 2,
          jobs: [
            { ...unassignedJob, run_attempt: 2 },
            ranJob({
              id: 3,
              name: "tests / unit",
              run_attempt: 2,
              conclusion: "failure",
            }),
          ],
        },
      },
    },
    [failure(unassignedJob.name), failure("tests / unit", "failure")],
  ],
];
for (const [what, routes, failures] of laterAttemptFailures) {
  test(`fails a later attempt with ${what}`, async () => {
    const { fetch } = fakeApi(routes);
    const verdict = await judgeFailures(
      failures,
      [],
      context({ fetch, runAttempt: "2" })
    );
    assert.equal(verdict.ok, false);
    assert.doesNotMatch(
      verdict.report,
      /\| (runtime on windows-latest|tests \/ unit) \| macOS 미검증/
    );
  });
}

test("keeps failing an unassigned macOS job that was expected to be skipped", async () => {
  const { fetch } = fakeApi(unassignedRoutes(2, [filesMacosJob]));
  const verdict = await judgeFailures(
    [failure(filesMacosJob.name, "cancelled", "skipped")],
    [],
    context({ fetch, runAttempt: "2" })
  );
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.warnings, []);
});

test("keeps failing when an unknown changes output came with the unassigned macOS job", async () => {
  const { fetch } = fakeApi(unassignedRoutes(2, [unassignedJob]));
  const verdict = await judgeFailures(
    [failure(unassignedJob.name)],
    ["unknown files output: 'maybe' (code 'true')"],
    context({ fetch, runAttempt: "2" })
  );
  assert.equal(verdict.ok, false);
  assert.match(verdict.report, /unknown files output/);
});

for (const runAttempt of ["", "two", "1.5", "0"]) {
  test(`keeps failing an unassigned macOS job when the attempt is '${runAttempt}'`, async () => {
    const { fetch } = fakeApi({});
    const verdict = await judgeFailures(
      [failure(unassignedJob.name)],
      [],
      context({ fetch, runAttempt })
    );
    assert.equal(verdict.ok, false);
    assert.deepEqual(verdict.warnings, []);
  });
}

test("passes with no failures and asks nothing", async () => {
  const { fetch, calls } = fakeApi({});
  const verdict = await judgeFailures([], [], context({ fetch }));
  assert.deepEqual(verdict, {
    ok: true,
    warnings: [],
    report: "## ci / test 실패 이유\n\n실패 없음\n",
  });
  assert.equal(calls.length, 0);
});

// ---- 재시도 workflow의 결정: 첫 시도이고 실패가 미배정 macOS job과 ci / test뿐일 때만 실패 job을 한 번 다시 돌린다(#321) ----

const workflowId = 5551;
const runPath = `/repos/${repository}/actions/runs/${runId}`;
const rerunPath = `${runPath}/rerun-failed-jobs`;
const recentPath = (branch = "fix/x", event = "pull_request") =>
  `/repos/${repository}/actions/workflows/${workflowId}/runs?branch=${encodeURIComponent(branch)}&event=${event}&per_page=20`;
const run = (overrides = {}) => ({
  id: Number(runId),
  workflow_id: workflowId,
  run_attempt: 1,
  status: "completed",
  conclusion: "failure",
  event: "pull_request",
  head_branch: "fix/x",
  ...overrides,
});
const gateJob = ranJob({
  id: 40,
  name: "ci / test",
  conclusion: "failure",
  steps: [
    { name: "Set up job", conclusion: "success" },
    { name: "Check test results", conclusion: "failure" },
  ],
});
const passedJob = ranJob({
  id: 41,
  name: "tests / unit",
  conclusion: "success",
  steps: [{ name: "Run unit tests", conclusion: "success" }],
});
/** 첫 시도의 job 기록과 그 주석. `extraNotes`는 미배정이 아닌 job의 주석이다. */
function retryRoutes({
  runOverrides = {},
  jobs = [unassignedJob, gateJob, passedJob],
  recent = [{ id: Number(runId) }],
  notes = {},
} = {}) {
  const current = run(runOverrides);
  return {
    [runPath]: { body: current },
    [recentPath(current.head_branch, current.event)]: {
      body: { total_count: recent.length, workflow_runs: recent },
    },
    [jobsPath(1, 1)]: { body: { total_count: jobs.length, jobs } },
    ...Object.fromEntries(
      jobs
        .filter((job) => job.runner_id === 0)
        .map((job) => [notesPath(job.id), { body: [unassignedNote] }])
    ),
    ...notes,
    [rerunPath]: { status: 201, body: {} },
  };
}
const reruns = (calls) =>
  calls.filter((call) => call.url === `${api}${rerunPath}`);

test("reruns the failed jobs once when the first attempt failed only on unassigned macOS jobs", async () => {
  for (const jobs of [
    [unassignedJob, gateJob, passedJob],
    [unassignedJob, filesMacosJob, gateJob, passedJob],
  ]) {
    const { fetch, calls } = fakeApi(retryRoutes({ jobs }));
    const result = await retryUnassigned(context({ fetch }));
    assert.equal(result.retried, true, result.reason);
    const posts = reruns(calls);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].init.method, "POST");
    assert.equal(posts[0].init.headers.authorization, "Bearer token");
  }
});

/** @type {[string, Parameters<typeof retryRoutes>[0], RegExp][]} */
const noRetry = [
  ["a later attempt", { runOverrides: { run_attempt: 2 } }, /시도 2/],
  [
    "a run cancelled as a whole (a newer push)",
    { runOverrides: { conclusion: "cancelled" } },
    /실행 결과 'cancelled'/,
  ],
  [
    "a run that has not finished",
    { runOverrides: { status: "in_progress", conclusion: null } },
    /끝나지 않/,
  ],
  [
    "another failure next to the unassigned macOS job",
    {
      jobs: [
        unassignedJob,
        gateJob,
        ranJob({ id: 3, name: "tests / unit", conclusion: "failure" }),
      ],
    },
    /tests \/ unit/,
  ],
  [
    "an unassigned Windows job",
    {
      jobs: [
        { ...unassignedJob, id: 77, name: "runtime on windows-latest" },
        gateJob,
      ],
    },
    /runtime on windows-latest/,
  ],
  [
    "a macOS job cancelled while still queued",
    {
      jobs: [{ ...unassignedJob, id: 78 }, gateJob],
      notes: {
        [notesPath(78)]: {
          body: [
            {
              annotation_level: "failure",
              message:
                "Canceling since a higher priority waiting request for CI-pull_request-290- exists",
            },
          ],
        },
      },
    },
    /runtime on macos-latest/,
  ],
  [
    "unreadable macOS notes",
    {
      jobs: [{ ...unassignedJob, id: 79 }, gateJob],
      notes: { [notesPath(79)]: { status: 500, body: {} } },
    },
    /주석 조회 실패/,
  ],
  [
    "a passing gate",
    {
      jobs: [
        unassignedJob,
        { ...gateJob, conclusion: "success", steps: passedJob.steps },
      ],
    },
    /ci \/ test/,
  ],
  [
    "no unassigned macOS job",
    {
      jobs: [gateJob, passedJob],
    },
    /미배정 macOS job 없음/,
  ],
  [
    "a newer run on the same branch",
    { recent: [{ id: Number(runId) + 9 }, { id: Number(runId) }] },
    /더 새 실행 1개/,
  ],
  ["a run missing from the recent runs", { recent: [{ id: 1 }] }, /최근 실행/],
];
for (const [what, routes, reason] of noRetry) {
  test(`does not rerun for ${what}`, async () => {
    const { fetch, calls } = fakeApi(retryRoutes(routes));
    const result = await retryUnassigned(context({ fetch }));
    assert.equal(result.retried, false);
    assert.match(result.reason, reason);
    assert.deepEqual(reruns(calls), []);
  });
}

test("asks nothing beyond the run itself for a later attempt", async () => {
  const { fetch, calls } = fakeApi(
    retryRoutes({ runOverrides: { run_attempt: 2 } })
  );
  await retryUnassigned(context({ fetch }));
  assert.deepEqual(
    calls.map((call) => call.url),
    [`${api}${runPath}`]
  );
});

/** @type {[string, string, string][]} */
const brokenLookups = [
  ["the run", runPath, "실행 조회 실패: HTTP 500"],
  ["the recent runs", recentPath(), "최근 실행 조회 실패: HTTP 500"],
  ["the job list", jobsPath(1, 1), "job 목록 조회 실패: HTTP 500"],
  ["the rerun request", rerunPath, "재실행 요청 실패: HTTP 500"],
];
for (const [what, broken, error] of brokenLookups) {
  test(`fails with the cause when ${what} cannot be read or sent`, async () => {
    const { fetch, calls } = fakeApi({
      ...retryRoutes(),
      [broken]: { status: 500, body: {} },
    });
    await assert.rejects(retryUnassigned(context({ fetch })), {
      name: "Error",
      message: error,
    });
    if (broken !== rerunPath) assert.deepEqual(reruns(calls), []);
  });
}

test("fails without a token or run, and asks nothing", async () => {
  const { fetch, calls } = fakeApi({});
  await assert.rejects(retryUnassigned(context({ fetch, token: "" })), {
    name: "Error",
    message: "token 없음",
  });
  await assert.rejects(retryUnassigned(context({ fetch, runId: "" })), {
    name: "Error",
    message: "runId 없음",
  });
  assert.equal(calls.length, 0);
});
