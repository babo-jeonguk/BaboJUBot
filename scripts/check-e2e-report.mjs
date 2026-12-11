// Playwright 종료 코드만으로는 테스트가 하나도 돌지 않음, 예상 밖 건너뜀, test.fail로 감춘 실패, spec이 통째로 빠짐을 알 수 없다.
import { globSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { codeFormats } from "./test-files.mjs";
import { afterOutput } from "./exit-after-output.ts";

/** CI는 Linux job과 Windows shard job에서 E2E를 돈다. */
const systems = ["linux", "windows"];

/** `file`은 E2E 폴더 기준 `/` 경로다. */
export const allowedSkips = [
  {
    systems,
    file: "research-map-perf.spec.ts",
    title:
      "research map performance across node counts, secondary link ratios and widths",
    reason: "MAP_PERF=1일 때만 측정한다",
  },
  {
    systems: ["windows"],
    file: "support/server-process.spec.ts",
    title:
      "a server that ends before it is ready and whose folder cannot be removed reports both failures",
    reason: "Windows에서는 폴더 권한으로 삭제를 막을 수 없다",
  },
];

const e2eFolder = fileURLToPath(new URL("../apps/web/e2e/", import.meta.url));

// 실행해야 하는 spec. playwright.config.ts의 testDir `e2e`에서 Playwright 기본 testMatch(`**/*.@(spec|test).?(c|m)[jt]s?(x)`)가
// 모으는 파일과 같은 범위를 codeFormats로 고른다.
export function expectedSpecs() {
  return globSync(`**/*.{spec,test}.${codeFormats}`, { cwd: e2eFolder })
    .map((file) => file.replaceAll("\\", "/"))
    .sort();
}

/** 보고서의 파일 경로(testDir 기준, Windows는 `\\`일 수 있음)를 `/`로 맞춘다. */
const normalized = (file) => (file ?? "").replaceAll("\\", "/");

const allowedSkip = (t, os) =>
  t.status === "skipped" &&
  t.expectedStatus === "skipped" &&
  allowedSkips.some(
    (skip) =>
      skip.systems.includes(os) &&
      t.file === skip.file &&
      t.title === skip.title &&
      t.skipReasons.includes(skip.reason)
  );

/** 실패 예정(test.fail) 시험은 실패해도 결과 상태가 expected라서 기대 상태와 주석을 함께 본다. */
const passed = (t) =>
  t.status === "expected" &&
  t.expectedStatus === "passed" &&
  !t.annotationTypes.includes("fail");

function collect(suites, out = []) {
  for (const suite of suites ?? []) {
    for (const spec of suite.specs ?? [])
      for (const test of spec.tests ?? []) {
        const annotations = test.annotations ?? [];
        out.push({
          file: normalized(spec.file ?? suite.file),
          title: spec.title,
          status: test.status,
          expectedStatus: test.expectedStatus,
          annotationTypes: annotations.map((a) => a.type),
          skipReasons: annotations
            .filter((a) => a.type === "skip")
            .map((a) => a.description ?? ""),
        });
      }
    collect(suite.suites, out);
  }
  return out;
}

function specKeys(suites, out = new Set()) {
  for (const suite of suites ?? []) {
    for (const spec of suite.specs ?? [])
      out.add(
        `${normalized(spec.file ?? suite.file)}:${spec.line}:${spec.column} › ${spec.title}`
      );
    specKeys(suite.suites, out);
  }
  return out;
}

function problemOf(t, os) {
  const name = `${t.file} › ${t.title}`;
  if (t.status === "unexpected") return `failed: ${name}`;
  if (t.status === "flaky") return `flaky: ${name}`;
  if (t.status === "skipped")
    return allowedSkip(t, os)
      ? undefined
      : `unexpected skip on ${os}: ${name} (${t.skipReasons.join("; ") || "no reason"})`;
  if (t.status !== "expected") return `unknown status ${t.status}: ${name}`;
  if (t.expectedStatus !== "passed" || t.annotationTypes.includes("fail"))
    return `expected status "${t.expectedStatus}"${t.annotationTypes.includes("fail") ? " (test.fail)" : ""} instead of "passed": ${name}`;
  return undefined;
}

export function judge(report, { os, specs }) {
  if (!systems.includes(os))
    throw new Error(`unknown system "${os}" (one of ${systems.join(", ")})`);
  const tests = collect(report.suites);
  const count = (status) => tests.filter((t) => t.status === status).length;
  const summary = {
    total: tests.length,
    passed: tests.filter(passed).length,
    failed: count("unexpected"),
    flaky: count("flaky"),
    skipped: count("skipped"),
  };
  const problems = [];
  for (const error of report.errors ?? [])
    problems.push(`run error: ${error.message ?? JSON.stringify(error)}`);
  if (tests.length === 0) problems.push("no E2E test ran");
  for (const t of tests) {
    const problem = problemOf(t, os);
    if (problem) problems.push(problem);
  }
  for (const spec of specs) {
    const own = tests.filter((t) => t.file === spec);
    const onlyAllowedSkips =
      own.length > 0 && own.every((t) => allowedSkip(t, os));
    if (!onlyAllowedSkips && !own.some(passed))
      problems.push(
        own.length === 0
          ? `expected spec did not run: ${spec}`
          : `expected spec passed no test: ${spec}`
      );
  }
  for (const file of new Set(tests.map((t) => t.file)))
    if (!specs.includes(file))
      problems.push(`spec outside the E2E folder's specs: ${file}`);
  const skips = tests
    .filter((t) => t.status === "skipped")
    .map((t) => `${t.file} › ${t.title}: ${t.skipReasons.join("; ")}`);
  return { summary, skips, problems };
}

/**
 * shard 번호·겹친 spec·통과 없는 shard를 실행 오류로 본다: 같은 보고서를 두 번 넘기거나 두 job이 같은 절반을 돌면
 * 나머지 절반이 빠지고, 허용된 건너뜀만 있는 shard는 아무것도 확인하지 않았다.
 */
export function combine(reports) {
  const errors = reports.flatMap((report) => report.errors ?? []);
  if (reports.length > 1) {
    const shards = reports.map((report) => report.config?.shard);
    const numbers = new Set(shards.map((shard) => shard?.current));
    if (
      shards.some((shard) => shard?.total !== reports.length) ||
      numbers.size !== reports.length ||
      [...numbers].some((n) => !(n >= 1 && n <= reports.length))
    )
      errors.push({
        message: `shard reports are not shards 1-${reports.length} of one split: ${JSON.stringify(shards)}`,
      });
    reports.forEach((report, index) => {
      if (!collect(report.suites).some(passed))
        errors.push({ message: `shard report ${index + 1} passed no test` });
    });
    const seen = new Set();
    const duplicated = new Set();
    for (const report of reports)
      for (const key of specKeys(report.suites))
        if (seen.has(key)) duplicated.add(key);
        else seen.add(key);
    for (const key of duplicated)
      errors.push({ message: `shard reports overlap: ${key}` });
  }
  return {
    suites: reports.flatMap((report) => report.suites ?? []),
    errors,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [flag, os, ...files] = process.argv.slice(2);
  if (
    flag !== "--os" ||
    os === undefined ||
    !systems.includes(os) ||
    files.length === 0
  ) {
    console.error(
      `usage: node scripts/check-e2e-report.mjs --os <${systems.join("|")}> <report.json> [<report.json> ...]`
    );
    process.exit(await afterOutput(1));
  }
  const reports = [];
  for (const file of files) {
    try {
      reports.push(JSON.parse(readFileSync(file, "utf8")));
    } catch (error) {
      console.error(
        `cannot read E2E report ${file}: ${error instanceof Error ? error.message : String(error)}`
      );
      process.exit(await afterOutput(1));
    }
  }
  const { summary, skips, problems } = judge(combine(reports), {
    os,
    specs: expectedSpecs(),
  });
  console.log(
    `E2E on ${os}: ${summary.total} tests, ${summary.passed} passed, ${summary.failed} failed, ${summary.flaky} flaky, ${summary.skipped} skipped`
  );
  for (const skip of skips) console.log(`skipped: ${skip}`);
  for (const problem of problems) console.error(problem);
  process.exitCode = problems.length === 0 ? 0 : 1;
}
