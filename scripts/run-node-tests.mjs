// 보고서 모양은 Vitest JSON 보고서(Jest 호환)와 같아 scripts/check-test-reports.mjs가 두 실행기의 보고서를 같이 판정한다.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { finished } from "node:stream/promises";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { pathToFileURL } from "node:url";
import { readSkipText } from "@babojubot/process/test-needs";
import {
  runnerTestMs,
  suiteContextVariable,
} from "@babojubot/process/test-tiers";
import {
  ReportRefused,
  renderRefusal,
  reportFolder,
  testSuites,
} from "./test-suites.ts";
import { afterOutput } from "@babojubot/process/after-output";

/** @import { SuiteContext } from "@babojubot/process/test-tiers" */

/**
 * `part`는 스위트 파일의 일부만 돈다는 뜻이다. 일부의 보고서는 수 확인을 통과할 수 없어, 보고서를 모으는 곳에서는 돌지 않는다.
 * @typedef {{ name: string, files: string[], context: SuiteContext | undefined, part: boolean }} PlannedSuite
 */

/** @typedef {{ code: "NO_SUITE" | "LIST_WITH_FILES" } | { code: "UNKNOWN_SUITE" | "REPEATED" | "NOT_NODE", suite: string } | { code: "NOT_IN_SUITE", suite: string, file: string }} UsageDetail */

const usage =
  "usage: node scripts/run-node-tests.mjs <suite>[,<suite>...] | <suite> <file>... (files come from scripts/test-suites.ts)";

/** @param {UsageDetail} detail */
function usageMessage(detail) {
  switch (detail.code) {
    case "NO_SUITE":
      return "no test suite is named";
    case "LIST_WITH_FILES":
      return "files can follow one test suite, not a list";
    case "UNKNOWN_SUITE":
      return `scripts/test-suites.ts has no test suite named "${detail.suite}"`;
    case "REPEATED":
      return `test suite ${detail.suite} is named twice`;
    case "NOT_NODE":
      return `test suite ${detail.suite} is not a node:test suite`;
    case "NOT_IN_SUITE":
      return `${detail.file} is not a file of test suite ${detail.suite}`;
    default: {
      /** @type {never} */
      const unknown = detail;
      return unknown;
    }
  }
}

/**
 * 사용법 실패에 실행기가 stderr로 내보내는 글 전체.
 * @param {UsageDetail} detail
 */
export const renderUsage = (detail) => `${usageMessage(detail)}\n${usage}\n`;

/** 실행기 인수가 돌릴 스위트를 정하지 못한다. 글은 사람에게 보이는 안내이고, 시험은 `detail`로 가린다. */
export class NodeRunUsage extends Error {
  name = "NodeRunUsage";
  /** @param {UsageDetail} detail */
  constructor(detail) {
    super(usageMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * 인수에서 돌릴 스위트들. 쉼표 목록은 적은 차례로 모두 돌고, 스위트 하나 뒤의 파일은 그 스위트의 일부만 돌린다.
 * @param {string[]} args
 * @returns {PlannedSuite[]}
 */
export function nodeRunPlan(args) {
  const [list, ...files] = args;
  if (!list) throw new NodeRunUsage({ code: "NO_SUITE" });
  const names = list.split(",");
  if (names.length > 1 && files.length > 0)
    throw new NodeRunUsage({ code: "LIST_WITH_FILES" });
  const seen = new Set();
  return names.map((name) => {
    if (seen.has(name))
      throw new NodeRunUsage({ code: "REPEATED", suite: name });
    seen.add(name);
    const suite = testSuites.find((each) => each.name === name);
    if (suite === undefined)
      throw new NodeRunUsage({ code: "UNKNOWN_SUITE", suite: name });
    if (suite.runner !== "node")
      throw new NodeRunUsage({ code: "NOT_NODE", suite: name });
    const context = { name, tier: suite.tier, owner: suite.owner };
    if (files.length === 0)
      return { name, files: suite.files, context, part: false };
    const outside = files.find((file) => !suite.files.includes(file));
    if (outside !== undefined)
      throw new NodeRunUsage({
        code: "NOT_IN_SUITE",
        suite: name,
        file: outside,
      });
    return { name, files, context, part: true };
  });
}

/**
 * 시험 파일 프로세스의 환경: 받은 환경에서 스위트 문맥 변수만 이 실행의 것으로 정한다(문맥이 없으면 지운다). `run({ env })`는 합치지 않고 그대로 쓴다.
 * @param {NodeJS.ProcessEnv} env
 * @param {SuiteContext | undefined} context
 */
export function suiteEnv(env, context) {
  const copy = { ...env };
  delete copy[suiteContextVariable];
  if (context) copy[suiteContextVariable] = JSON.stringify(context);
  return copy;
}

/**
 * 자기 시한을 주지 않은 시험(소유자 없는 시험)은 quick 티어의 러너 시한을 받는다. 소유자 시험은 자기 티어 시한을 준다.
 * @param {string[]} files
 * @param {SuiteContext | undefined} context
 */
export const nodeRunOptions = (files, context) => ({
  files,
  // `node --test`처럼 파일마다 프로세스를 띄우고 CPU 수 - 1개를 함께 돌린다(run의 concurrency 기본값은 하나씩이다).
  concurrency: true,
  timeout: runnerTestMs("quick"),
  env: suiteEnv(process.env, context),
});

/**
 * 모든 실행이 처음에 거치는 보고서 규칙. 보고 폴더(없으면 undefined)를 돌려주고, 규칙에 맞지 않으면 시작 전에 거절한다.
 * @param {Pick<PlannedSuite, "name" | "part">} suite @param {NodeJS.ProcessEnv} env
 */
export function reportTarget({ name, part }, env) {
  const folder = reportFolder(name, env);
  if (part && folder !== undefined)
    throw new ReportRefused({ code: "PART_WITH_REPORTS", suite: name });
  return folder;
}

/**
 * 묶음 정의에 없는 시험 입력(scripts/fixtures)을 돌리는 시험도 쓰므로 스위트를 이름이 아니라 계획 하나로 받는다. 출력까지 끝나면 끝난다.
 * @param {PlannedSuite} suite
 */
export async function runNodeTests(suite) {
  const { name, files, context } = suite;
  const folder = reportTarget(suite, process.env);
  const byFile = new Map();
  const suites = new Map();
  const openSuites = (file) => {
    if (!suites.has(file)) suites.set(file, []);
    return suites.get(file);
  };
  // file은 test()를 부른 자리(도움 모듈일 수 있음)다. entryFile이 없는 사건은 파일 단위 사건(불러오기 오류 등)뿐이고 그 file이 시험 파일이다.
  const fileOf = (data) => data.entryFile ?? data.file;
  /** 파일마다 받은 진단. 진단 사건에는 시험 id가 없어 시험과 짝짓지 않는다. */
  const diagnostics = new Map();
  const resultsOf = (file) => {
    if (!byFile.has(file)) byFile.set(file, []);
    return byFile.get(file);
  };
  /** node:test의 skip·todo 표시는 이유 문자열 또는 true다. */
  const marked = (flag) => flag !== undefined && flag !== false;
  const record = (data, failed) => {
    const open = openSuites(fileOf(data));
    const isSuite = data.details?.type === "suite";
    // 묶음은 세지 않는다. 묶음의 실패(hook 실패 등)는 안쪽 시험의 실패와 종료 코드로 드러난다. 건너뛰거나 미완성인 묶음은 안쪽 시험이
    // 사건을 남기지 않을 수 있어 한 행으로 남기고 같은 판정을 받는다.
    if (isSuite) open.length = data.nesting;
    if (isSuite && !marked(data.skip) && !marked(data.todo)) return;
    const status = marked(data.todo)
      ? "todo"
      : failed
        ? "failed"
        : marked(data.skip)
          ? "skipped"
          : "passed";
    const missingNeed = readSkipText(data.skip);
    resultsOf(fileOf(data)).push({
      title: data.name,
      fullName: [...open.slice(0, data.nesting), data.name].join(" > "),
      status,
      // vitest 보고서와 같은 자리에 남겨 판정기가 한 가지로 읽는다.
      ...(missingNeed === undefined ? {} : { meta: { missingNeed } }),
    });
  };

  const stream = run(nodeRunOptions(files, context));
  // 묶음은 안쪽 시험이 끝난 뒤에 끝을 알리므로, 시작(test:start)에서 이름을 열어 안쪽 시험의 전체 이름에 붙인다.
  stream.on("test:start", (data) => {
    const open = openSuites(fileOf(data));
    open.length = data.nesting;
    open.push(data.name);
  });
  stream.on("test:pass", (data) => record(data, false));
  stream.on("test:fail", (data) => {
    // `node --test`와 달리 todo 시험의 실패도 실행을 실패시킨다. 미완성 표시는 실패를 감추는 표시라 받지 않는다(보고서의 todo는
    // check-test-reports.mjs가 거부한다).
    process.exitCode = 1;
    record(data, true);
  });
  // 소유자 시험은 회차 기록을 진단으로 남긴다(vitest 보고서의 meta와 같은 몫). 실행 전체의 요약 진단에는 파일이 없다.
  stream.on("test:diagnostic", (data) => {
    if (data.file === undefined) return;
    const file = fileOf(data);
    // 시험 결과가 없는 파일의 진단(불러오기 뒤 경고 등)도 파일 항목으로 남긴다.
    resultsOf(file);
    diagnostics.set(file, [...(diagnostics.get(file) ?? []), data.message]);
  });
  stream.on("end", () => {
    if (!folder) return;
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      path.join(folder, `${name}.json`),
      JSON.stringify({
        testResults: [...byFile].map(([file, assertionResults]) => ({
          name: file,
          assertionResults,
          ...(diagnostics.has(file)
            ? { diagnostics: diagnostics.get(file) }
            : {}),
        })),
      })
    );
  });
  const output = stream.compose(spec);
  output.pipe(process.stdout);
  await finished(output);
}

/**
 * 앞 스위트가 실패해도 뒤 스위트를 돌린다: 보고서가 모두 남아 수 확인이 판정한다. 실패한 시험이 있으면 종료 코드가 1이다.
 * @param {PlannedSuite[]} plan
 */
export async function runNodeSuites(plan) {
  for (const suite of plan) await runNodeTests(suite);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  /** @type {PlannedSuite[]} */
  let plan;
  try {
    plan = nodeRunPlan(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof NodeRunUsage)) throw error;
    process.stderr.write(renderUsage(error.detail));
    process.exit(await afterOutput(1));
  }
  try {
    await runNodeSuites(plan);
  } catch (error) {
    if (!(error instanceof ReportRefused)) throw error;
    process.stderr.write(renderRefusal(error.detail));
    process.exit(await afterOutput(1));
  }
}
