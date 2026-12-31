// 묶음은 명령 모양이 아니라 이 정의로 찾으므로 래퍼 스크립트로 옮겨도 판정에서 빠지지 않는다.
import { statSync } from "node:fs";
import path from "node:path";
import type { SuiteStep } from "@babojubot/process/test-tiers";
import { codeFormats } from "./test-files.mjs";

/** 둘을 함께 적은 스위트만 CI 시한 판정(`ci-test-gate.test.mjs`)이 워크플로와 견준다. */
type SuiteLimits =
  { tier?: never; owner?: never } | Pick<SuiteStep, "tier" | "owner">;
/** 러너 이름은 CI 시한 식이 받는 러너와 같은 출처다. */
type Runner<R extends SuiteStep["runner"]> = R;

/** include·exclude는 `folder` 기준 glob이다. */
export type VitestSuite = {
  name: string;
  runner: Runner<"vitest">;
  folder: string;
  config: string;
  include: string[];
  exclude?: string[];
} & SuiteLimits;
/** `files`는 저장소 기준 경로다. node:test 스위트는 실행기가 시험 파일에 넘기는 문맥이라 티어와 소유자를 늘 적는다. */
export type NodeSuite = {
  name: string;
  runner: Runner<"node">;
  files: string[];
} & Pick<SuiteStep, "tier" | "owner">;
/** Playwright 묶음: 판정은 scripts/check-e2e-report.mjs가 E2E 폴더의 spec 목록으로 따로 한다. */
export type PlaywrightSuite = {
  name: string;
  runner: Runner<"playwright">;
  folder: string;
  include: string[];
} & SuiteLimits;
export type TestSuite = VitestSuite | NodeSuite | PlaywrightSuite;

/** Vitest 기본 include(`**\/*.{test,spec}.?(c|m)[jt]s?(x)`)와 같은 형식의 시험 파일. */
const allTests = `**/*.{test,spec}.${codeFormats}`;
/** 다른 시험과 겹치면 안 되어 나머지가 끝난 뒤 하나씩 도는 시험(vitest.alone.config.ts). */
const aloneTests = `src/**/*.alone.test.${codeFormats}`;

/**
 * 따로 도는 묶음을 둔 패키지와 그 두 묶음의 시한. process의 스위트 범위 준비(감독자 빌드 확인)는 소유자 없이 `suiteSetupMs`로 돈다.
 */
const alonePairs: [string, SuiteLimits, SuiteLimits][] = [
  [
    "process",
    { tier: "process", owner: { test: true, suite: false } },
    { tier: "process", owner: { test: true, suite: false } },
  ],
  [
    "runtime",
    { tier: "system", owner: { test: true, suite: true } },
    { tier: "process", owner: { test: true, suite: true } },
  ],
];

/**
 * 스위트 범위 준비가 있는 묶음만 스위트 소유자를 둔다: db는 시험 cluster 하나와 실행 단위 폴더를, runtime 두 묶음은 실행 단위 폴더를
 * (기본 묶음은 파일마다 고정 정책의 relay hub 하나도) 함께 쓴다.
 */
const packageSuites: [string, SuiteLimits][] = [
  ["contracts", {}],
  ["core", {}],
  ["db", { tier: "process", owner: { test: true, suite: true } }],
  ["files", { tier: "process", owner: { test: true, suite: false } }],
];

export const testSuites: TestSuite[] = [
  ...packageSuites.map(([name, limits]): VitestSuite => ({
    name,
    runner: "vitest",
    folder: `packages/${name}`,
    config: "vitest.config.ts",
    include: [allTests],
    ...limits,
  })),
  ...alonePairs.flatMap(([name, limits, aloneLimits]): VitestSuite[] => [
    {
      name,
      runner: "vitest",
      folder: `packages/${name}`,
      config: "vitest.config.ts",
      include: [allTests],
      exclude: [aloneTests],
      ...limits,
    },
    {
      name: `${name}-alone`,
      runner: "vitest",
      folder: `packages/${name}`,
      config: "vitest.alone.config.ts",
      include: [aloneTests],
      ...aloneLimits,
    },
  ]),
  // 서버가 DB를 닫지 못하고 끝난 뒤의 Postgres를 macOS에서도 본다(Linux는 db 묶음이 같은 파일을 돈다).
  {
    name: "db-sudden-end",
    runner: "vitest",
    folder: "packages/db",
    config: "vitest.sudden-end.config.ts",
    include: ["src/sudden-end.test.ts"],
    tier: "process",
    owner: { test: true, suite: true },
  },
  {
    name: "server",
    runner: "vitest",
    folder: "apps/server",
    config: "vitest.config.ts",
    include: [allTests],
    // 실제 OpenCode CLI가 있어야 하는 시험은 그 CLI를 설치하는 CI job이 따로 돈다(server-opencode).
    exclude: ["test/opencode-real-cli.test.ts", "test/chaos-harness.test.mjs"],
    tier: "process",
    owner: { test: true, suite: true },
  },
  // 실모델 장애 검사의 자동 검사(가짜 연결). 장면 서버를 실제로 강제 종료하고 다시 띄우는 system 티어라 CI 단계를 server 묶음과
  // 따로 센다. server 묶음과 같은 시험 cluster를 스위트 소유자가 정리한다.
  {
    name: "server-chaos",
    runner: "vitest",
    folder: "apps/server",
    config: "vitest.chaos.config.ts",
    include: ["test/chaos-harness.test.mjs"],
    tier: "system",
    owner: { test: true, suite: true },
  },
  {
    name: "server-opencode",
    runner: "vitest",
    folder: "apps/server",
    config: "vitest.opencode.config.ts",
    include: ["test/opencode-real-cli.test.ts"],
    tier: "system",
    owner: { test: true, suite: true },
  },
  // 시스템마다 다른 파일 식별을 실제 볼륨에서 돌린다(macOS·Windows job, 파일 경계 job).
  {
    name: "server-files",
    runner: "vitest",
    folder: "apps/server",
    config: "vitest.files.config.ts",
    include: [
      "test/workspace.test.ts",
      "test/workspace-race.test.ts",
      "test/workspace-cases.test.ts",
    ],
    tier: "process",
    owner: { test: true, suite: false },
  },
  // Windows E2E job이 서버 진입점의 멈춤을 그 시스템에서 본다.
  {
    name: "server-stop",
    runner: "vitest",
    folder: "apps/server",
    config: "vitest.stop.config.ts",
    include: ["src/stop-request.test.ts", "test/main.test.ts"],
    tier: "process",
    owner: { test: true, suite: true },
  },
  {
    name: "web",
    runner: "vitest",
    folder: "apps/web",
    config: "vitest.config.ts",
    include: [
      `src/**/*.{test,spec}.${codeFormats}`,
      `test/**/*.{test,spec}.${codeFormats}`,
    ],
    tier: "process",
    owner: { test: true, suite: false },
  },
  {
    name: "e2e",
    runner: "playwright",
    folder: "apps/web",
    // playwright.config.ts의 testDir `e2e`와 Playwright 기본 testMatch.
    include: [`e2e/**/*.{spec,test}.${codeFormats}`],
    tier: "process",
    owner: { test: true, suite: true },
  },
  {
    name: "check-rules",
    runner: "node",
    tier: "quick",
    owner: { test: true, suite: false },
    // 실행기는 이 차례로 띄운다. 오래 걸리는 파일이 뒤에 오면 그 파일 하나를 기다리게 된다.
    files: [
      "scripts/product-lint-rules.test.mjs",
      "scripts/lint-rules.test.mjs",
      "scripts/async-lint-rules.test.ts",
      "scripts/script-lint-rules.test.mjs",
      "scripts/cleanup-lint-rules.test.ts",
      "scripts/lint-scope.test.mjs",
      "scripts/eslint-imports.test.mjs",
      "scripts/lint-access-shapes.test.mjs",
    ],
  },
  {
    name: "check-agents",
    runner: "node",
    tier: "process",
    owner: { test: true, suite: false },
    files: [
      ".agents/scripts/check-worker-change.test.ts",
      ".agents/scripts/json-field.test.ts",
      ".agents/scripts/run-worker.test.ts",
      ".agents/scripts/worker-permissions.test.ts",
      ".agents/scripts/worker-run.test.ts",
      ".agents/scripts/worker-summary.test.ts",
    ],
  },
  {
    name: "check-scripts",
    runner: "node",
    tier: "process",
    owner: { test: true, suite: false },
    files: [
      "scripts/check-project.test.mjs",
      "scripts/protect-documents.test.ts",
      "scripts/check-code-map.test.mjs",
      "scripts/document-links.test.ts",
      "scripts/document-navigation.test.ts",
      "scripts/package-exports.test.ts",
      "scripts/markdown.test.ts",
      "scripts/boot-check-overview.test.ts",
      "scripts/boot-check-output.test.ts",
      "scripts/gh-post.test.mjs",
      "scripts/git.test.ts",
      "scripts/ci-test-gate.test.mjs",
      "scripts/check-test-reports.test.mjs",
      "scripts/run-node-tests.test.ts",
      "scripts/ci-job-failures.test.mjs",
      "scripts/ci-downloads.test.mjs",
      "scripts/ci-changes.test.mjs",
      "scripts/file-boundary-report.test.mjs",
      "scripts/files/cleanup-macos.test.ts",
      "scripts/typecheck-js.test.mjs",
      "scripts/javascript-files.test.ts",
      "scripts/check-comments.test.ts",
      "scripts/mock-loads.test.ts",
      "scripts/unreached-code.test.ts",
      "scripts/check-e2e-report.test.mjs",
      "scripts/verify-plan.test.ts",
      "scripts/verify-base.test.ts",
      "scripts/verify-changed.test.mjs",
      "scripts/live/check-server.test.mjs",
      "scripts/live/scene-commands.test.ts",
      "scripts/live/chaos-budget.test.mjs",
      "scripts/live/chaos-run.test.mjs",
      "scripts/live/chaos-server.test.mjs",
      "scripts/live/provider-scenes.test.mjs",
      "scripts/live/provider-arguments.test.mjs",
      "scripts/live/record-cli.test.mjs",
      "scripts/live/chaos-interrupt.test.ts",
      "scripts/live/chaos-preflight.test.ts",
      "scripts/live/runs-settled.test.ts",
      "scripts/live/compactions-now.test.ts",
      "scripts/live/recorded-events.test.ts",
    ],
  },
  // 실제 서버·내장 DB를 띄우는 부팅 확인(pnpm test:root, CI db·macOS·Windows job).
  {
    name: "boot-check",
    runner: "node",
    tier: "process",
    owner: { test: true, suite: false },
    files: [
      "scripts/boot-check-flow.test.mjs",
      "scripts/server-output.test.ts",
      "scripts/server-launch.test.ts",
      "scripts/boot-check-server.test.ts",
      "scripts/boot-check.test.mjs",
    ],
  },
  // CI 집계 판정이 macOS·Windows에서도 도는지(Linux는 check-scripts가 같은 파일을 돈다).
  {
    name: "ci-gate",
    runner: "node",
    tier: "quick",
    owner: { test: true, suite: false },
    files: ["scripts/ci-test-gate.test.mjs"],
  },
  // 작업자 실행기를 macOS·Windows에서 돈다(Linux는 check-agents가 같은 파일을 돈다).
  {
    name: "worker-runner",
    runner: "node",
    tier: "process",
    owner: { test: true, suite: false },
    files: [
      ".agents/scripts/run-worker.test.ts",
      ".agents/scripts/worker-run.test.ts",
    ],
  },
];

/** 시험이 일부러 돌려 결과를 보는 입력이라 묶음으로 돌리면 일부러 실패한다(실패·건너뜀 보고서를 만드는 node:test 파일, 실패 종료 코드를 확인하는 vitest 파일). */
export const testInputs = ["scripts/fixtures/**"];

const byName = new Map(testSuites.map((suite) => [suite.name, suite]));

export type UnknownSuiteDetail = { code: "UNKNOWN_SUITE"; suite: string };

export const unknownSuiteMessage = ({ suite }: UnknownSuiteDetail): string =>
  `unknown test suite "${suite}" (scripts/test-suites.ts: ${[...byName.keys()].join(", ")})`;

/** 이 정의에 없는 스위트 이름. 글은 사람에게 보이는 안내이고, 시험은 `detail`로 가린다. */
export class UnknownSuite extends Error {
  override readonly name = "UnknownSuite";
  readonly code: UnknownSuiteDetail["code"];
  readonly detail: UnknownSuiteDetail;

  constructor(detail: UnknownSuiteDetail) {
    super(unknownSuiteMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

export function suiteNamed(name: string): TestSuite {
  const suite = byName.get(name);
  if (!suite) throw new UnknownSuite({ code: "UNKNOWN_SUITE", suite: name });
  return suite;
}

const posix = (file: string) => file.replaceAll("\\", "/");

/** `files`는 저장소의 파일 목록(Git)이다. */
export function suiteFiles(suite: TestSuite, files: string[]): string[] {
  switch (suite.runner) {
    // 적은 파일이 저장소에 없으면 실행기가 실패하고, 시험(scripts/check-test-reports.test.mjs)도 짚는다.
    case "node":
      return [...suite.files].sort();
    case "vitest":
      return matching(files, suite.folder, suite.include, suite.exclude ?? []);
    case "playwright":
      return matching(files, suite.folder, suite.include, []);
    default:
      return suite satisfies never;
  }
}

function matching(
  files: string[],
  folder: string,
  include: string[],
  exclude: string[]
): string[] {
  const prefix = `${folder}/`;
  return files
    .map(posix)
    .filter((file) => file.startsWith(prefix))
    .filter((file) => {
      const inner = file.slice(prefix.length);
      return (
        include.some((pattern) => path.posix.matchesGlob(inner, pattern)) &&
        !exclude.some((pattern) => path.posix.matchesGlob(inner, pattern))
      );
    })
    .sort();
}

export function isTestInput(file: string): boolean {
  return testInputs.some((pattern) =>
    path.posix.matchesGlob(posix(file), pattern)
  );
}

/** 판정 단계가 보고 폴더에 남기는 표식. 그 뒤에 도는 묶음의 보고서는 판정되지 않으므로 시작하지 않는다. */
export const judgedMarker = "judged";

export type ReportRefusal =
  | { code: "REPORT_FOLDER_MISSING"; suite: string }
  | { code: "REPORTS_JUDGED"; suite: string; marker: string }
  | { code: "PART_WITH_REPORTS"; suite: string };

function refusalMessage(detail: ReportRefusal): string {
  switch (detail.code) {
    case "REPORT_FOLDER_MISSING":
      return `test suite ${detail.suite} runs where CI requires a report (BABOJUBOT_REQUIRE_TEST_REPORTS=1) but no report folder is given (BABOJUBOT_TEST_REPORTS); run it in a job that gives one and checks the counts (scripts/check-test-reports.mjs)`;
    case "REPORTS_JUDGED":
      return `test suite ${detail.suite} runs after this job's reports were judged (${detail.marker}); run it before the job's "Check test counts" step`;
    case "PART_WITH_REPORTS":
      return `a part of test suite ${detail.suite} runs where reports are collected (BABOJUBOT_TEST_REPORTS); run the whole suite there, or the part where no report folder is given`;
    default:
      return detail satisfies never;
  }
}

/** 거절에 실행기가 stderr로 내보내는 글 전체. */
export const renderRefusal = (detail: ReportRefusal): string =>
  `${refusalMessage(detail)}\n`;

/** 스위트가 보고서 규칙에 맞지 않아 시작하지 않는다. 글은 사람에게 보이는 안내이고, 시험은 `code`로 가린다. */
export class ReportRefused extends Error {
  override readonly name = "ReportRefused";
  readonly code: ReportRefusal["code"];
  readonly detail: ReportRefusal;

  constructor(detail: ReportRefusal) {
    super(refusalMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 보고 폴더가 없으면(로컬) undefined다. */
export function reportFolder(
  name: string,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const folder = env.BABOJUBOT_TEST_REPORTS || undefined;
  if (folder === undefined) {
    if (env.BABOJUBOT_REQUIRE_TEST_REPORTS === "1")
      throw new ReportRefused({ code: "REPORT_FOLDER_MISSING", suite: name });
    return undefined;
  }
  const marker = path.join(folder, judgedMarker);
  if (statSync(marker, { throwIfNoEntry: false }))
    throw new ReportRefused({ code: "REPORTS_JUDGED", suite: name, marker });
  return folder;
}
