import { appendFileSync } from "node:fs";

export const kindLabels = {
  test: "시험 실패",
  unassigned: "실행 컴퓨터 미배정",
  cancelled: "취소",
  unknown: "알 수 없음",
};

/** @typedef {keyof typeof kindLabels} Kind */
/** @typedef {{ name: string, result: string, expected: string }} Failure */

/** @typedef {{ code: "FAILED_STEPS", steps: string[] } | { code: "NO_FAILED_STEP", failed: number }} StepCause */

/** `failure`는 조회·분류가 잡은 값 그대로다(이 모듈의 실패 class, fetch·JSON 해석의 오류, 시한의 이유). */
/** @typedef {{ code: "JOB_LIST_UNREAD" | "NOTES_UNREAD" | "CLASSIFY_FAILED", failure: unknown }} CaughtCause */

/** @typedef {{ code: "JOB_RECORD_COUNT", attempt: number, count: number }} RecordCountCause */

/** @typedef {{ code: "JOB_RECORD_MALFORMED", runnerId: unknown, steps: unknown }} MalformedCause */

/** @typedef {{ code: "RESULT_MISMATCH", input: string, record: unknown } | { code: "NOTES_MALFORMED" }} MismatchCause */

/** @typedef {{ code: "SIGNS", runner: "none" | "present", steps: number, notAcquiredNote: boolean }} SignsCause */

/** @typedef {StepCause | CaughtCause | RecordCountCause | MalformedCause | MismatchCause | SignsCause} RowCause */

/** `previous`는 건너뛸 후보였으나 건너뛰지 않은 행에만 있다: 직전 시도와 그 시도의 같은 job 분류. */
/** @typedef {Failure & { kind: Kind, cause: RowCause, previous?: { attempt: number, row: Row | undefined } }} Row */

/** @typedef {{ name: string, attempt: number, row: Row, previous: Row }} Unverified */

/** @typedef {{ code: "SUMMARY_PATH_MISSING" } | { code: "SUMMARY_WRITE_FAILED", cause: unknown }} Unwritten */

/** @typedef {{ code: "CODE_OUTPUT_UNKNOWN", value: string }} CodeNote */

/** @typedef {CodeNote | { code: "FILES_OUTPUT_UNKNOWN", value: string, codeValue: string }} GateNote */

/** @typedef {{ ok: boolean, report: string, annotations: string[], failing: Row[] }} VerdictText */

/** @typedef {VerdictText & { unverified: Unverified[], unwritten: Unwritten | undefined }} Verdict */

/** @typedef {{ apiUrl?: string, repository?: string, runId?: string, runAttempt?: string, token?: string }} LookupInput */

/** @typedef {LookupInput & { fetch?: typeof globalThis.fetch, deadline?: AbortSignal }} LookupContext */

/** @typedef {{ code: "MISSING_INPUT", key: string } | { code: "HTTP_STATUS", status: number }} RequestFailure */

/** @typedef {{ code: "JOB_LIST_INCOMPLETE", why: "NOT_ARRAY" | "BAD_IDS" }} UnlistedJobs */

/** @typedef {{ code: "JOB_LIST_INCOMPLETE", why: "COUNT_MISMATCH", totalCount: unknown, count: number }} MiscountedJobs */

/** @typedef {RequestFailure | UnlistedJobs | MiscountedJobs | { code: "TOO_MANY_PAGES" | "RESPONSE_SHAPE" }} LookupFailureDetail */

/** @typedef {"RUN" | "RECENT_RUNS" | "JOB_LIST" | "RERUN_REQUEST"} Lookup */

/** @typedef {{ code: "LOOKUP_FAILED", what: Lookup, cause: unknown }} FailedLookup */

/** @typedef {{ code: "RESPONSE_SHAPE", what: "RUN" | "RECENT_RUNS" }} UnexpectedResponse */

/** @typedef {{ code: "MISSING_INPUT", key: string } | FailedLookup | UnexpectedResponse} RetryFailureDetail */

/** @typedef {{ code: "RUN_NOT_COMPLETED", status: unknown } | { code: "RUN_NOT_FAILED", conclusion: unknown }} RunRefusal */

/** @typedef {{ code: "LATER_ATTEMPT", attempt: unknown } | { code: "RUN_NOT_IN_RECENT" | "NEWER_RUNS", count: number }} RecentRefusal */

/** @typedef {{ code: "STRAY_ATTEMPT_JOBS", jobs: { name: unknown, attempt: unknown }[] }} StrayRefusal */

/** @typedef {{ code: "OTHER_FAILURES", rows: Row[] } | { code: "CHANGED_BETWEEN_CHECKS", refusal: Refusal }} NestedRefusal */

/** @typedef {{ code: "RECENT_RUN_NUMBER_UNREAD" | "GATE_NOT_FAILED" | "NO_UNASSIGNED_MACOS" }} PlainRefusal */

/** @typedef {RunRefusal | RecentRefusal | StrayRefusal | NestedRefusal | PlainRefusal} Refusal */

/** @typedef {{ retried: true, jobs: string[] } | { retried: false, refusal: Refusal }} RetryResult */

/** @type {readonly RowCause["code"][]} */
export const rowCauseCodes = [
  "FAILED_STEPS",
  "NO_FAILED_STEP",
  "JOB_LIST_UNREAD",
  "JOB_RECORD_COUNT",
  "JOB_RECORD_MALFORMED",
  "RESULT_MISMATCH",
  "NOTES_UNREAD",
  "NOTES_MALFORMED",
  "SIGNS",
  "CLASSIFY_FAILED",
];
/** @type {readonly LookupFailureDetail["code"][]} */
export const lookupFailureCodes = [
  "MISSING_INPUT",
  "HTTP_STATUS",
  "JOB_LIST_INCOMPLETE",
  "TOO_MANY_PAGES",
  "RESPONSE_SHAPE",
];
/** @type {readonly RetryFailureDetail["code"][]} */
export const retryFailureCodes = [
  "MISSING_INPUT",
  "LOOKUP_FAILED",
  "RESPONSE_SHAPE",
];
/** @type {readonly Refusal["code"][]} */
export const refusalCodes = [
  "RUN_NOT_COMPLETED",
  "LATER_ATTEMPT",
  "RUN_NOT_FAILED",
  "RECENT_RUN_NUMBER_UNREAD",
  "RUN_NOT_IN_RECENT",
  "NEWER_RUNS",
  "STRAY_ATTEMPT_JOBS",
  "GATE_NOT_FAILED",
  "OTHER_FAILURES",
  "NO_UNASSIGNED_MACOS",
  "CHANGED_BETWEEN_CHECKS",
];
/** @type {readonly Unwritten["code"][]} */
export const unwrittenCodes = ["SUMMARY_PATH_MISSING", "SUMMARY_WRITE_FAILED"];
/** @type {readonly GateNote["code"][]} */
export const gateNoteCodes = ["CODE_OUTPUT_UNKNOWN", "FILES_OUTPUT_UNKNOWN"];

/** GitHub API 조회가 판정에 쓸 기록을 주지 못했다. 글은 사람에게 보이는 안내이고, 시험은 `detail`로 가린다. */
export class LookupFailure extends Error {
  name = "LookupFailure";
  /** @param {LookupFailureDetail} detail */
  constructor(detail) {
    super(lookupFailureText(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 재시도 스크립트가 다시 돌릴지 판단하지 못했다. 글은 사람에게 보이는 안내이고, 시험은 `detail`로 가린다. */
export class RetryFailure extends Error {
  name = "RetryFailure";
  /** @param {RetryFailureDetail} detail */
  constructor(detail) {
    super(
      retryFailureText(detail),
      detail.code === "LOOKUP_FAILED" ? { cause: detail.cause } : undefined
    );
    this.code = detail.code;
    this.detail = detail;
  }
}

// 실행 컴퓨터를 받지 못한 job에 GitHub가 남기는 주석(실제 기록 run 48102620659·48145380708, level failure). 공개 API 계약은
// 아니므로 전체 문구가 같을 때만, 그리고 다른 두 표시(실행기 0·단계 빈 배열)와 함께일 때만 믿는다.
const notAcquired =
  "The job was not acquired by Runner of type hosted even after multiple attempts";
const requestTimeoutMs = 10_000;
// 끝나지 않고 멈춘 job이 판정 입력(needs.<job>.result)에 오는 값.
const stoppedResults = new Set(["cancelled", "abandoned"]);
// 판정 job(5분) 안에서 조회 전체가 끝나도록 둔 상한. 넘으면 남은 job은 "알 수 없음"이다.
const lookupDeadlineMs = 60_000;
// macOS 실행 컴퓨터만 자주 모자라 이 목록의 job만 미배정이면 다시 돌리고 건너뛴다.
// 이름은 workflow의 `runs-on: macos-latest` job과 같아야 한다(scripts/ci-test-gate.test.mjs).
export const macosJobs = ["runtime on macos-latest", "files / macos"];
export const gateJobName = "ci / test";
const passedConclusions = new Set(["success", "skipped"]);
export const recentRunCount = 20;

/**
 * @param {Failure[]} failures
 * @param {LookupContext} context
 * @returns {Promise<Row[]>}
 */
export async function classifyFailures(failures, context) {
  if (failures.length === 0) return [];
  context = {
    ...context,
    deadline: context.deadline ?? AbortSignal.timeout(lookupDeadlineMs),
  };
  let jobs;
  try {
    jobs = await listAttemptJobs(context);
  } catch (failure) {
    return unknownRows(failures, { code: "JOB_LIST_UNREAD", failure });
  }
  return classifyAgainst(failures, jobs, context);
}

/**
 * @param {(Omit<Failure, "result"> & { result?: string })[]} failures
 * @param {any[]} jobs
 * @returns {Promise<Row[]>}
 */
async function classifyAgainst(failures, jobs, context) {
  const attempt = Number(context.runAttempt);
  /** @type {Row[]} */
  const rows = [];
  for (const each of failures) {
    const matches = jobs.filter(
      (job) => job.name === each.name && job.run_attempt === attempt
    );
    if (matches.length !== 1) {
      rows.push({
        ...each,
        result: each.result ?? "",
        kind: "unknown",
        cause: { code: "JOB_RECORD_COUNT", attempt, count: matches.length },
      });
      continue;
    }
    const known = {
      ...each,
      result: each.result ?? matches[0].conclusion ?? "",
    };
    rows.push({ ...known, ...(await classifyJob(known, matches[0], context)) });
  }
  return rows;
}

/**
 * @param {Failure[]} failures
 * @param {RowCause} cause
 * @returns {Row[]}
 */
function unknownRows(failures, cause) {
  return failures.map((each) => ({ ...each, kind: "unknown", cause }));
}

/**
 * 실행기·단계 표시는 실제 기록에서 본 모양만 믿고, 값이 없거나 모양이 다르면 알 수 없음이다.
 * @returns {Promise<{ kind: Kind, cause: RowCause }>}
 */
async function classifyJob(failure, job, context) {
  const steps = Array.isArray(job.steps) ? job.steps : undefined;
  const runner =
    job.runner_id === 0
      ? "none"
      : Number.isSafeInteger(job.runner_id) && job.runner_id > 0
        ? "present"
        : undefined;
  if (!steps || !runner)
    return {
      kind: "unknown",
      cause: {
        code: "JOB_RECORD_MALFORMED",
        runnerId: job.runner_id,
        steps: job.steps,
      },
    };
  const ran = runner === "present" && steps.length > 0;
  if (failure.result === "failure") {
    const failed = steps.filter((step) => step.conclusion === "failure");
    if (job.conclusion === "failure" && ran && failed.length > 0)
      return {
        kind: "test",
        cause: {
          code: "FAILED_STEPS",
          steps: failed.map((step) => step.name),
        },
      };
    return {
      kind: "unknown",
      cause: { code: "NO_FAILED_STEP", failed: failed.length },
    };
  }
  // 실행 컴퓨터를 받지 못한 job은 판정 입력에 'abandoned'로 오기도 한다(run 44134168705). job 기록은 둘 다 cancelled다.
  if (!stoppedResults.has(failure.result) || job.conclusion !== "cancelled")
    return {
      kind: "unknown",
      cause: {
        code: "RESULT_MISMATCH",
        input: failure.result,
        record: job.conclusion,
      },
    };
  let notes;
  try {
    notes = await fetchAll(
      `${base(context)}/repos/${context.repository}/check-runs/${job.id}/annotations`,
      context
    );
  } catch (failure) {
    return { kind: "unknown", cause: { code: "NOTES_UNREAD", failure } };
  }
  if (!notes.every((each) => typeof each?.message === "string"))
    return { kind: "unknown", cause: { code: "NOTES_MALFORMED" } };
  const notAcquiredNote = notes.some(
    (each) =>
      each.annotation_level === "failure" && each.message === notAcquired
  );
  /** @type {RowCause} */
  const signs = { code: "SIGNS", runner, steps: steps.length, notAcquiredNote };
  if (runner === "none" && steps.length === 0 && notAcquiredNote)
    return { kind: "unassigned", cause: signs };
  // 실행기를 받아 단계가 돈 뒤 끊긴 job은 사람이 취소했거나 concurrency가 취소했다.
  if (ran && !notAcquiredNote) return { kind: "cancelled", cause: signs };
  return { kind: "unknown", cause: signs };
}

/**
 * 판정·건너뛰기·재실행 승인의 근거라 빠짐없이 한 번씩 왔을 때만 받고, 한 쪽(100개)을 넘는 실행은 거부한다.
 * @returns {Promise<any[]>}
 */
async function listAttemptJobs(context) {
  for (const key of ["repository", "runId", "runAttempt", "token"])
    if (!context[key]) throw new LookupFailure({ code: "MISSING_INPUT", key });
  const response = await request(
    `${base(context)}/repos/${context.repository}/actions/runs/${context.runId}/attempts/${context.runAttempt}/jobs?per_page=100`,
    context
  );
  const body = await response.json();
  const jobs = body?.jobs;
  if (!Array.isArray(jobs))
    throw new LookupFailure({ code: "JOB_LIST_INCOMPLETE", why: "NOT_ARRAY" });
  if (body.total_count !== jobs.length)
    throw new LookupFailure({
      code: "JOB_LIST_INCOMPLETE",
      why: "COUNT_MISMATCH",
      totalCount: body.total_count,
      count: jobs.length,
    });
  const ids = jobs.map((job) => job?.id);
  if (!ids.every(Number.isSafeInteger) || new Set(ids).size !== ids.length)
    throw new LookupFailure({ code: "JOB_LIST_INCOMPLETE", why: "BAD_IDS" });
  return jobs;
}

// 주석 조회만 쓴다: 덜 읽히면 미배정 주석을 못 찾아 "알 수 없음"(실패 쪽)이 되므로 개수를 맞춰 보지 않는다.
async function fetchAll(url, context) {
  const all = [];
  /** @type {string | undefined} */
  let next = `${url}?per_page=100&page=1`;
  for (let page = 0; next; page += 1) {
    if (page >= 50) throw new LookupFailure({ code: "TOO_MANY_PAGES" });
    const response = await request(next, context);
    const list = await response.json();
    if (!Array.isArray(list))
      throw new LookupFailure({ code: "RESPONSE_SHAPE" });
    all.push(...list);
    next = /<([^>]+)>;\s*rel="next"/.exec(
      response.headers.get("link") ?? ""
    )?.[1];
  }
  return all;
}

async function request(url, context, method = "GET") {
  const fetch = context.fetch ?? globalThis.fetch;
  const response = await fetch(url, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${context.token}`,
      "x-github-api-version": "2022-11-28",
    },
    signal: AbortSignal.any([
      context.deadline,
      AbortSignal.timeout(requestTimeoutMs),
    ]),
  });
  if (!response.ok)
    throw new LookupFailure({ code: "HTTP_STATUS", status: response.status });
  return response;
}

/** @param {Lookup} what */
async function lookup(what, work) {
  try {
    return await work();
  } catch (cause) {
    throw new RetryFailure({ code: "LOOKUP_FAILED", what, cause });
  }
}

const base = (context) =>
  (context.apiUrl || "https://api.github.com").replace(/\/$/, "");
const message = (error) =>
  error instanceof Error ? error.message : String(error);

const isUnassignedMacos = (row) =>
  macosJobs.includes(row.name) &&
  row.kind === "unassigned" &&
  row.expected === "success";

/** @type {(failures: Failure[], notes: GateNote[], context: LookupContext & { summary?: string }) => Promise<Verdict>} */
export async function judgeFailures(failures, notes, context) {
  // 이번 시도와 직전 시도의 조회가 시한 하나를 나눠 쓴다.
  context = {
    ...context,
    deadline: context.deadline ?? AbortSignal.timeout(lookupDeadlineMs),
  };
  let rows;
  try {
    rows = await classifyFailures(failures, context);
  } catch (failure) {
    rows = unknownRows(failures, { code: "CLASSIFY_FAILED", failure });
  }
  const attempt = Number(context.runAttempt);
  // 시도 번호를 읽지 못하면 첫 시도처럼 실패다.
  const candidates =
    Number.isInteger(attempt) && attempt >= 2
      ? rows.filter(isUnassignedMacos)
      : [];
  const previous = attempt - 1;
  let before;
  try {
    before = await classifyPrevious(candidates, previous, context);
  } catch (failure) {
    before = unknownRows(candidates, { code: "CLASSIFY_FAILED", failure });
  }
  /** @type {Unverified[]} */
  const unverified = [];
  /** @type {Row[]} */
  const failing = [];
  for (const row of rows) {
    const at = candidates.indexOf(row);
    if (at < 0) {
      failing.push(row);
      continue;
    }
    const earlier = before[at];
    if (earlier && isUnassignedMacos(earlier))
      unverified.push({ name: row.name, attempt, row, previous: earlier });
    else
      failing.push({ ...row, previous: { attempt: previous, row: earlier } });
  }
  const report = renderReport(failing, notes, unverified);
  /** @type {Unwritten | undefined} */
  let unwritten;
  try {
    if (context.summary) appendFileSync(context.summary, report);
    else if (unverified.length > 0)
      unwritten = { code: "SUMMARY_PATH_MISSING" };
  } catch (cause) {
    unwritten = { code: "SUMMARY_WRITE_FAILED", cause };
  }
  return {
    ok:
      notes.length === 0 &&
      failing.length === 0 &&
      !(unverified.length > 0 && unwritten),
    report,
    annotations: annotationLines({ unverified, unwritten }),
    failing,
    unverified,
    unwritten,
  };
}

/**
 * @param {Row[]} rows
 * @param {number} attempt
 * @returns {Promise<Row[]>}
 */
async function classifyPrevious(rows, attempt, context) {
  if (rows.length === 0) return [];
  const earlier = { ...context, runAttempt: String(attempt) };
  let jobs;
  try {
    jobs = await listAttemptJobs(earlier);
  } catch (failure) {
    return unknownRows(
      rows.map(({ name, expected }) => ({ name, result: "", expected })),
      { code: "JOB_LIST_UNREAD", failure }
    );
  }
  // 직전 시도의 결과는 판정 입력이 아니라 그 시도의 job 기록에서 온다(결과를 비워 넘긴다).
  return classifyAgainst(
    rows.map(({ name, expected }) => ({ name, expected })),
    jobs,
    earlier
  );
}

/**
 * 실행 상태는 이벤트가 아니라 지금의 API 기록으로 본다: 그사이 사람이 다시 돌렸으면 첫 시도가 아니다.
 * @param {Omit<LookupContext, "runAttempt">} context
 * @returns {Promise<RetryResult>}
 */
export async function retryUnassigned(context) {
  for (const key of ["repository", "runId", "token"])
    if (!context[key]) throw new RetryFailure({ code: "MISSING_INPUT", key });
  context = {
    ...context,
    deadline: context.deadline ?? AbortSignal.timeout(lookupDeadlineMs),
  };
  const runUrl = `${base(context)}/repos/${context.repository}/actions/runs/${context.runId}`;
  const notReady = await rerunRefusal(context);
  if (notReady) return refuse(notReady);
  const attemptContext = { ...context, runAttempt: "1" };
  const jobs = await lookup("JOB_LIST", () => listAttemptJobs(attemptContext));
  // 시도 번호가 다른 job을 거르면 그 job의 실패를 보지 못한 채 다시 돌리게 된다. 거르지 않고 거절한다.
  const strays = jobs.filter((job) => job.run_attempt !== 1);
  if (strays.length > 0)
    return refuse({
      code: "STRAY_ATTEMPT_JOBS",
      jobs: strays.map((job) => ({ name: job.name, attempt: job.run_attempt })),
    });
  const failures = jobs
    .filter((job) => !passedConclusions.has(job.conclusion))
    .map((job) => ({ name: job.name, expected: "success" }));
  const rows = await classifyAgainst(failures, jobs, attemptContext);
  const refused = retryRefusal(rows);
  if (refused) return refuse(refused);
  // 이 확인과 재실행 요청 사이의 틈은 남는다(GitHub API에 시도 번호를 조건으로 하는 재실행이 없다).
  const changed = await rerunRefusal(context);
  if (changed)
    return refuse({ code: "CHANGED_BETWEEN_CHECKS", refusal: changed });
  await lookup("RERUN_REQUEST", () =>
    request(`${runUrl}/rerun-failed-jobs`, context, "POST")
  );
  return {
    retried: true,
    jobs: rows.filter(isUnassignedMacos).map((row) => row.name),
  };
}

/**
 * 다시 돌릴 수 있으면 undefined, 아니면 거절 이유다.
 * @returns {Promise<Refusal | undefined>}
 */
async function rerunRefusal(context) {
  const repo = `${base(context)}/repos/${context.repository}`;
  const run = await lookup("RUN", async () =>
    (await request(`${repo}/actions/runs/${context.runId}`, context)).json()
  );
  if (run.status !== "completed")
    return { code: "RUN_NOT_COMPLETED", status: run.status };
  if (run.run_attempt !== 1)
    return { code: "LATER_ATTEMPT", attempt: run.run_attempt };
  // 실행 전체가 취소된 것(새 push가 concurrency로 대체 등)은 다시 돌리지 않는다.
  if (run.conclusion !== "failure")
    return { code: "RUN_NOT_FAILED", conclusion: run.conclusion };
  if (
    run.id !== Number(context.runId) ||
    typeof run.workflow_id !== "number" ||
    typeof run.head_branch !== "string" ||
    typeof run.event !== "string" ||
    !Number.isSafeInteger(run.run_number)
  )
    throw new RetryFailure({ code: "RESPONSE_SHAPE", what: "RUN" });
  // 같은 브랜치·이벤트에 더 새 실행이 있으면 다시 돌리지 않는다. 그 실행이 더 새 코드를 검증하고, 옛 실행을 다시 돌리면 같은
  // concurrency 묶음의 새 실행을 취소하거나 밀어낼 수 있다(재실행과 concurrency의 관계는 문서에 없다).
  const recent = await lookup("RECENT_RUNS", async () =>
    (
      await request(
        `${repo}/actions/workflows/${run.workflow_id}/runs?branch=${encodeURIComponent(run.head_branch)}&event=${encodeURIComponent(run.event)}&per_page=${recentRunCount}`,
        context
      )
    ).json()
  );
  if (!Array.isArray(recent.workflow_runs))
    throw new RetryFailure({ code: "RESPONSE_SHAPE", what: "RECENT_RUNS" });
  const runs = recent.workflow_runs;
  if (!runs.every((each) => Number.isSafeInteger(each?.run_number)))
    return { code: "RECENT_RUN_NUMBER_UNREAD" };
  if (!runs.some((each) => each.id === run.id))
    return { code: "RUN_NOT_IN_RECENT", count: recentRunCount };
  const newer = runs.filter((each) => each.run_number > run.run_number).length;
  if (newer > 0) return { code: "NEWER_RUNS", count: newer };
  return undefined;
}

/**
 * @param {Refusal} refusal
 * @returns {RetryResult}
 */
const refuse = (refusal) => ({ retried: false, refusal });

/**
 * 다시 돌리지 않을 이유가 없으면 undefined(다시 돌린다).
 * @param {Row[]} rows
 * @returns {Refusal | undefined}
 */
function retryRefusal(rows) {
  const gate = rows.find((row) => row.name === gateJobName);
  if (gate?.result !== "failure") return { code: "GATE_NOT_FAILED" };
  const others = rows.filter((row) => row !== gate);
  const blocking = others.filter((row) => !isUnassignedMacos(row));
  if (blocking.length > 0) return { code: "OTHER_FAILURES", rows: blocking };
  if (others.length === 0) return { code: "NO_UNASSIGNED_MACOS" };
  return undefined;
}

/** @param {LookupFailureDetail} detail */
function lookupFailureText(detail) {
  switch (detail.code) {
    case "MISSING_INPUT":
      return `${detail.key} 없음`;
    case "HTTP_STATUS":
      return `HTTP ${detail.status}`;
    case "JOB_LIST_INCOMPLETE":
      return `job 목록이 완전하지 않음: ${incompleteText(detail)}`;
    case "TOO_MANY_PAGES":
      return "쪽이 너무 많음";
    case "RESPONSE_SHAPE":
      return "예상과 다른 응답";
    default: {
      /** @type {never} */
      const unknown = detail;
      return unknown;
    }
  }
}

/** @param {Extract<LookupFailureDetail, { code: "JOB_LIST_INCOMPLETE" }>} detail */
function incompleteText(detail) {
  switch (detail.why) {
    case "NOT_ARRAY":
      return "jobs가 배열이 아님";
    case "COUNT_MISMATCH":
      return `total_count ${JSON.stringify(detail.totalCount) ?? "없음"}, jobs ${detail.count}개`;
    case "BAD_IDS":
      return "job id가 없거나 겹침";
    default: {
      /** @type {never} */
      const unknown = detail;
      return unknown;
    }
  }
}

/** @type {Record<Lookup, string>} */
const lookupLabels = {
  RUN: "실행 조회",
  RECENT_RUNS: "최근 실행 조회",
  JOB_LIST: "job 목록 조회",
  RERUN_REQUEST: "재실행 요청",
};

/** @param {RetryFailureDetail} detail */
function retryFailureText(detail) {
  switch (detail.code) {
    case "MISSING_INPUT":
      return `${detail.key} 없음`;
    case "LOOKUP_FAILED":
      return `${lookupLabels[detail.what]} 실패: ${message(detail.cause)}`;
    case "RESPONSE_SHAPE":
      return `${lookupLabels[detail.what]} 실패: 예상과 다른 응답`;
    default: {
      /** @type {never} */
      const unknown = detail;
      return unknown;
    }
  }
}

/**
 * 보고서 "근거" 칸의 글.
 * @param {RowCause} cause
 */
export function causeText(cause) {
  switch (cause.code) {
    case "FAILED_STEPS":
      return `실패한 단계: ${cause.steps.join(", ")}`;
    case "NO_FAILED_STEP":
      return `결과 failure, 실패한 단계 ${cause.failed}개`;
    case "JOB_LIST_UNREAD":
      return `job 목록 조회 실패: ${message(cause.failure)}`;
    case "JOB_RECORD_COUNT":
      return `시도 ${cause.attempt}의 job 기록 ${cause.count}개`;
    case "JOB_RECORD_MALFORMED":
      return `job 기록 모양이 다름: runner_id ${JSON.stringify(cause.runnerId) ?? "없음"}, steps ${JSON.stringify(cause.steps) ?? "없음"}`;
    case "RESULT_MISMATCH":
      return `판정 입력 '${cause.input}', job 기록 '${String(cause.record)}'`;
    case "NOTES_UNREAD":
      return `주석 조회 실패: ${message(cause.failure)}`;
    case "NOTES_MALFORMED":
      return "주석 모양이 다름: 문구가 없는 주석";
    case "SIGNS":
      return `실행기 ${cause.runner === "none" ? "없음" : "있음"}, 단계 ${cause.steps}개, 미배정 주석 ${cause.notAcquiredNote ? "있음" : "없음"}`;
    case "CLASSIFY_FAILED":
      return `분류 실패: ${message(cause.failure)}`;
    default: {
      /** @type {never} */
      const unknown = cause;
      return unknown;
    }
  }
}

/** @param {Row} row */
function reasonText(row) {
  const reason = causeText(row.cause);
  if (!row.previous) return reason;
  const { attempt, row: earlier } = row.previous;
  return `${reason}; 건너뛰지 않음: 직전 시도 ${attempt}의 결과는 ${earlier ? `${kindLabels[earlier.kind]}(${reasonText(earlier)})` : "분류 없음"}`;
}

/** @param {Refusal} refusal */
export function refusalText(refusal) {
  switch (refusal.code) {
    case "RUN_NOT_COMPLETED":
      return `실행이 끝나지 않음('${String(refusal.status)}')`;
    case "LATER_ATTEMPT":
      return `시도 ${String(refusal.attempt)}: 자동 재시도는 첫 시도에서만 한다`;
    case "RUN_NOT_FAILED":
      return `실행 결과 '${String(refusal.conclusion)}'`;
    case "RECENT_RUN_NUMBER_UNREAD":
      return "최근 실행의 run_number를 읽지 못함";
    case "RUN_NOT_IN_RECENT":
      return `최근 실행 ${refusal.count}개에 이 실행이 없음`;
    case "NEWER_RUNS":
      return `같은 브랜치·이벤트에 더 새 실행 ${refusal.count}개가 있음`;
    case "STRAY_ATTEMPT_JOBS":
      return `시도 1의 job 목록 모양이 다름: ${refusal.jobs.map((job) => `${String(job.name)}(시도 ${JSON.stringify(job.attempt) ?? "없음"})`).join(", ")}`;
    case "GATE_NOT_FAILED":
      return `${gateJobName}가 실패하지 않음`;
    case "OTHER_FAILURES":
      return `다른 실패: ${refusal.rows
        .map(
          (row) => `${row.name}(${kindLabels[row.kind]}: ${reasonText(row)})`
        )
        .join(", ")}`;
    case "NO_UNASSIGNED_MACOS":
      return "미배정 macOS job 없음";
    case "CHANGED_BETWEEN_CHECKS":
      return `확인 사이에 상태가 바뀜: ${refusalText(refusal.refusal)}`;
    default: {
      /** @type {never} */
      const unknown = refusal;
      return unknown;
    }
  }
}

const retryTitle = "macOS 미배정 재시도";

/**
 * 재시도 스크립트가 끝까지 판단했을 때 stdout에 내보내는 글 전체.
 * @param {RetryResult} result
 */
export const retryNotice = (result) =>
  `::notice title=${retryTitle}::${result.retried ? `실행 컴퓨터를 받지 못한 ${result.jobs.join(", ")}와 ${gateJobName}를 다시 돌림` : `다시 돌리지 않음: ${refusalText(result.refusal)}`}\n`;

/**
 * 재시도 스크립트가 판단하지 못하고 멈출 때 stdout에 내보내는 글 전체.
 * @param {RetryFailureDetail} detail
 */
export const retryError = (detail) =>
  `::error title=${retryTitle}::${retryFailureText(detail)}\n`;

/** @param {Unwritten} unwritten */
function unwrittenText(unwritten) {
  switch (unwritten.code) {
    case "SUMMARY_PATH_MISSING":
      return "job summary 경로 없음";
    case "SUMMARY_WRITE_FAILED":
      return `job summary를 쓰지 못함: ${message(unwritten.cause)}`;
    default: {
      /** @type {never} */
      const unknown = unwritten;
      return unknown;
    }
  }
}

/** @param {GateNote} note */
function noteText(note) {
  switch (note.code) {
    case "CODE_OUTPUT_UNKNOWN":
      return `unknown changes output: '${note.value}'`;
    case "FILES_OUTPUT_UNKNOWN":
      return `unknown files output: '${note.value}' (code '${note.codeValue}')`;
    default: {
      /** @type {never} */
      const unknown = note;
      return unknown;
    }
  }
}

const unverifiedLabel = "macOS 미검증(실행 컴퓨터 미배정 2회)";
/** @param {Unverified} each */
const bothUnassigned = (each) =>
  `시도 ${each.attempt - 1}·${each.attempt} 모두 미배정`;

/**
 * GitHub가 읽는 workflow 명령 줄(줄바꿈 없음). 건너뛴 job마다 경고, 표를 남기지 못했으면 그 까닭.
 * @param {{ unverified: Unverified[], unwritten: Unwritten | undefined }} verdict
 */
export function annotationLines({ unverified, unwritten }) {
  const lines = unverified.map(
    (each) =>
      `::warning title=macOS 미검증::${each.name}: ${unverifiedLabel}, ${bothUnassigned(each)}`
  );
  if (unwritten)
    lines.push(
      unverified.length > 0
        ? `::error title=macOS 미검증::미검증 표를 남기지 못함: ${unwrittenText(unwritten)}`
        : `::warning title=job summary::${unwrittenText(unwritten)}`
    );
  return lines;
}

/**
 * @param {Row[]} rows
 * @param {GateNote[]} [notes]
 * @param {Unverified[]} [unverified]
 */
export function renderReport(rows, notes = [], unverified = []) {
  const lines = ["## ci / test 실패 이유", ""];
  for (const note of notes) lines.push(`- ${noteText(note)}`);
  if (notes.length) lines.push("");
  if (rows.length > 0) {
    lines.push(
      "| job | 결과 | 기대 | 분류 | 근거 |",
      "| --- | --- | --- | --- | --- |"
    );
    for (const row of rows)
      lines.push(
        `| ${cell(row.name)} | ${cell(row.result || "없음")} | ${cell(row.expected)} | ${kindLabels[row.kind]} | ${cell(reasonText(row))} |`
      );
  } else if (notes.length === 0) lines.push("실패 없음");
  if (unverified.length > 0) {
    if (lines.at(-1) !== "") lines.push("");
    lines.push("## 미검증", "", "| job | 표시 | 근거 |", "| --- | --- | --- |");
    for (const each of unverified)
      lines.push(
        `| ${cell(each.name)} | ${cell(unverifiedLabel)} | ${cell(`${bothUnassigned(each)}. 시도 ${each.attempt}: ${reasonText(each.row)}; 시도 ${each.attempt - 1}: ${reasonText(each.previous)}`)} |`
      );
  }
  return `${lines.join("\n")}\n`;
}

const cell = (text) => String(text).replaceAll("|", "\\|").replace(/\s+/g, " ");

/** @param {Failure} each */
const failureLine = (each) =>
  `${each.name} did not finish as ${each.expected}: '${each.result}'\n`;

/**
 * 판정 스크립트(scripts/check-ci-test-gate.mjs)가 stderr로 내보내는 글 전체.
 * @param {Failure[]} failures
 * @param {GateNote[]} notes
 */
export const gateLog = (failures, notes) =>
  failures.map(failureLine).join("") +
  notes.map((note) => `${noteText(note)}\n`).join("");

/**
 * 판정 스크립트가 stdout으로 내보내는 글 전체. `pass`는 모든 job이 기대대로 끝났을 때의 changes 출력(code·files)이다.
 * @param {{ code: string, files: string } | undefined} pass
 * @param {Pick<Verdict, "report" | "annotations">} verdict
 */
export function gateOutput(pass, verdict) {
  const passLine = !pass
    ? ""
    : pass.code === "false"
      ? "Markdown-only change; tests skipped.\n"
      : pass.files === "true"
        ? "All test suites and file-system verifications passed.\n"
        : "All test suites passed; file-system verification not affected.\n";
  return `${passLine}${verdict.report}\n${verdict.annotations.map((line) => `${line}\n`).join("")}`;
}
