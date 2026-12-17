// 사용: node scripts/file-boundary-report.mjs --require NTFS,FAT32,SMB [--reports <folder>]
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterOutput } from "./exit-after-output.ts";

export const caseIds = [
  ...Array.from({ length: 37 }, (_, i) => `C${String(i + 1).padStart(2, "0")}`),
  "F3",
];
/** 결함·차이 F1–F6을 확인하는 사례. */
export const findings = {
  F1: "C33",
  F2: "C32",
  F3: "F3",
  F4: "C36",
  F5: "C15",
  F6: "C14",
};
export const accepted = new Set(["pass", "limitation", "n/a"]);
// 사례 결과는 결과 파일에서 온다. 일반 객체로 찾으면 물려받은 이름이 걸리므로 Map으로 찾고 모은다.
const marks = new Map([
  ["pass", "✅ pass"],
  ["limitation", "⚠️ limitation"],
  ["n/a", "➖ n/a"],
  ["unverified", "❓ unverified"],
  ["defect", "❌ defect"],
  ["missing", "❌ not run"],
]);

/** @typedef {{ code: "NO_RUN_RECORD" } | { code: "RUN_ERROR", message: string } | { code: "TESTS_EXIT", exitCode: number } | { code: "NO_TEST_REPORT" } | { code: "FAILED_TESTS", count: number } | { code: "ENVIRONMENT_UNKNOWN" } | { code: "CASE_NOT_ACCEPTED", id: string, outcome: string, detail: string | undefined }} SummaryProblem */

/** @type {readonly SummaryProblem["code"][]} */
export const problemCodes = [
  "NO_RUN_RECORD",
  "RUN_ERROR",
  "TESTS_EXIT",
  "NO_TEST_REPORT",
  "FAILED_TESTS",
  "ENVIRONMENT_UNKNOWN",
  "CASE_NOT_ACCEPTED",
];

/** @param {SummaryProblem} problem */
export function problemText(problem) {
  switch (problem.code) {
    case "NO_RUN_RECORD":
      return "no run record";
    case "RUN_ERROR":
      return problem.message;
    case "TESTS_EXIT":
      return `tests exited with ${problem.exitCode}`;
    case "NO_TEST_REPORT":
      return "no test report";
    case "FAILED_TESTS":
      return `${problem.count} failed tests`;
    case "ENVIRONMENT_UNKNOWN":
      return "environment not identified";
    case "CASE_NOT_ACCEPTED":
      return `${problem.id} ${problem.outcome}${problem.detail ? `: ${problem.detail}` : ""}`;
    default: {
      /** @type {never} */
      const unknown = problem;
      return unknown;
    }
  }
}

/** @param {readonly string[]} volumes */
export const failedLine = (volumes) =>
  `file boundary verification failed on ${volumes.join(", ")}`;

export function summarize(volume, meta, report) {
  const problems = [];
  const outcomes = new Map();
  let environment;
  if (!meta) problems.push({ code: "NO_RUN_RECORD" });
  else if (meta.error)
    problems.push({ code: "RUN_ERROR", message: meta.error });
  else if (meta.exitCode !== 0)
    problems.push({ code: "TESTS_EXIT", exitCode: meta.exitCode });
  if (!report) problems.push({ code: "NO_TEST_REPORT" });
  const failures = [];
  for (const file of report?.testResults ?? [])
    for (const test of file.assertionResults ?? []) {
      environment ??= test.meta?.environment;
      const id = test.title.match(/^(C\d{2}|F\d|ENV)\b/)?.[1];
      if (test.status === "failed") {
        failures.push(
          `${path.basename(file.name)} › ${test.title}: ${(test.failureMessages?.[0] ?? "").split("\n")[0]}`
        );
        if (id)
          outcomes.set(id, {
            outcome: "defect",
            detail: (test.failureMessages?.[0] ?? "").split("\n")[0],
            source: "failure",
          });
        continue;
      }
      for (const note of test.meta?.cases ?? [])
        if (!outcomes.has(note.id))
          outcomes.set(note.id, {
            outcome: note.outcome,
            detail: note.detail,
            source: "recorded",
          });
      if (id && id !== "ENV" && !outcomes.has(id))
        outcomes.set(id, {
          outcome: test.status === "passed" ? "missing" : "unverified",
          detail: `test ${test.status} without a recorded outcome`,
          source: "status",
        });
    }
  if (report && report.numFailedTests > 0)
    problems.push({ code: "FAILED_TESTS", count: report.numFailedTests });
  if (report && !environment) problems.push({ code: "ENVIRONMENT_UNKNOWN" });
  for (const id of caseIds) {
    if (!outcomes.has(id))
      outcomes.set(id, {
        outcome: "missing",
        detail: "not run",
        source: "absent",
      });
    const { outcome, detail } = outcomes.get(id);
    if (!accepted.has(outcome))
      problems.push({ code: "CASE_NOT_ACCEPTED", id, outcome, detail });
  }
  return {
    volume,
    environment,
    meta,
    totals: report
      ? {
          passed: report.numPassedTests,
          failed: report.numFailedTests,
          skipped: report.numPendingTests + (report.numTodoTests ?? 0),
          total: report.numTotalTests,
        }
      : undefined,
    outcomes: Object.fromEntries(outcomes),
    failures,
    problems,
  };
}

export function render(summaries) {
  const lines = ["## File boundary verification", ""];
  lines.push(
    "| Volume | OS | File system | Case-sensitive | NFD finds NFC | Links | Hard links | dev / ino / nlink | Tests | Time |"
  );
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const s of summaries) {
    const e = s.environment ?? {};
    lines.push(
      `| ${s.volume} | ${e.platform ?? "?"} ${e.release ?? ""} · Node ${e.node ?? "?"} | ${s.meta?.fileSystem ?? "?"} | ${e.caseSensitive ?? "?"} | ${e.normalizationInsensitive ?? "?"} | ${e.symlink ?? "?"} | ${e.hardLink ?? "?"} | ${e.file ? `${e.file.dev} / ${e.file.ino} / ${e.file.nlink}` : "?"} | ${s.totals ? `${s.totals.passed} passed, ${s.totals.failed} failed, ${s.totals.skipped} skipped` : "none"} | ${s.meta?.seconds ?? "?"}s |`
    );
  }
  lines.push("", `| Case | ${summaries.map((s) => s.volume).join(" | ")} |`);
  lines.push(`| --- | ${summaries.map(() => "---").join(" | ")} |`);
  for (const id of caseIds)
    lines.push(
      `| ${id} | ${summaries.map((s) => marks.get(s.outcomes[id].outcome)).join(" | ")} |`
    );
  for (const [finding, id] of Object.entries(findings))
    lines.push(
      `| ${finding} (${id}) | ${summaries.map((s) => marks.get(s.outcomes[id].outcome)).join(" | ")} |`
    );
  lines.push(
    "",
    "| Count | " + summaries.map((s) => s.volume).join(" | ") + " |"
  );
  lines.push(`| --- | ${summaries.map(() => "---").join(" | ")} |`);
  for (const [outcome, mark] of marks)
    lines.push(
      `| ${mark} | ${summaries.map((s) => caseIds.filter((id) => s.outcomes[id].outcome === outcome).length).join(" | ")} |`
    );
  lines.push("", "### Notes");
  for (const s of summaries) {
    lines.push(
      "",
      `**${s.volume}** — \`${s.meta?.dir ?? ""}\` · ${s.meta?.sha ?? ""}`
    );
    for (const problem of s.problems)
      lines.push(`- ❌ ${problemText(problem)}`);
    for (const failure of s.failures) lines.push(`- ❌ ${failure}`);
    for (const id of caseIds) {
      const { outcome, detail } = s.outcomes[id];
      if (detail) lines.push(`- ${id} ${marks.get(outcome)}: ${detail}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const option = (name) => {
    const at = process.argv.indexOf(`--${name}`);
    return at === -1 ? undefined : process.argv[at + 1];
  };
  const folder =
    option("reports") ??
    fileURLToPath(new URL("../file-boundary-reports", import.meta.url));
  const required = (option("require") ?? "").split(",").filter(Boolean);
  if (required.length === 0) {
    console.error("usage: --require <volume,...>");
    process.exit(await afterOutput(2));
  }
  const load = (file) =>
    existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
  const summaries = required.map((volume) =>
    summarize(
      volume,
      load(path.join(folder, `${volume}.meta.json`)),
      load(path.join(folder, `${volume}.json`))
    )
  );
  const markdown = render(summaries);
  writeFileSync(path.join(folder, "summary.md"), markdown);
  writeFileSync(
    path.join(folder, "summary.json"),
    JSON.stringify(summaries, null, 2)
  );
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
  console.log(markdown);
  const failed = summaries.filter(
    (s) => s.problems.length > 0 || s.failures.length > 0
  );
  if (failed.length > 0) {
    console.error(failedLine(failed.map((s) => s.volume)));
    process.exitCode = 1;
  }
}
