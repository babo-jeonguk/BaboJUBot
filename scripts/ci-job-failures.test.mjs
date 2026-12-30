import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { devNull } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  LookupFailure,
  RetryFailure,
  annotationLines,
  causeText,
  classifyFailures,
  gateLog,
  gateOutput,
  judgeFailures,
  recentRunCount,
  refusalText,
  renderReport,
  retryError,
  retryNotice,
  retryUnassigned,
} from "./ci-job-failures.mjs";
import { ownedTest } from "@babojubot/process/owned-test";

/** @import { GateNote, Lookup, LookupFailureDetail, Refusal, RetryFailureDetail } from "./ci-job-failures.mjs" */
/** @import { Row, RowCause, Unverified, Unwritten } from "./ci-job-failures.mjs" */

const apiUrl = "https://api.github.test";
const repository = "owner/repo";
const runId = "43910774802";
const context = (overrides = {}) => ({
  apiUrl,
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

// 준비하지 않은 주소는 404로 답하되 기록해 시험이 끝날 때 실패시킨다: 실패를 기대하는 시험이 준비 누락 때문에 통과하지 않게 한다.
// 소유자의 정리 단계로 보아, 본문의 단언이 실패해도 준비하지 않은 요청이 함께 드러난다.
/** @param {import("@babojubot/process/test-cleanup").TieredOwner} owner */
function ownedApi(owner, routes) {
  const api = fakeRoutes(routes);
  owner.own(async () => assertAllRouted(api), "the requests with no route");
  return api;
}

function fakeRoutes(routes) {
  const calls = [];
  /** @type {string[]} */
  const unrouted = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const requested = String(url).slice(apiUrl.length);
    if (!Object.hasOwn(routes, requested)) {
      unrouted.push(requested);
      return new Response("{}", { status: 404 });
    }
    const answers = [routes[requested]].flat();
    const nth = calls.filter((call) => call.url === String(url)).length;
    const route = answers[Math.min(nth, answers.length) - 1];
    if (route instanceof Error) throw route;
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
  return { fetch, calls, unrouted };
}

/** 가짜 API가 받은 호출. `signal`은 제품이 만든 AbortSignal인지만 보고 뺀다(비교할 값이 없다). 나머지 칸은 모두 남긴다. */
const sent = (calls) =>
  calls.map(({ url, init: { signal, ...init } }) => {
    assert.ok(signal instanceof AbortSignal, url);
    return { url, init };
  });
const githubHeaders = {
  accept: "application/vnd.github+json",
  authorization: "Bearer token",
  "x-github-api-version": "2022-11-28",
};
/** 저장소 API `path`에 보낸 호출의 기대값. */
const asked = (route, method = "GET") => ({
  url: `${apiUrl}${route}`,
  init: { method, headers: githubHeaders },
});

/** @param {{ unrouted: string[] }} api */
const assertAllRouted = ({ unrouted }) =>
  assert.deepEqual(unrouted, [], "준비하지 않은 요청");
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
/** @type {(runner: "none" | "present", steps: number, notAcquiredNote: boolean) => RowCause} */
const signs = (runner, steps, notAcquiredNote) => ({
  code: "SIGNS",
  runner,
  steps,
  notAcquiredNote,
});
const unassignedSigns = signs("none", 0, true);
/** @type {(each: { name: string, result: string, expected: string }, kind: Row["kind"], cause: RowCause) => Row} */
const rowOf = (each, kind, cause) => ({ ...each, kind, cause });
/** @type {(detail: LookupFailureDetail) => RowCause} */
const unread = (detail) => ({
  code: "JOB_LIST_UNREAD",
  failure: new LookupFailure(detail),
});
/** @param {number} status */
const httpFailure = (status) =>
  new LookupFailure({ code: "HTTP_STATUS", status });
/** @type {(row: Row, earlier: Row | undefined, attempt?: number) => Row} */
const notSkipped = (row, earlier, attempt = 1) => ({
  ...row,
  previous: { attempt, row: earlier },
});
/**
 * 판정 전체: 보고서·annotation은 같은 값의 렌더다.
 * @param {{ ok: boolean, failing?: Row[], unverified?: Unverified[], unwritten?: Unwritten }} verdict
 * @param {GateNote[]} [notes]
 */
const verdictOf = (
  { ok, failing = [], unverified = [], unwritten },
  notes = []
) => ({
  ok,
  report: renderReport(failing, notes, unverified),
  annotations: annotationLines({ unverified, unwritten }),
  failing,
  unverified,
  unwritten,
});

ownedTest(
  "calls a cancelled job with no runner, no steps and the not-acquired note unassigned",
  "quick",
  async (owner) => {
    const { fetch } = ownedApi(owner, {
      [jobsPath()]: { body: { total_count: 1, jobs: [unassignedJob] } },
      [notesPath(unassignedJob.id)]: { body: [unassignedNote, capacityNote] },
    });
    const each = failure("runtime on macos-latest");
    assert.deepEqual(await classifyFailures([each], context({ fetch })), [
      rowOf(each, "unassigned", unassignedSigns),
    ]);
  }
);

/** @type {[string, Job, Note[], RowCause][]} */
const notUnassigned = [
  [
    "a runner",
    { ...unassignedJob, runner_id: 7 },
    [unassignedNote],
    signs("present", 0, true),
  ],
  [
    "a step",
    {
      ...unassignedJob,
      steps: [{ name: "Set up job", conclusion: "success" }],
    },
    [unassignedNote],
    signs("none", 1, true),
  ],
  [
    "no not-acquired note",
    unassignedJob,
    [capacityNote],
    signs("none", 0, false),
  ],
];
for (const [what, job, notes, cause] of notUnassigned) {
  ownedTest(
    `calls a cancelled job with ${what} unknown, not unassigned`,
    "quick",
    async (owner) => {
      const { fetch } = ownedApi(owner, {
        [jobsPath()]: { body: { total_count: 1, jobs: [job] } },
        [notesPath(job.id)]: { body: notes },
      });
      const each = failure(job.name);
      assert.deepEqual(await classifyFailures([each], context({ fetch })), [
        rowOf(each, "unknown", cause),
      ]);
    }
  );
}

ownedTest(
  "calls a job cancelled after it ran cancelled",
  "quick",
  async (owner) => {
    const job = ranJob({
      id: 9,
      name: "tests / server",
      conclusion: "cancelled",
      steps: [
        { name: "Set up job", conclusion: "success" },
        { name: "Run server tests", conclusion: "cancelled" },
      ],
    });
    const { fetch } = ownedApi(owner, {
      [jobsPath()]: { body: { total_count: 1, jobs: [job] } },
      [notesPath(9)]: {
        body: [
          {
            annotation_level: "failure",
            message: "The operation was canceled.",
          },
        ],
      },
    });
    const each = failure(job.name);
    assert.deepEqual(await classifyFailures([each], context({ fetch })), [
      rowOf(each, "cancelled", signs("present", 2, false)),
    ]);
  }
);

ownedTest(
  "calls a job whose step failed a test failure and names the step",
  "quick",
  async (owner) => {
    const job = ranJob({ id: 3, name: "tests / unit", conclusion: "failure" });
    const { fetch, calls } = ownedApi(owner, {
      [jobsPath()]: { body: { total_count: 1, jobs: [job] } },
    });
    const each = failure(job.name, "failure");
    assert.deepEqual(await classifyFailures([each], context({ fetch })), [
      rowOf(each, "test", { code: "FAILED_STEPS", steps: ["Run tests"] }),
    ]);
    // 시험 실패는 주석을 읽지 않는다.
    assert.deepEqual(sent(calls), [asked(jobsPath())]);
  }
);

ownedTest(
  "calls a cancelled job unknown when its notes cannot be read",
  "quick",
  async (owner) => {
    const { fetch } = ownedApi(owner, {
      [jobsPath()]: { body: { total_count: 1, jobs: [unassignedJob] } },
      [notesPath(unassignedJob.id)]: { status: 500, body: {} },
    });
    const each = failure(unassignedJob.name);
    assert.deepEqual(await classifyFailures([each], context({ fetch })), [
      rowOf(each, "unknown", {
        code: "NOTES_UNREAD",
        failure: httpFailure(500),
      }),
    ]);
  }
);

ownedTest(
  "calls every failure unknown when the job list cannot be read",
  "quick",
  async (owner) => {
    const offline = new TypeError("fetch failed");
    /** @type {[typeof globalThis.fetch, unknown][]} */
    const unreadable = [
      [ownedApi(owner, { [jobsPath()]: offline }).fetch, offline],
      [
        ownedApi(owner, { [jobsPath()]: { status: 403, body: {} } }).fetch,
        httpFailure(403),
      ],
    ];
    for (const [fetch, cause] of unreadable) {
      const failures = [
        failure("tests / unit", "failure"),
        failure(unassignedJob.name),
      ];
      assert.deepEqual(
        await classifyFailures(failures, context({ fetch })),
        failures.map((each) =>
          rowOf(each, "unknown", { code: "JOB_LIST_UNREAD", failure: cause })
        )
      );
    }
  }
);

ownedTest(
  "calls every failure unknown without a token or run, and asks nothing",
  "quick",
  async (owner) => {
    const { fetch, calls } = ownedApi(owner, {});
    const each = failure(unassignedJob.name);
    assert.deepEqual(
      await classifyFailures(
        [each],
        context({ fetch, token: "", runId: undefined })
      ),
      [rowOf(each, "unknown", unread({ code: "MISSING_INPUT", key: "runId" }))]
    );
    assert.equal(calls.length, 0);
  }
);

ownedTest(
  "refuses a job list longer than one page and does not follow the next page",
  "quick",
  async (owner) => {
    const filler = Array.from({ length: 99 }, (_, i) =>
      ranJob({ id: 1000 + i, name: `other ${i}`, conclusion: "success" })
    );
    const body = { total_count: 101, jobs: [...filler, unassignedJob] };
    const { fetch, calls } = ownedApi(owner, {
      [jobsPath()]: {
        body,
        link: `<${apiUrl}${jobsPath()}&page=2>; rel="next"`,
      },
    });
    const each = failure(unassignedJob.name);
    assert.deepEqual(await classifyFailures([each], context({ fetch })), [
      rowOf(
        each,
        "unknown",
        unread({
          code: "JOB_LIST_INCOMPLETE",
          why: "COUNT_MISMATCH",
          totalCount: body.total_count,
          count: body.jobs.length,
        })
      ),
    ]);
    assert.deepEqual(sent(calls), [asked(jobsPath())]);
  }
);

// 실패한 job만 다시 돌린 2번째 시도: 목록에 1번째 시도의 같은 이름 job이 섞여 있다.
ownedTest(
  "reads only the current attempt and ignores the same job from an earlier attempt",
  "quick",
  async (owner) => {
    const earlier = { ...unassignedJob, id: 1 };
    const current = ranJob({
      id: 2,
      name: unassignedJob.name,
      run_attempt: 2,
      conclusion: "failure",
    });
    const { fetch, calls } = ownedApi(owner, {
      [jobsPath(2)]: { body: { total_count: 2, jobs: [earlier, current] } },
    });
    const each = failure(unassignedJob.name, "failure");
    assert.deepEqual(
      await classifyFailures([each], context({ fetch, runAttempt: "2" })),
      [rowOf(each, "test", { code: "FAILED_STEPS", steps: ["Run tests"] })]
    );
    assert.deepEqual(sent(calls), [asked(jobsPath(2))]);
  }
);

ownedTest(
  "calls a failure unknown when the current attempt has no record of the job",
  "quick",
  async (owner) => {
    const { fetch } = ownedApi(owner, {
      [jobsPath(2)]: { body: { total_count: 1, jobs: [unassignedJob] } },
    });
    const each = failure(unassignedJob.name);
    assert.deepEqual(
      await classifyFailures([each], context({ fetch, runAttempt: "2" })),
      [
        rowOf(each, "unknown", {
          code: "JOB_RECORD_COUNT",
          attempt: 2,
          count: 0,
        }),
      ]
    );
  }
);

ownedTest(
  "classifies an unassigned job and a test failure in the same run separately",
  "quick",
  async (owner) => {
    const unit = ranJob({ id: 3, name: "tests / unit", conclusion: "failure" });
    const { fetch } = ownedApi(owner, {
      [jobsPath()]: { body: { total_count: 2, jobs: [unit, unassignedJob] } },
      [notesPath(unassignedJob.id)]: { body: [unassignedNote] },
    });
    const unitFailure = failure("tests / unit", "failure");
    const macosFailure = failure(unassignedJob.name);
    assert.deepEqual(
      await classifyFailures([unitFailure, macosFailure], context({ fetch })),
      [
        rowOf(unitFailure, "test", {
          code: "FAILED_STEPS",
          steps: ["Run tests"],
        }),
        rowOf(macosFailure, "unassigned", unassignedSigns),
      ]
    );
  }
);

// 대기 중에 사람이나 concurrency가 취소한 job은 실행기·단계·주석이 모두 없다.
ownedTest(
  "calls a job cancelled while still queued unknown",
  "quick",
  async (owner) => {
    const { fetch } = ownedApi(owner, {
      [jobsPath()]: { body: { total_count: 1, jobs: [unassignedJob] } },
      [notesPath(unassignedJob.id)]: { body: [] },
    });
    const each = failure(unassignedJob.name);
    assert.deepEqual(await classifyFailures([each], context({ fetch })), [
      rowOf(each, "unknown", signs("none", 0, false)),
    ]);
  }
);

// 전체 시한은 응답하지 않는 조회가 시작된 뒤에 지나게 한다. 조회마다의 시한(10초)이 아니라 전체 시한이 그 조회를 끊었다는 것은
// 실패 이유에 담긴 시한의 이유로 본다(걸린 시간을 재지 않는다, docs/agents/CODING_STANDARDS.md#time).
ownedTest(
  "gives up within the overall lookup deadline and calls the rest unknown",
  "quick",
  async (owner) => {
    const overall = new AbortController();
    const expired = new Error("전체 조회 시한이 지났다");
    const { fetch } = ownedApi(owner, {
      [jobsPath()]: { body: { total_count: 1, jobs: [unassignedJob] } },
      [notesPath(unassignedJob.id)]: "hang",
    });
    const hangingThenDeadline = (url, init) => {
      const response = fetch(url, init);
      if (String(url).includes("/annotations")) overall.abort(expired);
      return response;
    };
    const each = failure(unassignedJob.name);
    const rows = await classifyFailures(
      [each],
      context({ fetch: hangingThenDeadline, deadline: overall.signal })
    );
    assert.deepEqual(rows, [
      rowOf(each, "unknown", { code: "NOTES_UNREAD", failure: expired }),
    ]);
    assert.ok(rows[0]?.cause.code === "NOTES_UNREAD");
    assert.equal(rows[0].cause.failure, expired);
  }
);

ownedTest(
  "calls an unassigned job unassigned when the gate input says abandoned",
  "quick",
  async (owner) => {
    const job = { ...unassignedJob, id: 134219118748, name: "files / macos" };
    const { fetch } = ownedApi(owner, {
      [jobsPath()]: { body: { total_count: 1, jobs: [job] } },
      [notesPath(job.id)]: { body: [unassignedNote, capacityNote] },
    });
    const each = failure(job.name, "abandoned");
    assert.deepEqual(await classifyFailures([each], context({ fetch })), [
      rowOf(each, "unassigned", unassignedSigns),
    ]);
  }
);

const filesMacosJob = Object.freeze({
  ...unassignedJob,
  id: 134219118748,
  name: "files / macos",
});
/**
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
const earlierJob = (job) => ({ ...job, id: job.id + 1_000_000 });
const unassignedTwiceRoutes = (attempt, jobs) => ({
  ...unassignedRoutes(attempt - 1, jobs.map(earlierJob)),
  ...unassignedRoutes(attempt, jobs),
});
const macosRow = rowOf(
  failure(unassignedJob.name),
  "unassigned",
  unassignedSigns
);
// 두 시도 모두 미배정인 job. 직전 시도의 결과는 그 시도의 job 기록(cancelled)에서 온다.
/** @type {(row: Row, attempt: number) => Unverified} */
const unverifiedOf = (row, attempt) => ({
  name: row.name,
  attempt,
  row,
  previous: rowOf(failure(row.name), "unassigned", unassignedSigns),
});
/**
 * 판정이 job summary를 쓰다 받는 것과 같은 Node 오류를 시험이 같은 쓰기로 직접 일으켜 얻는다.
 * @param {string} file
 */
function writeFailure(file) {
  /** @type {unknown} */
  let thrown;
  assert.throws(
    () => appendFileSync(file, ""),
    (error) => {
      thrown = error;
      return error instanceof Error;
    }
  );
  return thrown;
}

ownedTest(
  "fails an unassigned macOS job on the first attempt so that the retry can run",
  "quick",
  async (owner) => {
    // 시도 번호만 빼고 건너뛰기가 성립하는 기록이다(시도 0도 미배정).
    const { fetch } = ownedApi(
      owner,
      unassignedTwiceRoutes(1, [unassignedJob])
    );
    const verdict = await judgeFailures(
      [failure(unassignedJob.name)],
      [],
      context({ fetch })
    );
    assert.deepEqual(verdict, verdictOf({ ok: false, failing: [macosRow] }));
  }
);

ownedTest(
  "passes and marks unverified the macOS jobs unassigned on both the previous and this attempt",
  "quick",
  async (owner) => {
    const { fetch } = ownedApi(
      owner,
      unassignedTwiceRoutes(2, [unassignedJob, filesMacosJob])
    );
    const filesFailure = failure(filesMacosJob.name, "abandoned");
    const verdict = await judgeFailures(
      [failure(unassignedJob.name), filesFailure],
      [],
      context({ fetch, runAttempt: "2", summary: devNull })
    );
    assert.deepEqual(
      verdict,
      verdictOf({
        ok: true,
        unverified: [
          unverifiedOf(macosRow, 2),
          unverifiedOf(rowOf(filesFailure, "unassigned", unassignedSigns), 2),
        ],
      })
    );
  }
);

ownedTest(
  "looks only at the attempt right before this one",
  "quick",
  async (owner) => {
    const { fetch, calls } = ownedApi(
      owner,
      unassignedTwiceRoutes(3, [unassignedJob])
    );
    const verdict = await judgeFailures(
      [failure(unassignedJob.name)],
      [],
      context({ fetch, runAttempt: "3", summary: devNull })
    );
    assert.deepEqual(
      verdict,
      verdictOf({ ok: true, unverified: [unverifiedOf(macosRow, 3)] })
    );
    assert.deepEqual(sent(calls), [
      asked(jobsPath(3)),
      asked(notesPath(unassignedJob.id)),
      asked(jobsPath(2)),
      asked(notesPath(earlierJob(unassignedJob).id)),
    ]);
  }
);

ownedTest(
  "writes the unverified table to the job summary and passes",
  "quick",
  async (owner) => {
    const dir = await owner.within(
      owner.make("ci-gate-summary-"),
      "SCRIPT_TEST_FOLDER"
    );
    const summary = path.join(dir, "summary.md");
    const { fetch } = ownedApi(
      owner,
      unassignedTwiceRoutes(2, [unassignedJob])
    );
    const verdict = await judgeFailures(
      [failure(unassignedJob.name)],
      [],
      context({ fetch, runAttempt: "2", summary })
    );
    assert.deepEqual(
      verdict,
      verdictOf({ ok: true, unverified: [unverifiedOf(macosRow, 2)] })
    );
    assert.equal(readFileSync(summary, "utf8"), verdict.report);
  }
);

ownedTest(
  "fails with the cause when it skips an unassigned macOS job but cannot write the job summary",
  "quick",
  async (owner) => {
    const dir = await owner.within(
      owner.make("ci-gate-summary-"),
      "SCRIPT_TEST_FOLDER"
    );
    const missing = path.join(dir, "missing", "summary.md");
    /** @type {[string | undefined, Unwritten][]} */
    const unwritable = [
      [missing, { code: "SUMMARY_WRITE_FAILED", cause: writeFailure(missing) }],
      [undefined, { code: "SUMMARY_PATH_MISSING" }],
    ];
    for (const [summary, unwritten] of unwritable) {
      const { fetch } = ownedApi(
        owner,
        unassignedTwiceRoutes(2, [unassignedJob])
      );
      const verdict = await judgeFailures(
        [failure(unassignedJob.name)],
        [],
        context({ fetch, runAttempt: "2", summary })
      );
      assert.deepEqual(
        verdict,
        verdictOf({
          ok: false,
          unverified: [unverifiedOf(macosRow, 2)],
          unwritten,
        }),
        String(summary)
      );
    }
  }
);

// 경로가 없으면(로컬 실행) 아무것도 남기지 않는다.
ownedTest(
  "keeps the verdict when it skips nothing and cannot write the job summary",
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
    const { fetch } = ownedApi(owner, {});
    assert.deepEqual(
      await judgeFailures([], [], context({ fetch, summary })),
      verdictOf({ ok: true, unwritten })
    );
    /** @type {GateNote[]} */
    const notes = [{ code: "CODE_OUTPUT_UNKNOWN", value: "maybe" }];
    assert.deepEqual(
      await judgeFailures([], notes, context({ fetch, summary })),
      verdictOf({ ok: false, unwritten }, notes)
    );
    assert.deepEqual(
      await judgeFailures([], [], context({ fetch })),
      verdictOf({ ok: true })
    );
  }
);

/** @type {readonly [string, Record<string, unknown>, Row][]} */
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
    rowOf(failure(unassignedJob.name, "failure"), "test", {
      code: "FAILED_STEPS",
      steps: ["Run tests"],
    }),
  ],
  [
    "a cancel while still queued on the previous attempt",
    {
      ...unassignedRoutes(2, [unassignedJob]),
      [jobsPath(1)]: {
        body: { total_count: 1, jobs: [earlierJob(unassignedJob)] },
      },
      [notesPath(earlierJob(unassignedJob).id)]: { body: [] },
    },
    rowOf(failure(unassignedJob.name), "unknown", signs("none", 0, false)),
  ],
  [
    "an unreadable previous job list",
    {
      ...unassignedRoutes(2, [unassignedJob]),
      [jobsPath(1)]: { status: 502, body: {} },
    },
    rowOf(failure(unassignedJob.name, ""), "unknown", {
      code: "JOB_LIST_UNREAD",
      failure: httpFailure(502),
    }),
  ],
  [
    "unreadable previous notes",
    {
      ...unassignedRoutes(2, [unassignedJob]),
      [jobsPath(1)]: {
        body: { total_count: 1, jobs: [earlierJob(unassignedJob)] },
      },
      [notesPath(earlierJob(unassignedJob).id)]: { status: 500, body: {} },
    },
    rowOf(failure(unassignedJob.name), "unknown", {
      code: "NOTES_UNREAD",
      failure: httpFailure(500),
    }),
  ],
  [
    "no record of the job on the previous attempt",
    {
      ...unassignedRoutes(2, [unassignedJob]),
      [jobsPath(1)]: { body: { total_count: 0, jobs: [] } },
    },
    rowOf(failure(unassignedJob.name, ""), "unknown", {
      code: "JOB_RECORD_COUNT",
      attempt: 1,
      count: 0,
    }),
  ],
]);
for (const [what, routes, previous] of previousNotUnassigned) {
  ownedTest(
    `fails an unassigned macOS job after ${what}`,
    "quick",
    async (owner) => {
      const { fetch } = ownedApi(owner, routes);
      const verdict = await judgeFailures(
        [failure(unassignedJob.name)],
        [],
        context({ fetch, runAttempt: "2" })
      );
      assert.deepEqual(
        verdict,
        verdictOf({ ok: false, failing: [notSkipped(macosRow, previous)] })
      );
    }
  );
}

ownedTest(
  "skips only the macOS job that was also unassigned on the previous attempt and still fails",
  "quick",
  async (owner) => {
    const { fetch } = ownedApi(owner, {
      ...unassignedRoutes(2, [unassignedJob, filesMacosJob]),
      [jobsPath(1)]: {
        body: {
          total_count: 2,
          jobs: [
            earlierJob(unassignedJob),
            ranJob({ id: 32, name: filesMacosJob.name, conclusion: "failure" }),
          ],
        },
      },
      [notesPath(earlierJob(unassignedJob).id)]: { body: [unassignedNote] },
    });
    const filesFailure = failure(filesMacosJob.name);
    const verdict = await judgeFailures(
      [failure(unassignedJob.name), filesFailure],
      [],
      context({ fetch, runAttempt: "2", summary: devNull })
    );
    assert.deepEqual(
      verdict,
      verdictOf({
        ok: false,
        failing: [
          notSkipped(
            rowOf(filesFailure, "unassigned", unassignedSigns),
            rowOf(failure(filesMacosJob.name, "failure"), "test", {
              code: "FAILED_STEPS",
              steps: ["Run tests"],
            })
          ),
        ],
        unverified: [unverifiedOf(macosRow, 2)],
      })
    );
  }
);

ownedTest(
  "asks the previous attempt nothing without an unassigned macOS job",
  "quick",
  async (owner) => {
    const { fetch, calls } = ownedApi(owner, {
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
    assert.deepEqual(sent(calls), [asked(jobsPath(2))]);
  }
);

// 아래 시험은 모두 시험하려는 조건 하나만 빼고 건너뛰기가 성립하는 기록(시도 1·2 모두 미배정)에서 시작한다.
const windowsJob = Object.freeze({
  ...unassignedJob,
  id: 77,
  name: "runtime on windows-latest",
});
/** @type {readonly [string, Record<string, unknown>, ReturnType<typeof failure>[], Parameters<typeof verdictOf>[0]][]} */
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
    {
      ok: false,
      failing: [
        rowOf(failure(unassignedJob.name, "failure"), "test", {
          code: "FAILED_STEPS",
          steps: ["Run tests"],
        }),
      ],
    },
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
    {
      ok: false,
      failing: [
        rowOf(
          failure(unassignedJob.name),
          "cancelled",
          signs("present", 2, false)
        ),
      ],
    },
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
    {
      ok: false,
      failing: [
        rowOf(failure(unassignedJob.name), "unknown", signs("none", 0, false)),
      ],
    },
  ],
  [
    "unreadable macOS notes",
    { [notesPath(unassignedJob.id)]: { status: 500, body: {} } },
    [failure(unassignedJob.name)],
    {
      ok: false,
      failing: [
        rowOf(failure(unassignedJob.name), "unknown", {
          code: "NOTES_UNREAD",
          failure: httpFailure(500),
        }),
      ],
    },
  ],
  [
    "an unreadable job list",
    { [jobsPath(2)]: { status: 502, body: {} } },
    [failure(unassignedJob.name)],
    {
      ok: false,
      failing: [
        rowOf(failure(unassignedJob.name), "unknown", {
          code: "JOB_LIST_UNREAD",
          failure: httpFailure(502),
        }),
      ],
    },
  ],
  [
    "an unassigned Windows job",
    unassignedTwiceRoutes(2, [windowsJob]),
    [failure(windowsJob.name)],
    {
      ok: false,
      failing: [rowOf(failure(windowsJob.name), "unassigned", unassignedSigns)],
    },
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
    {
      ok: false,
      failing: [
        rowOf(failure("tests / unit", "failure"), "test", {
          code: "FAILED_STEPS",
          steps: ["Run tests"],
        }),
      ],
      unverified: [unverifiedOf(macosRow, 2)],
      unwritten: { code: "SUMMARY_PATH_MISSING" },
    },
  ],
]);
for (const [what, routes, failures, expected] of laterAttemptFailures) {
  ownedTest(`fails a later attempt with ${what}`, "quick", async (owner) => {
    const { fetch } = ownedApi(owner, {
      ...unassignedTwiceRoutes(2, [unassignedJob]),
      ...routes,
    });
    const verdict = await judgeFailures(
      failures,
      [],
      context({ fetch, runAttempt: "2" })
    );
    assert.deepEqual(verdict, verdictOf(expected));
  });
}

ownedTest(
  "keeps failing an unassigned macOS job that was expected to be skipped",
  "quick",
  async (owner) => {
    const { fetch } = ownedApi(
      owner,
      unassignedTwiceRoutes(2, [filesMacosJob])
    );
    const expectedSkip = failure(filesMacosJob.name, "cancelled", "skipped");
    const verdict = await judgeFailures(
      [expectedSkip],
      [],
      context({ fetch, runAttempt: "2" })
    );
    assert.deepEqual(
      verdict,
      verdictOf({
        ok: false,
        failing: [rowOf(expectedSkip, "unassigned", unassignedSigns)],
      })
    );
  }
);

ownedTest(
  "keeps failing when an unknown changes output came with the unassigned macOS job",
  "quick",
  async (owner) => {
    const { fetch } = ownedApi(
      owner,
      unassignedTwiceRoutes(2, [unassignedJob])
    );
    /** @type {GateNote[]} */
    const notes = [
      { code: "FILES_OUTPUT_UNKNOWN", value: "maybe", codeValue: "true" },
    ];
    const verdict = await judgeFailures(
      [failure(unassignedJob.name)],
      notes,
      context({ fetch, runAttempt: "2", summary: devNull })
    );
    assert.deepEqual(
      verdict,
      verdictOf({ ok: false, unverified: [unverifiedOf(macosRow, 2)] }, notes)
    );
  }
);

/** @type {readonly [string, Record<string, unknown>, Row][]} */
const unreadableAttempts = Object.freeze([
  [
    "",
    {},
    rowOf(
      failure(unassignedJob.name),
      "unknown",
      unread({ code: "MISSING_INPUT", key: "runAttempt" })
    ),
  ],
  [
    "two",
    unassignedRoutes("two", [unassignedJob]),
    rowOf(failure(unassignedJob.name), "unknown", {
      code: "JOB_RECORD_COUNT",
      attempt: Number.NaN,
      count: 0,
    }),
  ],
  ["2.5", unassignedTwiceRoutes(2.5, [unassignedJob]), macosRow],
  ["0", unassignedTwiceRoutes(0, [unassignedJob]), macosRow],
]);
for (const [runAttempt, routes, row] of unreadableAttempts) {
  ownedTest(
    `keeps failing an unassigned macOS job when the attempt is '${runAttempt}'`,
    "quick",
    async (owner) => {
      const { fetch } = ownedApi(owner, routes);
      const verdict = await judgeFailures(
        [failure(unassignedJob.name)],
        [],
        context({ fetch, runAttempt })
      );
      assert.deepEqual(verdict, verdictOf({ ok: false, failing: [row] }));
    }
  );
}

ownedTest(
  "passes with no failures and asks nothing",
  "quick",
  async (owner) => {
    const { fetch, calls } = ownedApi(owner, {});
    const verdict = await judgeFailures([], [], context({ fetch }));
    assert.deepEqual(verdict, verdictOf({ ok: true }));
    assert.equal(calls.length, 0);
  }
);

const workflowId = 5551;
const runPath = `/repos/${repository}/actions/runs/${runId}`;
const rerunPath = `${runPath}/rerun-failed-jobs`;
const recentPath = (branch = "fix/x", event = "pull_request") =>
  `/repos/${repository}/actions/workflows/${workflowId}/runs?branch=${encodeURIComponent(branch)}&event=${event}&per_page=${recentRunCount}`;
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
  calls.filter((call) => call.url === `${apiUrl}${rerunPath}`);

const otherRun = (offset) => ({
  id: Number(runId) + offset,
  run_number: runNumber + offset,
});

/** @type {readonly [string, (jobs: Record<string, unknown>[]) => { body: Record<string, unknown>, cause: LookupFailureDetail }][]} */
const incompleteJobLists = Object.freeze([
  [
    "fewer jobs than total_count",
    (jobs) => ({
      body: { total_count: jobs.length + 1, jobs },
      cause: {
        code: "JOB_LIST_INCOMPLETE",
        why: "COUNT_MISMATCH",
        totalCount: jobs.length + 1,
        count: jobs.length,
      },
    }),
  ],
  [
    "jobs that are not an array",
    (jobs) => ({
      body: { total_count: jobs.length, jobs: {} },
      cause: { code: "JOB_LIST_INCOMPLETE", why: "NOT_ARRAY" },
    }),
  ],
  [
    "no total_count",
    (jobs) => ({
      body: { jobs },
      cause: {
        code: "JOB_LIST_INCOMPLETE",
        why: "COUNT_MISMATCH",
        totalCount: undefined,
        count: jobs.length,
      },
    }),
  ],
  [
    "a total_count in text",
    (jobs) => ({
      body: { total_count: String(jobs.length), jobs },
      cause: {
        code: "JOB_LIST_INCOMPLETE",
        why: "COUNT_MISMATCH",
        totalCount: String(jobs.length),
        count: jobs.length,
      },
    }),
  ],
  [
    "the same passed job twice",
    (jobs) => ({
      body: { total_count: jobs.length + 1, jobs: [...jobs, passedJob] },
      cause: { code: "JOB_LIST_INCOMPLETE", why: "BAD_IDS" },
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
      cause: { code: "JOB_LIST_INCOMPLETE", why: "BAD_IDS" },
    }),
  ],
]);
/**
 * 재시도 스크립트가 판단하지 못하고 던진 실패를 class·code·구조 필드로 가린다.
 * @param {Promise<unknown>} work
 * @param {RetryFailureDetail} detail
 */
const rejectsWith = (work, detail) =>
  assert.rejects(work, (error) => {
    assert.ok(error instanceof RetryFailure);
    assert.equal(error.name, "RetryFailure");
    assert.equal(error.code, detail.code);
    const got = error.detail;
    assert.deepEqual(got, detail);
    assert.equal(
      error.cause,
      got.code === "LOOKUP_FAILED" ? got.cause : undefined
    );
    return true;
  });
for (const [what, incomplete] of incompleteJobLists) {
  ownedTest(
    `calls the failures unknown when this attempt's job list has ${what}`,
    "quick",
    async (owner) => {
      const { body, cause } = incomplete([unassignedJob, passedJob]);
      const { fetch } = ownedApi(owner, { [jobsPath()]: { body } });
      const rows = await classifyFailures(
        [failure(unassignedJob.name)],
        context({ fetch })
      );
      assert.deepEqual(rows, [
        rowOf(failure(unassignedJob.name), "unknown", unread(cause)),
      ]);
    }
  );

  ownedTest(
    `does not skip an unassigned macOS job when the previous attempt's job list has ${what}`,
    "quick",
    async (owner) => {
      const { body, cause } = incomplete([
        earlierJob(unassignedJob),
        passedJob,
      ]);
      const { fetch } = ownedApi(owner, {
        ...unassignedRoutes(2, [unassignedJob]),
        [jobsPath(1)]: { body },
      });
      const verdict = await judgeFailures(
        [failure(unassignedJob.name)],
        [],
        context({ fetch, runAttempt: "2", summary: devNull })
      );
      assert.deepEqual(
        verdict,
        verdictOf({
          ok: false,
          failing: [
            notSkipped(
              macosRow,
              rowOf(failure(unassignedJob.name, ""), "unknown", unread(cause))
            ),
          ],
        })
      );
    }
  );

  ownedTest(
    `does not rerun when the first attempt's job list has ${what}`,
    "quick",
    async (owner) => {
      const { body, cause } = incomplete([unassignedJob, gateJob, passedJob]);
      const { fetch, calls } = ownedApi(owner, {
        ...retryRoutes(),
        [jobsPath(1)]: { body },
      });
      await rejectsWith(retryUnassigned(context({ fetch })), {
        code: "LOOKUP_FAILED",
        what: "JOB_LIST",
        cause: new LookupFailure(cause),
      });
      assert.deepEqual(reruns(calls), []);
    }
  );
}

ownedTest(
  "reruns the failed jobs once when the first attempt failed only on unassigned macOS jobs",
  "quick",
  async (owner) => {
    for (const macos of [[unassignedJob], [unassignedJob, filesMacosJob]]) {
      const { fetch, calls } = ownedApi(
        owner,
        retryRoutes({ jobs: [...macos, gateJob, passedJob] })
      );
      assert.deepEqual(await retryUnassigned(context({ fetch })), {
        retried: true,
        jobs: macos.map((job) => job.name),
      });
      const posts = reruns(calls);
      assert.deepEqual(sent(posts), [asked(rerunPath, "POST")]);
    }
  }
);

ownedTest(
  "checks the run again right before it asks for the rerun",
  "quick",
  async (owner) => {
    const { fetch, calls } = ownedApi(owner, retryRoutes());
    assert.deepEqual(await retryUnassigned(context({ fetch })), {
      retried: true,
      jobs: [unassignedJob.name],
    });
    assert.deepEqual(sent(calls), [
      asked(runPath),
      asked(recentPath()),
      asked(jobsPath(1)),
      asked(notesPath(unassignedJob.id)),
      asked(runPath),
      asked(recentPath()),
      asked(rerunPath, "POST"),
    ]);
  }
);

ownedTest(
  "reruns whatever order the recent runs come in",
  "quick",
  async (owner) => {
    const self = { id: Number(runId), run_number: runNumber };
    for (const recent of [
      [otherRun(-1), self],
      [self, otherRun(-1)],
    ]) {
      const { fetch, calls } = ownedApi(owner, retryRoutes({ recent }));
      assert.deepEqual(await retryUnassigned(context({ fetch })), {
        retried: true,
        jobs: [unassignedJob.name],
      });
      assert.deepEqual(sent(reruns(calls)), [asked(rerunPath, "POST")]);
    }
  }
);

/** @type {readonly [string, Record<string, unknown>, string[], Refusal][]} */
const changedBetweenChecks = Object.freeze([
  [
    "a person reran the run",
    {
      [runPath]: [{ body: run() }, { body: run({ run_attempt: 2 }) }],
    },
    [runPath, recentPath(), jobsPath(1), notesPath(unassignedJob.id), runPath],
    { code: "LATER_ATTEMPT", attempt: 2 },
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
    { code: "NEWER_RUNS", count: 1 },
  ],
]);
for (const [what, routes, paths, changed] of changedBetweenChecks) {
  ownedTest(
    `does not rerun when ${what} between the two checks`,
    "quick",
    async (owner) => {
      const { fetch, calls } = ownedApi(owner, { ...retryRoutes(), ...routes });
      assert.deepEqual(await retryUnassigned(context({ fetch })), {
        retried: false,
        refusal: { code: "CHANGED_BETWEEN_CHECKS", refusal: changed },
      });
      assert.deepEqual(
        sent(calls),
        paths.map((each) => asked(each))
      );
    }
  );
}

/** @type {readonly [string, Parameters<typeof retryRoutes>[0], Refusal][]} */
const noRetry = Object.freeze([
  [
    "a later attempt",
    { runOverrides: { run_attempt: 2 } },
    { code: "LATER_ATTEMPT", attempt: 2 },
  ],
  [
    "a run cancelled as a whole (a newer push)",
    { runOverrides: { conclusion: "cancelled" } },
    { code: "RUN_NOT_FAILED", conclusion: "cancelled" },
  ],
  [
    "a run that has not finished",
    { runOverrides: { status: "in_progress", conclusion: null } },
    { code: "RUN_NOT_COMPLETED", status: "in_progress" },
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
    {
      code: "OTHER_FAILURES",
      rows: [
        rowOf(failure("tests / unit", "failure"), "test", {
          code: "FAILED_STEPS",
          steps: ["Run tests"],
        }),
      ],
    },
  ],
  [
    "an unassigned Windows job",
    {
      jobs: [
        { ...unassignedJob, id: 77, name: "runtime on windows-latest" },
        gateJob,
      ],
    },
    {
      code: "OTHER_FAILURES",
      rows: [
        rowOf(
          failure("runtime on windows-latest"),
          "unassigned",
          unassignedSigns
        ),
      ],
    },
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
    {
      code: "OTHER_FAILURES",
      rows: [
        rowOf(failure(unassignedJob.name), "unknown", signs("none", 0, false)),
      ],
    },
  ],
  [
    "unreadable macOS notes",
    {
      jobs: [{ ...unassignedJob, id: 79 }, gateJob],
      notes: { [notesPath(79)]: { status: 500, body: {} } },
    },
    {
      code: "OTHER_FAILURES",
      rows: [
        rowOf(failure(unassignedJob.name), "unknown", {
          code: "NOTES_UNREAD",
          failure: httpFailure(500),
        }),
      ],
    },
  ],
  [
    "a passing gate",
    {
      jobs: [
        unassignedJob,
        { ...gateJob, conclusion: "success", steps: passedJob.steps },
      ],
    },
    { code: "GATE_NOT_FAILED" },
  ],
  [
    "no unassigned macOS job",
    {
      jobs: [gateJob, passedJob],
    },
    { code: "NO_UNASSIGNED_MACOS" },
  ],
  [
    "a newer run on the same branch",
    { recent: [otherRun(9), { id: Number(runId), run_number: runNumber }] },
    { code: "NEWER_RUNS", count: 1 },
  ],
  [
    "a newer run listed after this one",
    { recent: [{ id: Number(runId), run_number: runNumber }, otherRun(9)] },
    { code: "NEWER_RUNS", count: 1 },
  ],
  [
    "a recent run without a run number",
    { recent: [{ id: Number(runId), run_number: runNumber }, { id: 1 }] },
    { code: "RECENT_RUN_NUMBER_UNREAD" },
  ],
  [
    "a run missing from the recent runs",
    { recent: [otherRun(-9)] },
    { code: "RUN_NOT_IN_RECENT", count: recentRunCount },
  ],
]);
for (const [what, routes, refusal] of noRetry) {
  ownedTest(`does not rerun for ${what}`, "quick", async (owner) => {
    const { fetch, calls } = ownedApi(owner, retryRoutes(routes));
    assert.deepEqual(await retryUnassigned(context({ fetch })), {
      retried: false,
      refusal,
    });
    assert.deepEqual(reruns(calls), []);
  });
}

ownedTest(
  "asks nothing beyond the run itself for a later attempt",
  "quick",
  async (owner) => {
    const { fetch, calls } = ownedApi(
      owner,
      retryRoutes({ runOverrides: { run_attempt: 2 } })
    );
    await retryUnassigned(context({ fetch }));
    assert.deepEqual(sent(calls), [asked(runPath)]);
  }
);

/** @type {readonly [string, string, Lookup][]} */
const brokenLookups = Object.freeze([
  ["the run", runPath, "RUN"],
  ["the recent runs", recentPath(), "RECENT_RUNS"],
  ["the job list", jobsPath(1), "JOB_LIST"],
  ["the rerun request", rerunPath, "RERUN_REQUEST"],
]);
for (const [what, broken, lookup] of brokenLookups) {
  ownedTest(
    `fails with the cause when ${what} cannot be read or sent`,
    "quick",
    async (owner) => {
      const { fetch, calls } = ownedApi(owner, {
        ...retryRoutes(),
        [broken]: { status: 500, body: {} },
      });
      await rejectsWith(retryUnassigned(context({ fetch })), {
        code: "LOOKUP_FAILED",
        what: lookup,
        cause: httpFailure(500),
      });
      if (broken !== rerunPath) assert.deepEqual(reruns(calls), []);
    }
  );
}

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
  ownedTest(
    `fails without rerunning when the run has ${what}`,
    "quick",
    async (owner) => {
      const { fetch, calls } = ownedApi(
        owner,
        retryRoutes({ runOverrides, recent })
      );
      await rejectsWith(retryUnassigned(context({ fetch })), {
        code: "RESPONSE_SHAPE",
        what: "RUN",
      });
      assert.deepEqual(reruns(calls), []);
    }
  );
}

ownedTest(
  "does not rerun when a job in the first attempt's list has no attempt number",
  "quick",
  async (owner) => {
    const unit = ranJob({ id: 3, name: "tests / unit", conclusion: "failure" });
    delete unit.run_attempt;
    const { fetch, calls } = ownedApi(
      owner,
      retryRoutes({ jobs: [unassignedJob, gateJob, passedJob, unit] })
    );
    assert.deepEqual(await retryUnassigned(context({ fetch })), {
      retried: false,
      refusal: {
        code: "STRAY_ATTEMPT_JOBS",
        jobs: [{ name: unit.name, attempt: undefined }],
      },
    });
    assert.deepEqual(reruns(calls), []);
  }
);

ownedTest(
  "fails without a token or run, and asks nothing",
  "quick",
  async (owner) => {
    const { fetch, calls } = ownedApi(owner, {});
    await rejectsWith(retryUnassigned(context({ fetch, token: "" })), {
      code: "MISSING_INPUT",
      key: "token",
    });
    await rejectsWith(retryUnassigned(context({ fetch, runId: "" })), {
      code: "MISSING_INPUT",
      key: "runId",
    });
    assert.equal(calls.length, 0);
  }
);

const unassignedWithout = (key) =>
  Object.fromEntries(
    Object.entries(unassignedJob).filter(([each]) => each !== key)
  );
/**
 * @param {unknown} runnerId
 * @param {unknown} steps
 * @returns {RowCause}
 */
const malformed = (runnerId, steps) => ({
  code: "JOB_RECORD_MALFORMED",
  runnerId,
  steps,
});
/** @type {readonly [string, Record<string, unknown>, unknown[], RowCause][]} */
const notQuiteUnassigned = Object.freeze([
  [
    "no runner_id",
    unassignedWithout("runner_id"),
    [unassignedNote],
    malformed(undefined, []),
  ],
  [
    "runner_id -1",
    { ...unassignedJob, runner_id: -1 },
    [unassignedNote],
    malformed(-1, []),
  ],
  [
    "runner_id null",
    { ...unassignedJob, runner_id: null },
    [unassignedNote],
    malformed(null, []),
  ],
  [
    "runner_id '0'",
    { ...unassignedJob, runner_id: "0" },
    [unassignedNote],
    malformed("0", []),
  ],
  [
    "no steps",
    unassignedWithout("steps"),
    [unassignedNote],
    malformed(0, undefined),
  ],
  [
    "steps {}",
    { ...unassignedJob, steps: {} },
    [unassignedNote],
    malformed(0, {}),
  ],
  [
    "steps ''",
    { ...unassignedJob, steps: "" },
    [unassignedNote],
    malformed(0, ""),
  ],
  [
    "a part of the not-acquired message",
    unassignedJob,
    [
      {
        annotation_level: "failure",
        message: "The job was not acquired by Runner",
      },
    ],
    signs("none", 0, false),
  ],
  [
    "more than the not-acquired message",
    unassignedJob,
    [{ ...unassignedNote, message: `${unassignedNote.message}. Retrying.` }],
    signs("none", 0, false),
  ],
  [
    "the not-acquired message at the warning level",
    unassignedJob,
    [{ ...unassignedNote, annotation_level: "warning" }],
    signs("none", 0, false),
  ],
  [
    "a note without a message",
    unassignedJob,
    [unassignedNote, { annotation_level: "notice" }],
    { code: "NOTES_MALFORMED" },
  ],
]);
for (const [what, job, notes, cause] of notQuiteUnassigned) {
  ownedTest(
    `calls a cancelled job with ${what} unknown, and neither skips nor reruns it`,
    "quick",
    async (owner) => {
      const id = /** @type {number} */ (job.id);
      const unknownRow = rowOf(failure(unassignedJob.name), "unknown", cause);
      assert.deepEqual(
        await classifyFailures(
          [failure(unassignedJob.name)],
          context({
            fetch: ownedApi(owner, unassignedRoutes(1, [job], notes)).fetch,
          })
        ),
        [unknownRow]
      );

      /** @type {[Record<string, unknown>, Row][]} */
      const attempts = [
        [
          {
            ...unassignedRoutes(1, [earlierJob(unassignedJob)]),
            ...unassignedRoutes(2, [job], notes),
          },
          unknownRow,
        ],
        [
          {
            ...unassignedRoutes(1, [{ ...job, id: id + 1_000_000 }], notes),
            ...unassignedRoutes(2, [unassignedJob]),
          },
          notSkipped(macosRow, unknownRow),
        ],
      ];
      for (const [routes, failing] of attempts) {
        const verdict = await judgeFailures(
          [failure(unassignedJob.name)],
          [],
          context({ fetch: ownedApi(owner, routes).fetch, runAttempt: "2" })
        );
        assert.deepEqual(verdict, verdictOf({ ok: false, failing: [failing] }));
      }

      const { fetch, calls } = ownedApi(
        owner,
        retryRoutes({
          jobs: [job, gateJob, passedJob],
          notes: { [notesPath(id)]: { body: notes } },
        })
      );
      assert.deepEqual(await retryUnassigned(context({ fetch })), {
        retried: false,
        refusal: { code: "OTHER_FAILURES", rows: [unknownRow] },
      });
      assert.deepEqual(reruns(calls), []);
    }
  );
}

/** @type {readonly [string, Record<string, unknown>, string, RowCause][]} */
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
    malformed("1000008047", ranJob({}).steps),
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
    malformed(1.5, ranJob({}).steps),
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
    malformed(ranJob({}).runner_id, {}),
  ],
]);
for (const [what, job, result, cause] of notQuiteRan) {
  ownedTest(`calls ${what} unknown`, "quick", async (owner) => {
    const { fetch } = ownedApi(owner, {
      [jobsPath()]: { body: { total_count: 1, jobs: [job] } },
      [notesPath(9)]: { body: [] },
    });
    const each = failure(/** @type {string} */ (job.name), result);
    assert.deepEqual(await classifyFailures([each], context({ fetch })), [
      rowOf(each, "unknown", cause),
    ]);
  });
}

// 사람이 읽는 job summary 표와 GitHub가 읽는 workflow 명령 줄은 글 자체가 계약이라 이 한 곳에서 전체를 비교한다.
test("renders the job summary report, the workflow command lines and the script outputs in their fixed shape", () => {
  const unit = rowOf(failure("tests / unit", "failure"), "test", {
    code: "FAILED_STEPS",
    steps: ["Run tests", "Upload | report\nfiles"],
  });
  const server = rowOf(
    failure("tests / server"),
    "cancelled",
    signs("present", 2, false)
  );
  const windows = rowOf(failure("runtime on windows-latest", ""), "unknown", {
    code: "JOB_RECORD_COUNT",
    attempt: 2,
    count: 0,
  });
  const filesRow = rowOf(
    failure("files / macos"),
    "unassigned",
    unassignedSigns
  );
  const files = notSkipped(
    filesRow,
    rowOf(failure("files / macos", "failure"), "test", {
      code: "FAILED_STEPS",
      steps: ["Run tests"],
    })
  );
  /** @type {GateNote[]} */
  const notes = [
    { code: "CODE_OUTPUT_UNKNOWN", value: "maybe" },
    { code: "FILES_OUTPUT_UNKNOWN", value: "maybe", codeValue: "true" },
  ];
  assert.equal(
    renderReport(
      [unit, server, windows, files, notSkipped(macosRow, undefined)],
      notes,
      [unverifiedOf(macosRow, 2)]
    ),
    [
      "## ci / test 실패 이유",
      "",
      "- unknown changes output: 'maybe'",
      "- unknown files output: 'maybe' (code 'true')",
      "",
      "| job | 결과 | 기대 | 분류 | 근거 |",
      "| --- | --- | --- | --- | --- |",
      "| tests / unit | failure | success | 시험 실패 | 실패한 단계: Run tests, Upload \\| report files |",
      "| tests / server | cancelled | success | 취소 | 실행기 있음, 단계 2개, 미배정 주석 없음 |",
      "| runtime on windows-latest | 없음 | success | 알 수 없음 | 시도 2의 job 기록 0개 |",
      "| files / macos | cancelled | success | 실행 컴퓨터 미배정 | 실행기 없음, 단계 0개, 미배정 주석 있음; 건너뛰지 않음: 직전 시도 1의 결과는 시험 실패(실패한 단계: Run tests) |",
      "| runtime on macos-latest | cancelled | success | 실행 컴퓨터 미배정 | 실행기 없음, 단계 0개, 미배정 주석 있음; 건너뛰지 않음: 직전 시도 1의 결과는 분류 없음 |",
      "",
      "## 미검증",
      "",
      "| job | 표시 | 근거 |",
      "| --- | --- | --- |",
      "| runtime on macos-latest | macOS 미검증(실행 컴퓨터 미배정 2회) | 시도 1·2 모두 미배정. 시도 2: 실행기 없음, 단계 0개, 미배정 주석 있음; 시도 1: 실행기 없음, 단계 0개, 미배정 주석 있음 |",
      "",
    ].join("\n")
  );
  assert.equal(renderReport([]), "## ci / test 실패 이유\n\n실패 없음\n");
  assert.equal(
    renderReport([], [], [unverifiedOf(filesRow, 3)]),
    [
      "## ci / test 실패 이유",
      "",
      "실패 없음",
      "",
      "## 미검증",
      "",
      "| job | 표시 | 근거 |",
      "| --- | --- | --- |",
      "| files / macos | macOS 미검증(실행 컴퓨터 미배정 2회) | 시도 2·3 모두 미배정. 시도 3: 실행기 없음, 단계 0개, 미배정 주석 있음; 시도 2: 실행기 없음, 단계 0개, 미배정 주석 있음 |",
      "",
    ].join("\n")
  );

  assert.deepEqual(
    annotationLines({
      unverified: [unverifiedOf(macosRow, 2), unverifiedOf(filesRow, 2)],
      unwritten: { code: "SUMMARY_PATH_MISSING" },
    }),
    [
      "::warning title=macOS 미검증::runtime on macos-latest: macOS 미검증(실행 컴퓨터 미배정 2회), 시도 1·2 모두 미배정",
      "::warning title=macOS 미검증::files / macos: macOS 미검증(실행 컴퓨터 미배정 2회), 시도 1·2 모두 미배정",
      "::error title=macOS 미검증::미검증 표를 남기지 못함: job summary 경로 없음",
    ]
  );
  assert.deepEqual(
    annotationLines({
      unverified: [],
      unwritten: { code: "SUMMARY_PATH_MISSING" },
    }),
    ["::warning title=job summary::job summary 경로 없음"]
  );
  assert.deepEqual(
    annotationLines({ unverified: [], unwritten: undefined }),
    []
  );

  assert.equal(
    retryNotice({ retried: true, jobs: [macosRow.name, filesRow.name] }),
    "::notice title=macOS 미배정 재시도::실행 컴퓨터를 받지 못한 runtime on macos-latest, files / macos와 ci / test를 다시 돌림\n"
  );
  assert.equal(
    retryNotice({ retried: false, refusal: { code: "GATE_NOT_FAILED" } }),
    "::notice title=macOS 미배정 재시도::다시 돌리지 않음: ci / test가 실패하지 않음\n"
  );
  assert.equal(
    retryError({ code: "MISSING_INPUT", key: "token" }),
    "::error title=macOS 미배정 재시도::token 없음\n"
  );

  assert.equal(
    gateLog(
      [
        failure("tests / unit", "failure"),
        failure("files / macos", "", "skipped"),
      ],
      notes
    ),
    [
      "tests / unit did not finish as success: 'failure'",
      "files / macos did not finish as skipped: ''",
      "unknown changes output: 'maybe'",
      "unknown files output: 'maybe' (code 'true')",
      "",
    ].join("\n")
  );
  assert.equal(gateLog([], []), "");
  const passed = verdictOf({ ok: true });
  /** @type {[{ code: string, files: string } | undefined, string][]} */
  const passLines = [
    [
      { code: "false", files: "false" },
      "Markdown-only change; tests skipped.\n",
    ],
    [
      { code: "true", files: "true" },
      "All test suites and file-system verifications passed.\n",
    ],
    [
      { code: "true", files: "false" },
      "All test suites passed; file-system verification not affected.\n",
    ],
    [undefined, ""],
  ];
  for (const [pass, line] of passLines)
    assert.equal(
      gateOutput(pass, passed),
      `${line}## ci / test 실패 이유\n\n실패 없음\n\n`,
      String(pass?.files)
    );
  assert.equal(
    gateOutput(undefined, {
      report: "## report\n",
      annotations: ["::warning title=a::b", "::error title=c::d"],
    }),
    "## report\n\n::warning title=a::b\n::error title=c::d\n"
  );
});

/** @type {{ [C in RowCause["code"]]: { cause: RowCause & { code: C }, text: string } }} */
const causeLines = {
  FAILED_STEPS: {
    cause: { code: "FAILED_STEPS", steps: ["Run tests", "Upload"] },
    text: "실패한 단계: Run tests, Upload",
  },
  NO_FAILED_STEP: {
    cause: { code: "NO_FAILED_STEP", failed: 0 },
    text: "결과 failure, 실패한 단계 0개",
  },
  JOB_LIST_UNREAD: {
    cause: { code: "JOB_LIST_UNREAD", failure: httpFailure(502) },
    text: "job 목록 조회 실패: LookupFailure: HTTP 502",
  },
  JOB_RECORD_COUNT: {
    cause: { code: "JOB_RECORD_COUNT", attempt: 2, count: 0 },
    text: "시도 2의 job 기록 0개",
  },
  JOB_RECORD_MALFORMED: {
    cause: { code: "JOB_RECORD_MALFORMED", runnerId: "0", steps: undefined },
    text: 'job 기록 모양이 다름: runner_id "0", steps 없음',
  },
  RESULT_MISMATCH: {
    cause: { code: "RESULT_MISMATCH", input: "skipped", record: "cancelled" },
    text: "판정 입력 'skipped', job 기록 'cancelled'",
  },
  NOTES_UNREAD: {
    cause: { code: "NOTES_UNREAD", failure: "gone" },
    text: "주석 조회 실패: gone",
  },
  NOTES_MALFORMED: {
    cause: { code: "NOTES_MALFORMED" },
    text: "주석 모양이 다름: 문구가 없는 주석",
  },
  SIGNS: {
    cause: { code: "SIGNS", runner: "none", steps: 0, notAcquiredNote: true },
    text: "실행기 없음, 단계 0개, 미배정 주석 있음",
  },
  CLASSIFY_FAILED: {
    cause: { code: "CLASSIFY_FAILED", failure: new TypeError("boom") },
    text: "분류 실패: TypeError: boom",
  },
};

/** @type {{ [C in LookupFailureDetail["code"]]: { detail: LookupFailureDetail & { code: C }, text: string } }} */
const lookupFailureLines = {
  MISSING_INPUT: {
    detail: { code: "MISSING_INPUT", key: "token" },
    text: "token 없음",
  },
  HTTP_STATUS: {
    detail: { code: "HTTP_STATUS", status: 403 },
    text: "HTTP 403",
  },
  JOB_LIST_INCOMPLETE: {
    detail: { code: "JOB_LIST_INCOMPLETE", why: "NOT_ARRAY" },
    text: "job 목록이 완전하지 않음: jobs가 배열이 아님",
  },
  TOO_MANY_PAGES: {
    detail: { code: "TOO_MANY_PAGES" },
    text: "쪽이 너무 많음",
  },
  RESPONSE_SHAPE: {
    detail: { code: "RESPONSE_SHAPE" },
    text: "예상과 다른 응답",
  },
};
/** @typedef {LookupFailureDetail & { code: "JOB_LIST_INCOMPLETE" }} Incomplete */
/** @type {{ [W in Incomplete["why"]]: { detail: Incomplete & { why: W }, text: string } }} */
const incompleteLines = {
  NOT_ARRAY: {
    detail: { code: "JOB_LIST_INCOMPLETE", why: "NOT_ARRAY" },
    text: "job 목록이 완전하지 않음: jobs가 배열이 아님",
  },
  COUNT_MISMATCH: {
    detail: {
      code: "JOB_LIST_INCOMPLETE",
      why: "COUNT_MISMATCH",
      totalCount: "3",
      count: 2,
    },
    text: 'job 목록이 완전하지 않음: total_count "3", jobs 2개',
  },
  BAD_IDS: {
    detail: { code: "JOB_LIST_INCOMPLETE", why: "BAD_IDS" },
    text: "job 목록이 완전하지 않음: job id가 없거나 겹침",
  },
};

/** @type {{ [C in RetryFailureDetail["code"]]: { detail: RetryFailureDetail & { code: C }, text: string } }} */
const retryFailureLines = {
  MISSING_INPUT: {
    detail: { code: "MISSING_INPUT", key: "runId" },
    text: "runId 없음",
  },
  LOOKUP_FAILED: {
    detail: { code: "LOOKUP_FAILED", what: "RUN", cause: httpFailure(500) },
    text: "실행 조회 실패: LookupFailure: HTTP 500",
  },
  RESPONSE_SHAPE: {
    detail: { code: "RESPONSE_SHAPE", what: "RECENT_RUNS" },
    text: "최근 실행 조회 실패: 예상과 다른 응답",
  },
};
/** @type {{ [L in Lookup]: string }} */
const lookupLines = {
  RUN: "실행 조회 실패: offline",
  RECENT_RUNS: "최근 실행 조회 실패: offline",
  JOB_LIST: "job 목록 조회 실패: offline",
  RERUN_REQUEST: "재실행 요청 실패: offline",
};

/** @type {{ [C in Refusal["code"]]: { refusal: Refusal & { code: C }, text: string } }} */
const refusalLines = {
  RUN_NOT_COMPLETED: {
    refusal: { code: "RUN_NOT_COMPLETED", status: "in_progress" },
    text: "실행이 끝나지 않음('in_progress')",
  },
  LATER_ATTEMPT: {
    refusal: { code: "LATER_ATTEMPT", attempt: 2 },
    text: "시도 2: 자동 재시도는 첫 시도에서만 한다",
  },
  RUN_NOT_FAILED: {
    refusal: { code: "RUN_NOT_FAILED", conclusion: "cancelled" },
    text: "실행 결과 'cancelled'",
  },
  RECENT_RUN_NUMBER_UNREAD: {
    refusal: { code: "RECENT_RUN_NUMBER_UNREAD" },
    text: "최근 실행의 run_number를 읽지 못함",
  },
  RUN_NOT_IN_RECENT: {
    refusal: { code: "RUN_NOT_IN_RECENT", count: 7 },
    text: "최근 실행 7개에 이 실행이 없음",
  },
  NEWER_RUNS: {
    refusal: { code: "NEWER_RUNS", count: 1 },
    text: "같은 브랜치·이벤트에 더 새 실행 1개가 있음",
  },
  STRAY_ATTEMPT_JOBS: {
    refusal: {
      code: "STRAY_ATTEMPT_JOBS",
      jobs: [
        { name: "tests / unit", attempt: undefined },
        { name: "tests / db", attempt: 2 },
      ],
    },
    text: "시도 1의 job 목록 모양이 다름: tests / unit(시도 없음), tests / db(시도 2)",
  },
  GATE_NOT_FAILED: {
    refusal: { code: "GATE_NOT_FAILED" },
    text: "ci / test가 실패하지 않음",
  },
  OTHER_FAILURES: {
    refusal: {
      code: "OTHER_FAILURES",
      rows: [
        rowOf(failure("tests / unit", "failure"), "test", {
          code: "FAILED_STEPS",
          steps: ["Run tests"],
        }),
        rowOf(
          failure("runtime on windows-latest"),
          "unassigned",
          unassignedSigns
        ),
      ],
    },
    text: "다른 실패: tests / unit(시험 실패: 실패한 단계: Run tests), runtime on windows-latest(실행 컴퓨터 미배정: 실행기 없음, 단계 0개, 미배정 주석 있음)",
  },
  NO_UNASSIGNED_MACOS: {
    refusal: { code: "NO_UNASSIGNED_MACOS" },
    text: "미배정 macOS job 없음",
  },
  CHANGED_BETWEEN_CHECKS: {
    refusal: {
      code: "CHANGED_BETWEEN_CHECKS",
      refusal: { code: "LATER_ATTEMPT", attempt: 2 },
    },
    text: "확인 사이에 상태가 바뀜: 시도 2: 자동 재시도는 첫 시도에서만 한다",
  },
};

/** @type {{ [C in Unwritten["code"]]: { unwritten: Unwritten & { code: C }, text: string } }} */
const unwrittenLines = {
  SUMMARY_PATH_MISSING: {
    unwritten: { code: "SUMMARY_PATH_MISSING" },
    text: "job summary 경로 없음",
  },
  SUMMARY_WRITE_FAILED: {
    unwritten: { code: "SUMMARY_WRITE_FAILED", cause: new Error("disk full") },
    text: "job summary를 쓰지 못함: Error: disk full",
  },
};

/** @type {{ [C in GateNote["code"]]: { note: GateNote & { code: C }, text: string } }} */
const gateNoteLines = {
  CODE_OUTPUT_UNKNOWN: {
    note: { code: "CODE_OUTPUT_UNKNOWN", value: "maybe" },
    text: "unknown changes output: 'maybe'",
  },
  FILES_OUTPUT_UNKNOWN: {
    note: { code: "FILES_OUTPUT_UNKNOWN", value: "", codeValue: "false" },
    text: "unknown files output: '' (code 'false')",
  },
};

/** @param {string[]} texts */
const assertDistinct = (texts) =>
  assert.equal(new Set(texts).size, texts.length);

test("renders each failure code of the CI failure tools as its own text", () => {
  for (const { cause, text } of Object.values(causeLines))
    assert.equal(causeText(cause), text, cause.code);
  assertDistinct(Object.values(causeLines).map(({ text }) => text));

  for (const { detail, text } of [
    ...Object.values(lookupFailureLines),
    ...Object.values(incompleteLines),
  ]) {
    const failed = new LookupFailure(detail);
    assert.equal(failed.message, text, detail.code);
    assert.equal(failed.name, "LookupFailure");
    assert.equal(failed.code, detail.code);
    assert.deepEqual(failed.detail, detail);
  }
  assertDistinct(Object.values(lookupFailureLines).map(({ text }) => text));
  assertDistinct(Object.values(incompleteLines).map(({ text }) => text));
  // total_count가 없으면 없음이라 적는다.
  assert.equal(
    new LookupFailure({
      code: "JOB_LIST_INCOMPLETE",
      why: "COUNT_MISMATCH",
      totalCount: undefined,
      count: 2,
    }).message,
    "job 목록이 완전하지 않음: total_count 없음, jobs 2개"
  );

  for (const { detail, text } of Object.values(retryFailureLines)) {
    const failed = new RetryFailure(detail);
    assert.equal(failed.message, text, detail.code);
    assert.equal(failed.name, "RetryFailure");
    assert.equal(failed.code, detail.code);
    assert.deepEqual(failed.detail, detail);
    assert.equal(
      retryError(detail),
      `::error title=macOS 미배정 재시도::${text}\n`
    );
  }
  assertDistinct(Object.values(retryFailureLines).map(({ text }) => text));
  for (const [what, text] of Object.entries(lookupLines))
    assert.equal(
      new RetryFailure({
        code: "LOOKUP_FAILED",
        what: /** @type {Lookup} */ (what),
        cause: "offline",
      }).message,
      text
    );
  assertDistinct(Object.values(lookupLines));

  for (const { refusal, text } of Object.values(refusalLines))
    assert.equal(refusalText(refusal), text, refusal.code);
  assertDistinct(Object.values(refusalLines).map(({ text }) => text));

  for (const { unwritten, text } of Object.values(unwrittenLines))
    assert.deepEqual(annotationLines({ unverified: [], unwritten }), [
      `::warning title=job summary::${text}`,
    ]);
  assertDistinct(Object.values(unwrittenLines).map(({ text }) => text));

  for (const { note, text } of Object.values(gateNoteLines))
    assert.equal(gateLog([], [note]), `${text}\n`, note.code);
  assertDistinct(Object.values(gateNoteLines).map(({ text }) => text));
});
