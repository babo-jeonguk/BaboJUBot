// 보고서 모양은 Vitest JSON 보고서(Jest 호환)와 같아 scripts/check-test-reports.mjs가 두 실행기의 보고서를 같이 판정한다.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { pathToFileURL } from "node:url";
import { reportFolder, suiteNamed } from "./test-suites.ts";
import { afterOutput } from "./exit-after-output.ts";

/**
 * 묶음 정의에 없는 시험 입력(scripts/fixtures)을 돌리는 시험도 쓰므로 파일을 따로 받는다.
 * @param {string} name
 * @param {string[]} files
 */
export function runNodeTests(name, files) {
  const folder = reportFolder(name);
  const byFile = new Map();
  const suites = new Map();
  const openSuites = (file) => {
    if (!suites.has(file)) suites.set(file, []);
    return suites.get(file);
  };
  /** node:test의 skip·todo 표시는 이유 문자열 또는 true다. */
  const marked = (flag) => flag !== undefined && flag !== false;
  const record = (data, failed) => {
    const open = openSuites(data.file);
    // 묶음은 세지 않는다. 묶음의 실패(hook 실패 등)는 안쪽 시험의 실패와 종료 코드로 드러난다.
    if (data.details?.type === "suite") {
      open.length = data.nesting;
      return;
    }
    const status = marked(data.todo)
      ? "todo"
      : failed
        ? "failed"
        : marked(data.skip)
          ? "skipped"
          : "passed";
    const results = byFile.get(data.file) ?? [];
    byFile.set(data.file, results);
    results.push({
      title: data.name,
      fullName: [...open.slice(0, data.nesting), data.name].join(" > "),
      status,
    });
  };

  // `node --test`처럼 파일마다 프로세스를 띄우고 CPU 수 - 1개를 함께 돌린다(run의 concurrency 기본값은 하나씩이다).
  const stream = run({ files, concurrency: true });
  // 묶음은 안쪽 시험이 끝난 뒤에 끝을 알리므로, 시작(test:start)에서 이름을 열어 안쪽 시험의 전체 이름에 붙인다.
  stream.on("test:start", (data) => {
    const open = openSuites(data.file);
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
  stream.on("end", () => {
    if (!folder) return;
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      path.join(folder, `${name}.json`),
      JSON.stringify({
        testResults: [...byFile].map(([file, assertionResults]) => ({
          name: file,
          assertionResults,
        })),
      })
    );
  });
  stream.compose(spec).pipe(process.stdout);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [name, ...rest] = process.argv.slice(2);
  if (!name || rest.length > 0) {
    console.error(
      "usage: node scripts/run-node-tests.mjs <suite> (files come from scripts/test-suites.ts)"
    );
    process.exit(await afterOutput(1));
  }
  const suite = suiteNamed(name);
  if (suite.runner !== "node") {
    console.error(`test suite ${name} is not a node:test suite`);
    process.exit(await afterOutput(1));
  }
  runNodeTests(name, suite.files);
}
