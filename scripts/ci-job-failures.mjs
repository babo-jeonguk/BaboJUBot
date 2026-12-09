// `ci / test` 판정이 실패로 센 job마다 실패 이유를 붙인다(#218). 분류는 설명이다. 판정을 바꾸는 분류는 하나뿐이다: 실행 컴퓨터를
// 받지 못한 macOS job(#321). 그 job은 첫 시도에서 실패이고(이 실패가 재시도 workflow를 깨운다), 직전 시도와 이번 시도 모두
// 미배정이면 실패에서 빼고 "미검증"으로 남긴다(judgeFailures). 재시도 workflow는 같은 분류로 첫 시도의 실패 job을 한 번만 다시 돌린다(retryUnassigned).
// 분류는 한 시도(run_attempt)의 job 기록과 그 check run 주석만 읽는다: 판정은 이번 시도와 (건너뛸지 볼 때) 직전 시도, 재시도는 시도 1.
// 조회가 실패하면 그 job은 "알 수 없음"이고 판정은 실패다.
// GitHub API 응답은 `fetch`로 주입받아 시험한다(scripts/ci-job-failures.test.mjs).
import { appendFileSync } from "node:fs";

export const kindLabels = {
  test: "시험 실패",
  unassigned: "실행 컴퓨터 미배정",
  cancelled: "취소",
  unknown: "알 수 없음",
};

/** @typedef {keyof typeof kindLabels} Kind */
/** @typedef {{ name: string, result: string, expected: string }} Failure 판정이 실패로 센 job */
/** @typedef {Failure & { kind: Kind, reason: string }} Row */

// 실행 컴퓨터를 받지 못한 job에 GitHub가 남기는 주석(실제 기록 run 48102620659·48145380708, level failure). 공개 API 계약은
// 아니므로 전체 문구가 같을 때만, 그리고 다른 두 표시(실행기 0·단계 빈 배열)와 함께일 때만 믿는다.
const notAcquired =
  "The job was not acquired by Runner of type hosted even after multiple attempts";
const requestTimeoutMs = 10_000;
// 끝나지 않고 멈춘 job이 판정 입력(needs.<job>.result)에 오는 값.
const stoppedResults = new Set(["cancelled", "abandoned"]);
// 판정 job(5분) 안에서 조회 전체가 끝나도록 둔 상한. 넘으면 남은 job은 "알 수 없음"이다.
const lookupDeadlineMs = 60_000;
// 실행 컴퓨터를 받지 못하면 한 번 다시 돌리고, 또 받지 못하면 미검증으로 건너뛰는 job(#321). macOS 실행 컴퓨터만 자주 모자란다.
// 이름은 workflow의 `runs-on: macos-latest` job과 같아야 한다(scripts/ci-test-gate.test.mjs).
export const macosJobs = ["runtime on macos-latest", "files / macos"];
// 각 시험 job의 결과를 판정하는 job. 재시도는 이 job과 미배정 macOS job만 실패한 첫 시도에서만 한다.
export const gateJobName = "ci / test";
// 끝난 job 가운데 실패가 아닌 결과. 나머지(failure·cancelled·timed_out 등)는 모두 실패로 센다.
const passedConclusions = new Set(["success", "skipped"]);
// 재시도 전에 이 실행이 같은 브랜치·이벤트의 가장 새 실행인지 볼 때 읽는 최근 실행 수. 그 안에 이 실행이 없으면 다시 돌리지 않는다.
const recentRunCount = 20;

/**
 * @param {Failure[]} failures 판정이 실패로 센 job
 * @param {{ apiUrl?: string, repository?: string, runId?: string, runAttempt?: string, token?: string,
 *   fetch?: typeof globalThis.fetch, deadline?: AbortSignal }} context 조회 전체 시한(`deadline`)은 시험이 신호로 넣는다. 기본은 60초다.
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
  } catch (error) {
    return unknownRows(failures, `job 목록 조회 실패: ${message(error)}`);
  }
  return classifyAgainst(failures, jobs, context);
}

/**
 * 이번 시도의 job 기록(`jobs`)으로 실패마다 이유를 붙인다. 판정 입력이 없는 실패(직전 시도)는 job 기록의 결론을 결과로 쓴다.
 * @param {(Omit<Failure, "result"> & { result?: string })[]} failures
 * @param {any[]} jobs
 * @returns {Promise<Row[]>}
 */
async function classifyAgainst(failures, jobs, context) {
  const attempt = Number(context.runAttempt);
  /** @type {Row[]} */
  const rows = [];
  for (const each of failures) {
    // 이전 시도의 같은 이름 job은 이번 판정의 근거가 아니다.
    const matches = jobs.filter(
      (job) => job.name === each.name && job.run_attempt === attempt
    );
    if (matches.length !== 1) {
      rows.push({
        ...each,
        result: each.result ?? "",
        kind: "unknown",
        reason: `시도 ${attempt}의 job 기록 ${matches.length}개`,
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
 * 분류하지 못한 실패를 "알 수 없음"으로 남긴다.
 * @param {Failure[]} failures
 * @param {string} reason
 * @returns {Row[]}
 */
export function unknownRows(failures, reason) {
  return failures.map((each) => ({ ...each, kind: "unknown", reason }));
}

/**
 * job 기록 하나를 실제로 본 모양과 견줘 분류한다. 실행기를 받지 못함은 `runner_id` 0·`steps` 빈 배열이고, 실행기를 받아 돎은
 * `runner_id` 양의 정수·`steps` 배열이다. 값이 없거나 모양이 다르면(누락·null·음수·문자열·객체) 어느 쪽 증거도 아니라 알 수 없음이다.
 * @returns {Promise<{ kind: Kind, reason: string }>}
 */
async function classifyJob(failure, job, context) {
  const steps = Array.isArray(job.steps) ? job.steps : undefined;
  const runner =
    job.runner_id === 0
      ? "없음"
      : Number.isSafeInteger(job.runner_id) && job.runner_id > 0
        ? "있음"
        : undefined;
  if (!steps || !runner)
    return {
      kind: "unknown",
      reason: `job 기록 모양이 다름: runner_id ${JSON.stringify(job.runner_id) ?? "없음"}, steps ${JSON.stringify(job.steps) ?? "없음"}`,
    };
  const ran = runner === "있음" && steps.length > 0;
  if (failure.result === "failure") {
    const failed = steps.filter((step) => step.conclusion === "failure");
    if (job.conclusion === "failure" && ran && failed.length > 0)
      return {
        kind: "test",
        reason: `실패한 단계: ${failed.map((step) => step.name).join(", ")}`,
      };
    return {
      kind: "unknown",
      reason: `결과 failure, 실패한 단계 ${failed.length}개`,
    };
  }
  // 실행 컴퓨터를 받지 못한 job은 판정 입력에 'abandoned'로 오기도 한다(run 44134168705). job 기록은 둘 다 cancelled다.
  if (!stoppedResults.has(failure.result) || job.conclusion !== "cancelled")
    return {
      kind: "unknown",
      reason: `판정 입력 '${failure.result}', job 기록 '${job.conclusion}'`,
    };
  let notes;
  try {
    notes = await fetchAll(
      `${base(context)}/repos/${context.repository}/check-runs/${job.id}/annotations`,
      context
    );
  } catch (error) {
    return { kind: "unknown", reason: `주석 조회 실패: ${message(error)}` };
  }
  if (!notes.every((each) => typeof each?.message === "string"))
    return { kind: "unknown", reason: "주석 모양이 다름: 문구가 없는 주석" };
  const hasNotAcquiredNote = notes.some(
    (each) =>
      each.annotation_level === "failure" && each.message === notAcquired
  );
  const signs = `실행기 ${runner}, 단계 ${steps.length}개, 미배정 주석 ${hasNotAcquiredNote ? "있음" : "없음"}`;
  if (runner === "없음" && steps.length === 0 && hasNotAcquiredNote)
    return { kind: "unassigned", reason: signs };
  // 실행기를 받아 단계가 돈 뒤 끊긴 job은 사람이 취소했거나 concurrency가 취소했다.
  // 미배정 표시가 일부만 있으면(예: 대기 중 취소돼 실행기·단계·주석이 모두 없음) 알 수 없음이다(#218).
  if (ran && !hasNotAcquiredNote) return { kind: "cancelled", reason: signs };
  return { kind: "unknown", reason: signs };
}

/**
 * 한 시도의 job 기록 전체. 판정·건너뛰기·재실행 승인의 근거라 빠짐없이 한 번씩 왔을 때만 받는다: 한 쪽(100개)만 읽고,
 * `total_count`가 받은 job 수와 같고 job `id`가 서로 다른 정수여야 한다. 아니면 원인과 함께 실패한다. 그래서 job이 100개를
 * 넘는 실행은 늘 거부된다(지금 CI는 21개).
 * @returns {Promise<any[]>}
 */
async function listAttemptJobs(context) {
  for (const key of ["repository", "runId", "runAttempt", "token"])
    if (!context[key]) throw new Error(`${key} 없음`);
  const response = await request(
    `${base(context)}/repos/${context.repository}/actions/runs/${context.runId}/attempts/${context.runAttempt}/jobs?per_page=100`,
    context
  );
  const body = await response.json();
  const jobs = body?.jobs;
  if (!Array.isArray(jobs))
    throw new Error("job 목록이 완전하지 않음: jobs가 배열이 아님");
  if (body.total_count !== jobs.length)
    throw new Error(
      `job 목록이 완전하지 않음: total_count ${JSON.stringify(body.total_count) ?? "없음"}, jobs ${jobs.length}개`
    );
  const ids = jobs.map((job) => job?.id);
  if (!ids.every(Number.isSafeInteger) || new Set(ids).size !== ids.length)
    throw new Error("job 목록이 완전하지 않음: job id가 없거나 겹침");
  return jobs;
}

// 모든 쪽을 읽는다. 다음 쪽은 GitHub가 준 Link 헤더의 rel="next"를 따른다. 주석 조회만 쓴다: 덜 읽히면 미배정 주석을 못 찾아
// "알 수 없음"(실패 쪽)이 되므로 개수를 맞춰 보지 않는다.
async function fetchAll(url, context) {
  const all = [];
  /** @type {string | undefined} */
  let next = `${url}?per_page=100&page=1`;
  for (let page = 0; next; page += 1) {
    if (page >= 50) throw new Error("쪽이 너무 많음");
    const response = await request(next, context);
    const list = await response.json();
    if (!Array.isArray(list)) throw new Error("예상과 다른 응답");
    all.push(...list);
    next = /<([^>]+)>;\s*rel="next"/.exec(
      response.headers.get("link") ?? ""
    )?.[1];
  }
  return all;
}

/** GitHub API 요청 하나. 성공(2xx)이 아니면 상태 코드와 함께 실패한다. 요청마다의 시한과 조회 전체의 시한(`deadline`)을 함께 건다. */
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
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}

/** 실패마다 원인을 붙여 다시 던진다. 어느 조회가 실패했는지 남긴다. */
async function lookup(what, work) {
  try {
    return await work();
  } catch (error) {
    throw new Error(`${what} 실패: ${message(error)}`, { cause: error });
  }
}

const base = (context) =>
  (context.apiUrl || "https://api.github.com").replace(/\/$/, "");
const message = (error) =>
  error instanceof Error ? error.message : String(error);

// 건너뛴 job의 표시(#321 문구 그대로). 시도 번호는 근거 칸과 경고 본문에 따로 둔다.
const unverifiedLabel = "macOS 미검증(실행 컴퓨터 미배정 2회)";

/** 실행 컴퓨터를 받지 못한 macOS job. 시험 job으로 성공이 기대됐을 때만이다. */
const isUnassignedMacos = (row) =>
  macosJobs.includes(row.name) &&
  row.kind === "unassigned" &&
  row.expected === "success";

/**
 * `ci / test`의 판정. 판정 입력이 실패로 센 job(`failures`)과 job이 아닌 이유(`notes`)를 받아 분류한다. 직전 시도와 이번 시도
 * 모두 실행 컴퓨터를 받지 못한 macOS job만 실패에서 빼 미검증으로 남긴다(#321). 첫 시도의 미배정은 실패다(그 실패가 재시도
 * workflow를 깨운다). 직전 시도가 미배정이 아니었거나(시험 실패 뒤 사람이 다시 돌린 경우 등) 확인하지 못하면 건너뛰지 않는다.
 * 그 밖의 실패·알 수 없음·조회 실패는 모두 실패다. 표는 job summary 파일(`summary`)에도 쓴다. 미검증으로 건너뛴 job은 표와
 * 경고 주석 둘 다에 남아야 통과다(#321): 건너뛴 job이 있는데 표를 쓰지 못하면(경로 없음·쓰기 실패) 원인과 함께 실패다.
 * 건너뛴 job이 없으면 표는 판정을 바꾸지 않아 쓰지 못해도 경고만 남긴다.
 * @param {Failure[]} failures
 * @param {string[]} notes
 * @param {Parameters<typeof classifyFailures>[1] & { summary?: string }} context `runAttempt`는 이번 시도 번호
 *   (GITHUB_RUN_ATTEMPT), `summary`는 job summary 파일 경로(GITHUB_STEP_SUMMARY)다.
 * @returns {Promise<{ ok: boolean, report: string, annotations: string[] }>} `annotations`는 로그에 쓸 GitHub 주석 명령이다.
 */
export async function judgeFailures(failures, notes, context) {
  // 이번 시도와 직전 시도의 조회가 시한 하나를 나눠 쓴다.
  context = {
    ...context,
    deadline: context.deadline ?? AbortSignal.timeout(lookupDeadlineMs),
  };
  let rows;
  try {
    rows = await classifyFailures(failures, context);
  } catch (error) {
    rows = unknownRows(failures, `분류 실패: ${message(error)}`);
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
  } catch (error) {
    before = unknownRows(candidates, `분류 실패: ${message(error)}`);
  }
  const both = `시도 ${previous}·${attempt} 모두 미배정`;
  /** @type {{ name: string, label: string, reason: string }[]} */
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
      unverified.push({
        name: row.name,
        label: unverifiedLabel,
        reason: `${both}. 시도 ${attempt}: ${row.reason}; 시도 ${previous}: ${earlier.reason}`,
      });
    else
      failing.push({
        ...row,
        reason: `${row.reason}; 건너뛰지 않음: 직전 시도 ${previous}의 결과는 ${earlier ? `${kindLabels[earlier.kind]}(${earlier.reason})` : "분류 없음"}`,
      });
  }
  const report = renderReport(failing, notes, unverified);
  const annotations = unverified.map(
    (each) =>
      `::warning title=macOS 미검증::${each.name}: ${each.label}, ${both}`
  );
  const mustRecord = unverified.length > 0;
  let unwritten;
  try {
    if (context.summary) appendFileSync(context.summary, report);
    else if (mustRecord) unwritten = "job summary 경로 없음";
  } catch (error) {
    unwritten = `job summary를 쓰지 못함: ${message(error)}`;
  }
  if (unwritten)
    annotations.push(
      mustRecord
        ? `::error title=macOS 미검증::미검증 표를 남기지 못함: ${unwritten}`
        : `::warning title=job summary::${unwritten}`
    );
  return {
    ok:
      notes.length === 0 && failing.length === 0 && !(mustRecord && unwritten),
    report,
    annotations,
  };
}

/**
 * 이번 시도에서 미배정인 macOS job(`rows`)이 직전 시도(`attempt`)에 어떻게 끝났는지 같은 분류로 읽는다. 순서는 `rows`와 같다.
 * 미배정 행이 없으면 아무것도 묻지 않는다. 목록 조회가 실패하면 모두 "알 수 없음"이다.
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
  } catch (error) {
    return unknownRows(
      rows.map(({ name, expected }) => ({ name, result: "", expected })),
      `job 목록 조회 실패: ${message(error)}`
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
 * CI 실행 하나(`runId`)가 첫 시도에서 실행 컴퓨터를 받지 못한 macOS job 때문에만 실패했으면 실패한 job(과 그 결과를 받는
 * `ci / test`)을 한 번 다시 돌린다(#321). 다시 돌리지 않는 경우는 이유와 함께 돌려준다. 조회나 재실행 요청이 실패하면 원인과 함께
 * 실패한다(다시 돌리지 않는다). 실행 상태는 이벤트가 아니라 지금의 API 기록으로 본다: 그사이 사람이 다시 돌렸으면 첫 시도가 아니다.
 * 그 확인(`rerunRefusal`)은 분류 전과 재실행 요청 직전에 두 번 한다.
 * @param {{ apiUrl?: string, repository?: string, runId?: string, token?: string,
 *   fetch?: typeof globalThis.fetch, deadline?: AbortSignal }} context 조회 전체 시한(`deadline`)의 기본은 60초다.
 * @returns {Promise<{ retried: boolean, reason: string }>}
 */
export async function retryUnassigned(context) {
  for (const key of ["repository", "runId", "token"])
    if (!context[key]) throw new Error(`${key} 없음`);
  context = {
    ...context,
    deadline: context.deadline ?? AbortSignal.timeout(lookupDeadlineMs),
  };
  const runUrl = `${base(context)}/repos/${context.repository}/actions/runs/${context.runId}`;
  const notReady = await rerunRefusal(context);
  if (notReady) return refuse(notReady);
  const attemptContext = { ...context, runAttempt: "1" };
  const jobs = await lookup("job 목록 조회", () =>
    listAttemptJobs(attemptContext)
  );
  // 시도 번호가 다른 job을 거르면 그 job의 실패를 보지 못한 채 다시 돌리게 된다. 거르지 않고 거절한다.
  const strays = jobs.filter((job) => job.run_attempt !== 1);
  if (strays.length > 0)
    return refuse(
      `시도 1의 job 목록 모양이 다름: ${strays.map((job) => `${job.name}(시도 ${JSON.stringify(job.run_attempt) ?? "없음"})`).join(", ")}`
    );
  const failures = jobs
    .filter((job) => !passedConclusions.has(job.conclusion))
    .map((job) => ({ name: job.name, expected: "success" }));
  const rows = await classifyAgainst(failures, jobs, attemptContext);
  const refused = retryRefusal(rows);
  if (refused) return refuse(refused);
  // 분류하는 사이에 사람이 다시 돌렸거나 더 새 실행이 생겼으면 다시 돌리지 않는다. 이 확인과 재실행 요청 사이의 틈은 남는다
  // (GitHub API에 시도 번호를 조건으로 하는 재실행이 없다).
  const changed = await rerunRefusal(context);
  if (changed) return refuse(`확인 사이에 상태가 바뀜: ${changed}`);
  await lookup("재실행 요청", () =>
    request(`${runUrl}/rerun-failed-jobs`, context, "POST")
  );
  const names = rows.filter(isUnassignedMacos).map((row) => row.name);
  return {
    retried: true,
    reason: `실행 컴퓨터를 받지 못한 ${names.join(", ")}와 ${gateJobName}를 다시 돌림`,
  };
}

/**
 * 실행(`context.runId`)이 지금 다시 돌릴 수 있는 상태인지 API 기록으로 본다: 끝났고, 첫 시도이고, 결과가 failure이고, 같은
 * workflow·브랜치·이벤트에서 `run_number`가 가장 크다(목록 순서는 믿지 않는다). 아니면 거절 이유를, 맞으면 undefined를 돌려준다.
 * 조회가 실패하거나 실행 응답의 모양이 다르면 원인과 함께 실패한다. 재시도는 분류 전과 재실행 요청 직전에 이 확인을 두 번 부른다.
 * @returns {Promise<string | undefined>}
 */
async function rerunRefusal(context) {
  const repo = `${base(context)}/repos/${context.repository}`;
  const run = await lookup("실행 조회", async () =>
    (await request(`${repo}/actions/runs/${context.runId}`, context)).json()
  );
  if (run.status !== "completed") return `실행이 끝나지 않음('${run.status}')`;
  if (run.run_attempt !== 1)
    return `시도 ${run.run_attempt}: 자동 재시도는 첫 시도에서만 한다`;
  // 실행 전체가 취소된 것(새 push가 concurrency로 대체 등)은 다시 돌리지 않는다.
  if (run.conclusion !== "failure") return `실행 결과 '${run.conclusion}'`;
  if (
    run.id !== Number(context.runId) ||
    typeof run.workflow_id !== "number" ||
    typeof run.head_branch !== "string" ||
    typeof run.event !== "string" ||
    !Number.isSafeInteger(run.run_number)
  )
    throw new Error("실행 조회 실패: 예상과 다른 응답");
  // 같은 브랜치·이벤트에 더 새 실행이 있으면 다시 돌리지 않는다. 그 실행이 더 새 코드를 검증하고, 옛 실행을 다시 돌리면 같은
  // concurrency 묶음의 새 실행을 취소하거나 밀어낼 수 있다(재실행과 concurrency의 관계는 문서에 없다).
  const recent = await lookup("최근 실행 조회", async () =>
    (
      await request(
        `${repo}/actions/workflows/${run.workflow_id}/runs?branch=${encodeURIComponent(run.head_branch)}&event=${encodeURIComponent(run.event)}&per_page=${recentRunCount}`,
        context
      )
    ).json()
  );
  if (!Array.isArray(recent.workflow_runs))
    throw new Error("최근 실행 조회 실패: 예상과 다른 응답");
  const runs = recent.workflow_runs;
  if (!runs.every((each) => Number.isSafeInteger(each?.run_number)))
    return "최근 실행의 run_number를 읽지 못함";
  if (!runs.some((each) => each.id === run.id))
    return `최근 실행 ${recentRunCount}개에 이 실행이 없음`;
  const newer = runs.filter((each) => each.run_number > run.run_number).length;
  if (newer > 0) return `같은 브랜치·이벤트에 더 새 실행 ${newer}개가 있음`;
  return undefined;
}

const refuse = (reason) => ({ retried: false, reason });

/** 첫 시도의 실패 job 분류(`rows`)로 다시 돌리지 않을 이유를 찾는다. 없으면 undefined(다시 돌린다). */
function retryRefusal(rows) {
  const gate = rows.find((row) => row.name === gateJobName);
  if (gate?.result !== "failure") return `${gateJobName}가 실패하지 않음`;
  const others = rows.filter((row) => row !== gate);
  const blocking = others.filter((row) => !isUnassignedMacos(row));
  if (blocking.length > 0)
    return `다른 실패: ${blocking
      .map((row) => `${row.name}(${kindLabels[row.kind]}: ${row.reason})`)
      .join(", ")}`;
  if (others.length === 0) return "미배정 macOS job 없음";
  return undefined;
}

/**
 * 판정 job 로그와 job summary에 함께 쓰는 표. 실패가 없으면 "실패 없음"이다. 미검증으로 건너뛴 job(`unverified`)은 따로 표로 남긴다.
 * @param {Row[]} rows
 * @param {string[]} [notes]
 * @param {{ name: string, label: string, reason: string }[]} [unverified]
 */
export function renderReport(rows, notes = [], unverified = []) {
  const lines = ["## ci / test 실패 이유", ""];
  for (const note of notes) lines.push(`- ${note}`);
  if (notes.length) lines.push("");
  if (rows.length > 0) {
    lines.push(
      "| job | 결과 | 기대 | 분류 | 근거 |",
      "| --- | --- | --- | --- | --- |"
    );
    for (const row of rows)
      lines.push(
        `| ${cell(row.name)} | ${cell(row.result || "없음")} | ${cell(row.expected)} | ${kindLabels[row.kind]} | ${cell(row.reason)} |`
      );
  } else if (notes.length === 0) lines.push("실패 없음");
  if (unverified.length > 0) {
    if (lines.at(-1) !== "") lines.push("");
    lines.push("## 미검증", "", "| job | 표시 | 근거 |", "| --- | --- | --- |");
    for (const each of unverified)
      lines.push(
        `| ${cell(each.name)} | ${cell(each.label)} | ${cell(each.reason)} |`
      );
  }
  return `${lines.join("\n")}\n`;
}

const cell = (text) => String(text).replaceAll("|", "\\|").replace(/\s+/g, " ");
