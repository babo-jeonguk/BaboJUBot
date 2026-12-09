import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { devNull } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  classifyFailures,
  judgeFailures,
  renderReport,
  retryUnassigned,
} from "./ci-job-failures.mjs";
import { folderMakeMs, withOwner } from "@babojubot/process/test-cleanup";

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

// GitHub REST 응답을 흉내 낸다. 주소(경로+질의)마다 응답 하나를 준다. 응답이 배열이면 같은 주소의 n번째 호출에 n번째 응답을
// 준다(다 쓰면 마지막 응답). 준비하지 않은 주소는 404로 답하되 기록해 그 시험(`t`)이 끝날 때 실패시킨다: 실패를 기대하는 시험이
// 시험하려는 조건이 아니라 준비 누락(조회 실패) 때문에 통과하지 않게 한다. 조회 실패를 시험하려면 실패 응답을 명시해 준비한다.
/** @param {import("node:test").TestContext} t */
function fakeApi(t, routes) {
  const calls = [];
  /** @type {string[]} */
  const unrouted = [];
  t.after(() => assert.deepEqual(unrouted, [], "준비하지 않은 요청"));
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const path = String(url).slice(api.length);
    if (!Object.hasOwn(routes, path)) {
      unrouted.push(path);
      return new Response("{}", { status: 404 });
    }
    const answers = [routes[path]].flat();
    const nth = calls.filter((call) => call.url === String(url)).length;
    const route = answers[Math.min(nth, answers.length) - 1];
    if (route instanceof Error) throw route;
    // 응답하지 않는 서버: 호출자가 신호로 끊을 때까지 기다린다.
    if (route === "hang")
      return new Promise((_, reject) =>
        init.signal.addEventListener("abort", () => reject(init.signal.reason))
      );
    const { status = 200, body, link } = route;
    return new Response(JSON.stringify(body), {
      status,
      headers: link ? { link } : {},
    });
  };
  return { fetch, calls };
}
/** @param {number | string} [attempt] 시험은 읽지 못하는 시도 번호('two')도 넣는다. */
const jobsPath = (attempt = 1) =>
  `/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`;
const notesPath = (id) =>
  `/repos/${repository}/check-runs/${id}/annotations?per_page=100&page=1`;
const failure = (name, result = "cancelled", expected = "success") => ({
  name,
  result,
  expected,
});

test("calls a cancelled job with no runner, no steps and the not-acquired note unassigned", async (t) => {
  const { fetch } = fakeApi(t, {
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
  test(`calls a cancelled job with ${what} unknown, not unassigned`, async (t) => {
    const { fetch } = fakeApi(t, {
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

test("calls a job cancelled after it ran cancelled", async (t) => {
  const job = ranJob({
    id: 9,
    name: "tests / server",
    conclusion: "cancelled",
    steps: [
      { name: "Set up job", conclusion: "success" },
      { name: "Run server tests", conclusion: "cancelled" },
    ],
  });
  const { fetch } = fakeApi(t, {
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

test("calls a job whose step failed a test failure and names the step", async (t) => {
  const job = ranJob({ id: 3, name: "tests / unit", conclusion: "failure" });
  const { fetch, calls } = fakeApi(t, {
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

test("calls a cancelled job unknown when its notes cannot be read", async (t) => {
  const { fetch } = fakeApi(t, {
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

test("calls every failure unknown when the job list cannot be read", async (t) => {
  for (const fetch of [
    fakeApi(t, { [jobsPath()]: new TypeError("fetch failed") }).fetch,
    fakeApi(t, { [jobsPath()]: { status: 403, body: {} } }).fetch,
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

test("calls every failure unknown without a token or run, and asks nothing", async (t) => {
  const { fetch, calls } = fakeApi(t, {});
  const [row] = await classifyFailures(
    [failure(unassignedJob.name)],
    context({ fetch, token: "", runId: undefined })
  );
  assert.ok(row, "no row");
  assert.equal(row.kind, "unknown");
  assert.equal(calls.length, 0);
});

// job 목록은 한 쪽(100개)만 읽는다. 다음 쪽을 따라가지 않고, 목록이 덜 왔으면 그 실행의 실패는 모두 알 수 없음이다.
test("refuses a job list longer than one page and does not follow the next page", async (t) => {
  const filler = Array.from({ length: 99 }, (_, i) =>
    ranJob({ id: 1000 + i, name: `other ${i}`, conclusion: "success" })
  );
  const { fetch, calls } = fakeApi(t, {
    [jobsPath()]: {
      body: { total_count: 101, jobs: [...filler, unassignedJob] },
      link: `<${api}${jobsPath()}&page=2>; rel="next"`,
    },
  });
  const [row] = await classifyFailures(
    [failure(unassignedJob.name)],
    context({ fetch })
  );
  assert.ok(row, "no row");
  assert.equal(row.kind, "unknown");
  assert.equal(
    row.reason,
    "job 목록 조회 실패: job 목록이 완전하지 않음: total_count 101, jobs 100개"
  );
  assert.deepEqual(
    calls.map((call) => call.url),
    [`${api}${jobsPath()}`]
  );
  assert.equal(calls[0].init.headers.authorization, "Bearer token");
});

// 실패한 job만 다시 돌린 2번째 시도: 목록에 1번째 시도의 같은 이름 job이 섞여 있다.
test("reads only the current attempt and ignores the same job from an earlier attempt", async (t) => {
  const earlier = { ...unassignedJob, id: 1 };
  const current = ranJob({
    id: 2,
    name: unassignedJob.name,
    run_attempt: 2,
    conclusion: "failure",
  });
  const { fetch, calls } = fakeApi(t, {
    [jobsPath(2)]: { body: { total_count: 2, jobs: [earlier, current] } },
  });
  const [row] = await classifyFailures(
    [failure(unassignedJob.name, "failure")],
    context({ fetch, runAttempt: "2" })
  );
  assert.ok(row, "no row");
  assert.equal(row.kind, "test");
  assert.equal(calls[0].url, `${api}${jobsPath(2)}`);
});

test("calls a failure unknown when the current attempt has no record of the job", async (t) => {
  const { fetch } = fakeApi(t, {
    [jobsPath(2)]: { body: { total_count: 1, jobs: [unassignedJob] } },
  });
  const [row] = await classifyFailures(
    [failure(unassignedJob.name)],
    context({ fetch, runAttempt: "2" })
  );
  assert.ok(row, "no row");
  assert.equal(row.kind, "unknown");
});

test("classifies an unassigned job and a test failure in the same run separately", async (t) => {
  const unit = ranJob({ id: 3, name: "tests / unit", conclusion: "failure" });
  const { fetch } = fakeApi(t, {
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
test("calls a job cancelled while still queued unknown", async (t) => {
  const { fetch } = fakeApi(t, {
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
test("gives up within the overall lookup deadline and calls the rest unknown", async (t) => {
  const overall = new AbortController();
  const { fetch } = fakeApi(t, {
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
test("calls an unassigned job unassigned when the gate input says abandoned", async (t) => {
  const job = { ...unassignedJob, id: 134219118748, name: "files / macos" };
  const { fetch } = fakeApi(t, {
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

const filesMacosJob = Object.freeze({
  ...unassignedJob,
  id: 134219118748,
  name: "files / macos",
});
/**
 * 미배정 job 기록과 주석(`notes`)을 시도 번호에 맞춰 둔다.
 * @param {number | string} attempt
 * @param {Record<string, unknown>[]} jobs
 * @param {unknown[]} [notes]
 */
const unassignedRoutes = (
  attempt,
  jobs,
  notes = [unassignedNote, capacityNote]
) => ({
  [jobsPath(attempt)]: {
    body: {
      total_count: jobs.length,
      jobs: jobs.map((job) => ({ ...job, run_attempt: attempt })),
    },
  },
  ...Object.fromEntries(
    jobs.map((job) => [notesPath(job.id), { body: notes }])
  ),
});

/** 직전 시도의 같은 job. 실제처럼 시도마다 job id가 다르다. */
const earlier = (job) => ({ ...job, id: job.id + 1_000_000 });
/** 이번 시도(`attempt`)와 직전 시도 모두 미배정인 job 기록과 주석. */
const unassignedTwiceRoutes = (attempt, jobs) => ({
  ...unassignedRoutes(attempt - 1, jobs.map(earlier)),
  ...unassignedRoutes(attempt, jobs),
});
const unassignedSigns = "실행기 없음, 단계 0개, 미배정 주석 있음";
/** 이번 시도(`attempt`)와 직전 시도 모두 미배정이라 건너뛴 job(`name`)의 경고 주석. */
const unverifiedWarning = (name, attempt) =>
  `::warning title=macOS 미검증::${name}: macOS 미검증(실행 컴퓨터 미배정 2회), 시도 ${attempt - 1}·${attempt} 모두 미배정`;
/** 파일 쓰기 실패 주석에서 Node 오류 문구(경로 등)를 떼고 코드(ENOENT)만 남긴다. */
const withoutNodeDetail = (annotations) =>
  annotations.map((each) => each.replace(/: ENOENT: .*$/, ": ENOENT"));
/** 건너뛰기 후보로 보지 않은 채 실패로 남은 미배정 행. 근거에 직전 시도 이야기가 없다. */
const unassignedRow = `| runtime on macos-latest | cancelled | success | 실행 컴퓨터 미배정 | ${unassignedSigns} |`;

test("fails an unassigned macOS job on the first attempt so that the retry can run", async (t) => {
  // 시도 번호만 빼고 건너뛰기가 성립하는 기록이다(시도 0도 미배정).
  const { fetch } = fakeApi(t, unassignedTwiceRoutes(1, [unassignedJob]));
  const verdict = await judgeFailures(
    [failure(unassignedJob.name)],
    [],
    context({ fetch })
  );
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.annotations, []);
  assert.ok(verdict.report.includes(`${unassignedRow}\n`), verdict.report);
  assert.doesNotMatch(verdict.report, /미검증/);
});

test("passes and marks unverified the macOS jobs unassigned on both the previous and this attempt", async (t) => {
  const { fetch } = fakeApi(
    t,
    unassignedTwiceRoutes(2, [unassignedJob, filesMacosJob])
  );
  const verdict = await judgeFailures(
    [failure(unassignedJob.name), failure(filesMacosJob.name, "abandoned")],
    [],
    context({ fetch, runAttempt: "2", summary: devNull })
  );
  assert.equal(verdict.ok, true, verdict.report);
  // 표시는 이슈 #321의 문구 그대로이고, 시도 번호는 근거 칸과 경고 본문에 따로 둔다.
  assert.deepEqual(verdict.annotations, [
    "::warning title=macOS 미검증::runtime on macos-latest: macOS 미검증(실행 컴퓨터 미배정 2회), 시도 1·2 모두 미배정",
    "::warning title=macOS 미검증::files / macos: macOS 미검증(실행 컴퓨터 미배정 2회), 시도 1·2 모두 미배정",
  ]);
  assert.match(verdict.report, /실패 없음/);
  for (const name of ["runtime on macos-latest", "files / macos"])
    assert.ok(
      verdict.report.includes(
        `| ${name} | macOS 미검증(실행 컴퓨터 미배정 2회) | 시도 1·2 모두 미배정. 시도 2: ${unassignedSigns}; 시도 1: ${unassignedSigns} |`
      ),
      verdict.report
    );
});

// 직전 시도만 본다: 시도 3은 시도 2를 보고 시도 1은 묻지 않는다.
test("looks only at the attempt right before this one", async (t) => {
  const { fetch, calls } = fakeApi(
    t,
    unassignedTwiceRoutes(3, [unassignedJob])
  );
  const verdict = await judgeFailures(
    [failure(unassignedJob.name)],
    [],
    context({ fetch, runAttempt: "3", summary: devNull })
  );
  assert.equal(verdict.ok, true, verdict.report);
  assert.deepEqual(verdict.annotations, [
    unverifiedWarning(unassignedJob.name, 3),
  ]);
  assert.ok(
    calls.every((call) => !call.url.includes("/attempts/1/")),
    "asked attempt 1"
  );
});

// 미검증으로 건너뛴 job은 job summary 표와 경고 주석 둘 다에 남아야 통과다(#321). 표를 쓰지 못하면 원인과 함께 실패다.
test("writes the unverified table to the job summary and passes", (t) =>
  withOwner(async (owner) => {
    const dir = await owner.within(
      owner.make("ci-gate-summary-"),
      folderMakeMs,
      "the ci-gate-summary folder was not made"
    );
    const summary = path.join(dir, "summary.md");
    const { fetch } = fakeApi(t, unassignedTwiceRoutes(2, [unassignedJob]));
    const verdict = await judgeFailures(
      [failure(unassignedJob.name)],
      [],
      context({ fetch, runAttempt: "2", summary })
    );
    assert.equal(verdict.ok, true, verdict.report);
    assert.equal(readFileSync(summary, "utf8"), verdict.report);
    assert.match(verdict.report, /## 미검증/);
    assert.deepEqual(verdict.annotations, [
      unverifiedWarning(unassignedJob.name, 2),
    ]);
  }));

test("fails with the cause when it skips an unassigned macOS job but cannot write the job summary", (t) =>
  withOwner(async (owner) => {
    const dir = await owner.within(
      owner.make("ci-gate-summary-"),
      folderMakeMs,
      "the ci-gate-summary folder was not made"
    );
    /** @type {[string | undefined, string][]} */
    const unwritable = [
      [
        path.join(dir, "missing", "summary.md"),
        "job summary를 쓰지 못함: ENOENT",
      ],
      [undefined, "job summary 경로 없음"],
    ];
    for (const [summary, cause] of unwritable) {
      const { fetch } = fakeApi(t, unassignedTwiceRoutes(2, [unassignedJob]));
      const verdict = await judgeFailures(
        [failure(unassignedJob.name)],
        [],
        context({ fetch, runAttempt: "2", summary })
      );
      assert.equal(verdict.ok, false, String(summary));
      assert.deepEqual(withoutNodeDetail(verdict.annotations), [
        unverifiedWarning(unassignedJob.name, 2),
        `::error title=macOS 미검증::미검증 표를 남기지 못함: ${cause}`,
      ]);
    }
  }));

// 건너뛴 job이 없으면 표는 판정을 바꾸지 않는다: 쓰지 못해도 판정은 그대로이고 경고만 남긴다. 경로가 없으면(로컬 실행) 아무것도 남기지 않는다.
test("keeps the verdict when it skips nothing and cannot write the job summary", (t) =>
  withOwner(async (owner) => {
    const dir = await owner.within(
      owner.make("ci-gate-summary-"),
      folderMakeMs,
      "the ci-gate-summary folder was not made"
    );
    const summary = path.join(dir, "missing", "summary.md");
    const { fetch } = fakeApi(t, {});
    const passed = await judgeFailures([], [], context({ fetch, summary }));
    assert.equal(passed.ok, true);
    const unwritten =
      "::warning title=job summary::job summary를 쓰지 못함: ENOENT";
    assert.deepEqual(withoutNodeDetail(passed.annotations), [unwritten]);
    const failed = await judgeFailures(
      [],
      ["unknown changes output: 'maybe'"],
      context({ fetch, summary })
    );
    assert.equal(failed.ok, false);
    assert.deepEqual(withoutNodeDetail(failed.annotations), [unwritten]);
    assert.deepEqual(
      (await judgeFailures([], [], context({ fetch }))).annotations,
      []
    );
  }));

/** @type {readonly [string, Record<string, unknown>, string][]} */
const previousNotUnassigned = Object.freeze([
  [
    "a test failure on the previous attempt",
    {
      ...unassignedRoutes(2, [unassignedJob]),
      [jobsPath(1)]: {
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
      [jobsPath(1)]: {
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
      [jobsPath(1)]: { status: 502, body: {} },
    },
    "건너뛰지 않음: 직전 시도 1의 결과는 알 수 없음(job 목록 조회 실패: HTTP 502)",
  ],
  [
    "unreadable previous notes",
    {
      ...unassignedRoutes(2, [unassignedJob]),
      [jobsPath(1)]: {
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
      [jobsPath(1)]: { body: { total_count: 0, jobs: [] } },
    },
    "건너뛰지 않음: 직전 시도 1의 결과는 알 수 없음(시도 1의 job 기록 0개)",
  ],
]);
for (const [what, routes, reason] of previousNotUnassigned) {
  test(`fails an unassigned macOS job after ${what}`, async (t) => {
    const { fetch } = fakeApi(t, routes);
    const verdict = await judgeFailures(
      [failure(unassignedJob.name)],
      [],
      context({ fetch, runAttempt: "2" })
    );
    assert.equal(verdict.ok, false);
    assert.deepEqual(verdict.annotations, []);
    assert.ok(
      verdict.report.includes(
        `| runtime on macos-latest | cancelled | success | 실행 컴퓨터 미배정 | 실행기 없음, 단계 0개, 미배정 주석 있음; ${reason} |`
      ),
      verdict.report
    );
  });
}

test("skips only the macOS job that was also unassigned on the previous attempt and still fails", async (t) => {
  const { fetch } = fakeApi(t, {
    ...unassignedRoutes(2, [unassignedJob, filesMacosJob]),
    [jobsPath(1)]: {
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
    context({ fetch, runAttempt: "2", summary: devNull })
  );
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.annotations, [
    "::warning title=macOS 미검증::runtime on macos-latest: macOS 미검증(실행 컴퓨터 미배정 2회), 시도 1·2 모두 미배정",
  ]);
  assert.match(
    verdict.report,
    /\| files \/ macos \| cancelled \| success \| 실행 컴퓨터 미배정 \| .*건너뛰지 않음: 직전 시도 1의 결과는 시험 실패/
  );
});

// 이번 시도에 미배정 macOS job이 없으면 직전 시도를 묻지 않는다.
test("asks the previous attempt nothing without an unassigned macOS job", async (t) => {
  const { fetch, calls } = fakeApi(t, {
    [jobsPath(2)]: {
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
    [`${api}${jobsPath(2)}`]
  );
});

// 아래 시험은 모두 시험하려는 조건 하나만 빼고 건너뛰기가 성립하는 기록(시도 1·2 모두 미배정)에서 시작한다. 그리고 실패로 남은
// 행을 단언해 그 조건 때문에 실패했음을 고정한다.
const windowsJob = Object.freeze({
  ...unassignedJob,
  id: 77,
  name: "runtime on windows-latest",
});
/** @type {readonly [string, Record<string, unknown>, ReturnType<typeof failure>[], string][]} */
const laterAttemptFailures = Object.freeze([
  [
    "a macOS test failure",
    {
      [jobsPath(2)]: {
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
    "| runtime on macos-latest | failure | success | 시험 실패 | 실패한 단계: Run tests |",
  ],
  [
    "a macOS job cancelled after it ran",
    {
      [jobsPath(2)]: {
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
    "| runtime on macos-latest | cancelled | success | 취소 | 실행기 있음, 단계 2개, 미배정 주석 없음 |",
  ],
  [
    "a macOS job cancelled while still queued",
    {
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
    "| runtime on macos-latest | cancelled | success | 알 수 없음 | 실행기 없음, 단계 0개, 미배정 주석 없음 |",
  ],
  [
    "unreadable macOS notes",
    { [notesPath(unassignedJob.id)]: { status: 500, body: {} } },
    [failure(unassignedJob.name)],
    "| runtime on macos-latest | cancelled | success | 알 수 없음 | 주석 조회 실패: HTTP 500 |",
  ],
  [
    "an unreadable job list",
    { [jobsPath(2)]: { status: 502, body: {} } },
    [failure(unassignedJob.name)],
    "| runtime on macos-latest | cancelled | success | 알 수 없음 | job 목록 조회 실패: HTTP 502 |",
  ],
  [
    "an unassigned Windows job",
    unassignedTwiceRoutes(2, [windowsJob]),
    [failure(windowsJob.name)],
    `| runtime on windows-latest | cancelled | success | 실행 컴퓨터 미배정 | ${unassignedSigns} |`,
  ],
  [
    "an unassigned macOS job next to a test failure",
    {
      [jobsPath(2)]: {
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
    "| tests / unit | failure | success | 시험 실패 | 실패한 단계: Run tests |",
  ],
]);
for (const [what, routes, failures, row] of laterAttemptFailures) {
  test(`fails a later attempt with ${what}`, async (t) => {
    const { fetch } = fakeApi(t, {
      ...unassignedTwiceRoutes(2, [unassignedJob]),
      ...routes,
    });
    const verdict = await judgeFailures(
      failures,
      [],
      context({ fetch, runAttempt: "2" })
    );
    assert.equal(verdict.ok, false);
    assert.ok(verdict.report.includes(`${row}\n`), verdict.report);
  });
}

test("keeps failing an unassigned macOS job that was expected to be skipped", async (t) => {
  const { fetch } = fakeApi(t, unassignedTwiceRoutes(2, [filesMacosJob]));
  const verdict = await judgeFailures(
    [failure(filesMacosJob.name, "cancelled", "skipped")],
    [],
    context({ fetch, runAttempt: "2" })
  );
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.annotations, []);
  assert.ok(
    verdict.report.includes(
      `| files / macos | cancelled | skipped | 실행 컴퓨터 미배정 | ${unassignedSigns} |\n`
    ),
    verdict.report
  );
});

test("keeps failing when an unknown changes output came with the unassigned macOS job", async (t) => {
  const { fetch } = fakeApi(t, unassignedTwiceRoutes(2, [unassignedJob]));
  const verdict = await judgeFailures(
    [failure(unassignedJob.name)],
    ["unknown files output: 'maybe' (code 'true')"],
    context({ fetch, runAttempt: "2", summary: devNull })
  );
  assert.equal(verdict.ok, false);
  // macOS job 자체는 미검증으로 빠졌다. 실패는 job이 아닌 이유(notes) 하나 때문이다.
  assert.deepEqual(verdict.annotations, [
    unverifiedWarning(unassignedJob.name, 2),
  ]);
  assert.match(verdict.report, /^- unknown files output/m);
  assert.doesNotMatch(
    verdict.report,
    /\| runtime on macos-latest \| cancelled/
  );
});

/** @type {readonly [string, Record<string, unknown>, string][]} */
const unreadableAttempts = Object.freeze([
  [
    "",
    {},
    "| runtime on macos-latest | cancelled | success | 알 수 없음 | job 목록 조회 실패: runAttempt 없음 |",
  ],
  [
    "two",
    unassignedRoutes("two", [unassignedJob]),
    "| runtime on macos-latest | cancelled | success | 알 수 없음 | 시도 NaN의 job 기록 0개 |",
  ],
  // 정수가 아니거나 2보다 작은 시도 번호: 이번 시도와 직전 시도 모두 미배정이어도 건너뛰기 후보로 보지 않는다.
  ["2.5", unassignedTwiceRoutes(2.5, [unassignedJob]), unassignedRow],
  ["0", unassignedTwiceRoutes(0, [unassignedJob]), unassignedRow],
]);
for (const [runAttempt, routes, row] of unreadableAttempts) {
  test(`keeps failing an unassigned macOS job when the attempt is '${runAttempt}'`, async (t) => {
    const { fetch } = fakeApi(t, routes);
    const verdict = await judgeFailures(
      [failure(unassignedJob.name)],
      [],
      context({ fetch, runAttempt })
    );
    assert.equal(verdict.ok, false);
    assert.deepEqual(verdict.annotations, []);
    assert.ok(verdict.report.includes(`${row}\n`), verdict.report);
  });
}

test("passes with no failures and asks nothing", async (t) => {
  const { fetch, calls } = fakeApi(t, {});
  const verdict = await judgeFailures([], [], context({ fetch }));
  assert.deepEqual(verdict, {
    ok: true,
    annotations: [],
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
const runNumber = 975;
const run = (overrides = {}) => ({
  id: Number(runId),
  run_number: runNumber,
  workflow_id: workflowId,
  run_attempt: 1,
  status: "completed",
  conclusion: "failure",
  event: "pull_request",
  head_branch: "fix/x",
  ...overrides,
});
const gateJob = Object.freeze(
  ranJob({
    id: 40,
    name: "ci / test",
    conclusion: "failure",
    steps: [
      { name: "Set up job", conclusion: "success" },
      { name: "Check test results", conclusion: "failure" },
    ],
  })
);
const passedJob = Object.freeze(
  ranJob({
    id: 41,
    name: "tests / unit",
    conclusion: "success",
    steps: [{ name: "Run unit tests", conclusion: "success" }],
  })
);
/**
 * 실행·최근 실행·첫 시도의 job 기록과 그 주석. `notes`는 따로 준비할 주석 응답이고, `recent`에는 모양이 다른 항목도 넣는다.
 * @param {{ runOverrides?: Record<string, unknown>, jobs?: Record<string, unknown>[], recent?: unknown[],
 *   notes?: Record<string, unknown> }} [options]
 */
function retryRoutes({
  runOverrides = {},
  jobs = [unassignedJob, gateJob, passedJob],
  recent = [{ id: Number(runId), run_number: runNumber }],
  notes = {},
} = {}) {
  const current = run(runOverrides);
  return {
    [runPath]: { body: current },
    [recentPath(current.head_branch, current.event)]: {
      body: { total_count: recent.length, workflow_runs: recent },
    },
    [jobsPath(1)]: { body: { total_count: jobs.length, jobs } },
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

/** 같은 workflow·브랜치·이벤트의 다른 실행. */
const otherRun = (offset) => ({
  id: Number(runId) + offset,
  run_number: runNumber + offset,
});

// job 목록은 그 시도의 job이 빠짐없이 한 번씩 왔을 때만 믿는다(재실행 승인의 근거다). 아니면 세 길 모두 실패 쪽으로 닫힌다:
// 판정은 그 실패를 알 수 없음으로, 건너뛰기는 직전 시도를 알 수 없음으로 보고, 재시도는 원인과 함께 실패한다(다시 돌리지 않는다).
// 각 모양은 온전한 목록(`jobs`, passedJob 포함)을 받아 응답 본문과 기대 원인을 준다.
/** @type {readonly [string, (jobs: Record<string, unknown>[]) => { body: Record<string, unknown>, cause: string }][]} */
const incompleteJobLists = Object.freeze([
  [
    "fewer jobs than total_count",
    (jobs) => ({
      body: { total_count: jobs.length + 1, jobs },
      cause: `total_count ${jobs.length + 1}, jobs ${jobs.length}개`,
    }),
  ],
  [
    "jobs that are not an array",
    (jobs) => ({
      body: { total_count: jobs.length, jobs: {} },
      cause: "jobs가 배열이 아님",
    }),
  ],
  [
    "no total_count",
    (jobs) => ({
      body: { jobs },
      cause: `total_count 없음, jobs ${jobs.length}개`,
    }),
  ],
  [
    "a total_count in text",
    (jobs) => ({
      body: { total_count: String(jobs.length), jobs },
      cause: `total_count "${jobs.length}", jobs ${jobs.length}개`,
    }),
  ],
  [
    "the same passed job twice",
    (jobs) => ({
      body: { total_count: jobs.length + 1, jobs: [...jobs, passedJob] },
      cause: "job id가 없거나 겹침",
    }),
  ],
  [
    "a job without an id",
    (jobs) => ({
      body: {
        total_count: jobs.length,
        jobs: jobs.map((job) =>
          job === passedJob ? { ...job, id: undefined } : job
        ),
      },
      cause: "job id가 없거나 겹침",
    }),
  ],
]);
const incompleteList = (cause) =>
  `job 목록 조회 실패: job 목록이 완전하지 않음: ${cause}`;
for (const [what, incomplete] of incompleteJobLists) {
  test(`calls the failures unknown when this attempt's job list has ${what}`, async (t) => {
    const { body, cause } = incomplete([unassignedJob, passedJob]);
    const { fetch } = fakeApi(t, { [jobsPath()]: { body } });
    const rows = await classifyFailures(
      [failure(unassignedJob.name)],
      context({ fetch })
    );
    assert.deepEqual(rows, [
      {
        ...failure(unassignedJob.name),
        kind: "unknown",
        reason: incompleteList(cause),
      },
    ]);
  });

  test(`does not skip an unassigned macOS job when the previous attempt's job list has ${what}`, async (t) => {
    const { body, cause } = incomplete([earlier(unassignedJob), passedJob]);
    const { fetch } = fakeApi(t, {
      ...unassignedRoutes(2, [unassignedJob]),
      [jobsPath(1)]: { body },
    });
    const verdict = await judgeFailures(
      [failure(unassignedJob.name)],
      [],
      context({ fetch, runAttempt: "2", summary: devNull })
    );
    assert.equal(verdict.ok, false);
    assert.deepEqual(verdict.annotations, []);
    assert.ok(
      verdict.report.includes(
        `| runtime on macos-latest | cancelled | success | 실행 컴퓨터 미배정 | ${unassignedSigns}; 건너뛰지 않음: 직전 시도 1의 결과는 알 수 없음(${incompleteList(cause)}) |\n`
      ),
      verdict.report
    );
  });

  test(`does not rerun when the first attempt's job list has ${what}`, async (t) => {
    const { body, cause } = incomplete([unassignedJob, gateJob, passedJob]);
    const { fetch, calls } = fakeApi(t, {
      ...retryRoutes(),
      [jobsPath(1)]: { body },
    });
    await assert.rejects(retryUnassigned(context({ fetch })), {
      name: "Error",
      message: incompleteList(cause),
    });
    assert.deepEqual(reruns(calls), []);
  });
}

test("reruns the failed jobs once when the first attempt failed only on unassigned macOS jobs", async (t) => {
  for (const jobs of [
    [unassignedJob, gateJob, passedJob],
    [unassignedJob, filesMacosJob, gateJob, passedJob],
  ]) {
    const { fetch, calls } = fakeApi(t, retryRoutes({ jobs }));
    const result = await retryUnassigned(context({ fetch }));
    assert.equal(result.retried, true, result.reason);
    const posts = reruns(calls);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].init.method, "POST");
    assert.equal(posts[0].init.headers.authorization, "Bearer token");
  }
});

// 다시 돌릴 수 있는 상태(끝남·시도 1·failure·가장 새 실행)인지는 분류 전과 재실행 요청 직전에 같은 확인으로 두 번 본다.
test("checks the run again right before it asks for the rerun", async (t) => {
  const { fetch, calls } = fakeApi(t, retryRoutes());
  const result = await retryUnassigned(context({ fetch }));
  assert.equal(result.retried, true, result.reason);
  assert.deepEqual(
    calls.map((call) => call.url.slice(api.length)),
    [
      runPath,
      recentPath(),
      jobsPath(1),
      notesPath(unassignedJob.id),
      runPath,
      recentPath(),
      rerunPath,
    ]
  );
});

// 최근 실행 목록의 순서가 아니라 run_number로 가장 새 실행인지 본다.
test("reruns whatever order the recent runs come in", async (t) => {
  const self = { id: Number(runId), run_number: runNumber };
  for (const recent of [
    [otherRun(-1), self],
    [self, otherRun(-1)],
  ]) {
    const { fetch, calls } = fakeApi(t, retryRoutes({ recent }));
    const result = await retryUnassigned(context({ fetch }));
    assert.equal(result.retried, true, result.reason);
    assert.equal(reruns(calls).length, 1);
  }
});

/** @type {readonly [string, Record<string, unknown>, string[]][]} */
const changedBetweenChecks = Object.freeze([
  [
    "a person reran the run",
    {
      [runPath]: [{ body: run() }, { body: run({ run_attempt: 2 }) }],
    },
    [runPath, recentPath(), jobsPath(1), notesPath(unassignedJob.id), runPath],
  ],
  [
    "a newer run started",
    {
      [recentPath()]: [
        {
          body: {
            workflow_runs: [{ id: Number(runId), run_number: runNumber }],
          },
        },
        {
          body: {
            workflow_runs: [
              otherRun(9),
              { id: Number(runId), run_number: runNumber },
            ],
          },
        },
      ],
    },
    [
      runPath,
      recentPath(),
      jobsPath(1),
      notesPath(unassignedJob.id),
      runPath,
      recentPath(),
    ],
  ],
]);
for (const [what, routes, asked] of changedBetweenChecks) {
  test(`does not rerun when ${what} between the two checks`, async (t) => {
    const { fetch, calls } = fakeApi(t, { ...retryRoutes(), ...routes });
    const result = await retryUnassigned(context({ fetch }));
    assert.equal(result.retried, false);
    assert.match(result.reason, /^확인 사이에 상태가 바뀜: /);
    assert.deepEqual(
      calls.map((call) => call.url.slice(api.length)),
      asked
    );
  });
}

/** @type {readonly [string, Parameters<typeof retryRoutes>[0], RegExp][]} */
const noRetry = Object.freeze([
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
    { recent: [otherRun(9), { id: Number(runId), run_number: runNumber }] },
    /더 새 실행 1개/,
  ],
  [
    "a newer run listed after this one",
    { recent: [{ id: Number(runId), run_number: runNumber }, otherRun(9)] },
    /더 새 실행 1개/,
  ],
  [
    "a recent run without a run number",
    { recent: [{ id: Number(runId), run_number: runNumber }, { id: 1 }] },
    /run_number/,
  ],
  [
    "a run missing from the recent runs",
    { recent: [otherRun(-9)] },
    /최근 실행 20개에 이 실행이 없음/,
  ],
]);
for (const [what, routes, reason] of noRetry) {
  test(`does not rerun for ${what}`, async (t) => {
    const { fetch, calls } = fakeApi(t, retryRoutes(routes));
    const result = await retryUnassigned(context({ fetch }));
    assert.equal(result.retried, false);
    assert.match(result.reason, reason);
    assert.deepEqual(reruns(calls), []);
  });
}

test("asks nothing beyond the run itself for a later attempt", async (t) => {
  const { fetch, calls } = fakeApi(
    t,
    retryRoutes({ runOverrides: { run_attempt: 2 } })
  );
  await retryUnassigned(context({ fetch }));
  assert.deepEqual(
    calls.map((call) => call.url),
    [`${api}${runPath}`]
  );
});

/** @type {readonly [string, string, string][]} */
const brokenLookups = Object.freeze([
  ["the run", runPath, "실행 조회 실패: HTTP 500"],
  ["the recent runs", recentPath(), "최근 실행 조회 실패: HTTP 500"],
  ["the job list", jobsPath(1), "job 목록 조회 실패: HTTP 500"],
  ["the rerun request", rerunPath, "재실행 요청 실패: HTTP 500"],
]);
for (const [what, broken, error] of brokenLookups) {
  test(`fails with the cause when ${what} cannot be read or sent`, async (t) => {
    const { fetch, calls } = fakeApi(t, {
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

// 실행 응답의 모양이 다르면(가장 새 실행을 견줄 run_number나 이 실행의 id를 읽지 못함) 거절이 아니라 조회 실패다.
/** @type {readonly [string, Record<string, unknown>, unknown[]][]} */
const malformedRuns = Object.freeze([
  [
    "no run_number",
    { run_number: undefined },
    [{ id: Number(runId), run_number: runNumber }],
  ],
  [
    "a run_number '975'",
    { run_number: "975" },
    [{ id: Number(runId), run_number: runNumber }],
  ],
  ["no id", { id: undefined }, [{ run_number: runNumber }]],
]);
for (const [what, runOverrides, recent] of malformedRuns) {
  test(`fails without rerunning when the run has ${what}`, async (t) => {
    const { fetch, calls } = fakeApi(t, retryRoutes({ runOverrides, recent }));
    await assert.rejects(retryUnassigned(context({ fetch })), {
      name: "Error",
      message: "실행 조회 실패: 예상과 다른 응답",
    });
    assert.deepEqual(reruns(calls), []);
  });
}

// 시도 1의 job 목록에 시도 번호가 없거나 다른 job이 있으면 그 job을 거르지 않고 거절한다(빠진 실패를 보지 못한 채 다시 돌리지 않게).
test("does not rerun when a job in the first attempt's list has no attempt number", async (t) => {
  const unit = ranJob({ id: 3, name: "tests / unit", conclusion: "failure" });
  delete unit.run_attempt;
  const { fetch, calls } = fakeApi(
    t,
    retryRoutes({ jobs: [unassignedJob, gateJob, passedJob, unit] })
  );
  const result = await retryUnassigned(context({ fetch }));
  assert.equal(result.retried, false);
  assert.match(result.reason, /^시도 1의 job 목록 모양이 다름: tests \/ unit/);
  assert.deepEqual(reruns(calls), []);
});

test("fails without a token or run, and asks nothing", async (t) => {
  const { fetch, calls } = fakeApi(t, {});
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

// ---- 미배정은 실제로 본 기록 모양과 정확히 같을 때만이다(#321 리뷰 S1) ----

/** 실제 미배정 기록(`unassignedJob`)에서 열쇠 하나(`key`)를 뺀 기록. */
const unassignedWithout = (key) =>
  Object.fromEntries(
    Object.entries(unassignedJob).filter(([each]) => each !== key)
  );
// 실제 미배정 기록과 한 곳만 다른 모양. 값이 없거나 모양이 다르면 "실행기 없음·단계 0개·미배정 주석"의 증거가 아니다.
/** @type {readonly [string, Record<string, unknown>, unknown[]][]} */
const notQuiteUnassigned = Object.freeze([
  ["no runner_id", unassignedWithout("runner_id"), [unassignedNote]],
  ["runner_id -1", { ...unassignedJob, runner_id: -1 }, [unassignedNote]],
  ["runner_id null", { ...unassignedJob, runner_id: null }, [unassignedNote]],
  ["runner_id '0'", { ...unassignedJob, runner_id: "0" }, [unassignedNote]],
  ["no steps", unassignedWithout("steps"), [unassignedNote]],
  ["steps {}", { ...unassignedJob, steps: {} }, [unassignedNote]],
  ["steps ''", { ...unassignedJob, steps: "" }, [unassignedNote]],
  [
    "a part of the not-acquired message",
    unassignedJob,
    [
      {
        annotation_level: "failure",
        message: "The job was not acquired by Runner",
      },
    ],
  ],
  [
    "more than the not-acquired message",
    unassignedJob,
    [{ ...unassignedNote, message: `${unassignedNote.message}. Retrying.` }],
  ],
  [
    "the not-acquired message at the warning level",
    unassignedJob,
    [{ ...unassignedNote, annotation_level: "warning" }],
  ],
  [
    "a note without a message",
    unassignedJob,
    [unassignedNote, { annotation_level: "notice" }],
  ],
]);
for (const [what, job, notes] of notQuiteUnassigned) {
  test(`calls a cancelled job with ${what} unknown, and neither skips nor reruns it`, async (t) => {
    const id = /** @type {number} */ (job.id);
    const [row] = await classifyFailures(
      [failure(unassignedJob.name)],
      context({ fetch: fakeApi(t, unassignedRoutes(1, [job], notes)).fetch })
    );
    assert.equal(row?.kind, "unknown", row?.reason);

    // 이번 시도가 이 모양이고 직전 시도는 실제 미배정이어도, 그 반대여도 건너뛰지 않는다.
    for (const routes of [
      {
        ...unassignedRoutes(1, [earlier(unassignedJob)]),
        ...unassignedRoutes(2, [job], notes),
      },
      {
        ...unassignedRoutes(1, [{ ...job, id: id + 1_000_000 }], notes),
        ...unassignedRoutes(2, [unassignedJob]),
      },
    ]) {
      const verdict = await judgeFailures(
        [failure(unassignedJob.name)],
        [],
        context({ fetch: fakeApi(t, routes).fetch, runAttempt: "2" })
      );
      assert.equal(verdict.ok, false, verdict.report);
      assert.deepEqual(verdict.annotations, []);
    }

    const { fetch, calls } = fakeApi(
      t,
      retryRoutes({
        jobs: [job, gateJob, passedJob],
        notes: { [notesPath(id)]: { body: notes } },
      })
    );
    const result = await retryUnassigned(context({ fetch }));
    assert.equal(result.retried, false);
    assert.match(
      result.reason,
      /다른 실패: runtime on macos-latest\(알 수 없음/
    );
    assert.deepEqual(reruns(calls), []);
  });
}

// 실행기를 받아 돈 job(시험 실패·돈 뒤 취소)도 실행기 번호가 양의 정수이고 단계가 배열일 때만 그렇게 부른다.
/** @type {readonly [string, Record<string, unknown>, string][]} */
const notQuiteRan = Object.freeze([
  [
    "a test failure with a runner id '1000008047'",
    ranJob({
      id: 3,
      name: "tests / unit",
      conclusion: "failure",
      runner_id: "1000008047",
    }),
    "failure",
  ],
  [
    "a cancel after it ran with a runner id 1.5",
    ranJob({
      id: 9,
      name: "tests / server",
      conclusion: "cancelled",
      runner_id: 1.5,
    }),
    "cancelled",
  ],
  [
    "a cancel after it ran with steps {}",
    ranJob({
      id: 9,
      name: "tests / server",
      conclusion: "cancelled",
      steps: {},
    }),
    "cancelled",
  ],
]);
for (const [what, job, result] of notQuiteRan) {
  test(`calls ${what} unknown`, async (t) => {
    const { fetch } = fakeApi(t, {
      [jobsPath()]: { body: { total_count: 1, jobs: [job] } },
      [notesPath(9)]: { body: [] },
    });
    const [row] = await classifyFailures(
      [failure(/** @type {string} */ (job.name), result)],
      context({ fetch })
    );
    assert.equal(row?.kind, "unknown", row?.reason);
    assert.match(row.reason, /^job 기록 모양이 다름/);
  });
}
