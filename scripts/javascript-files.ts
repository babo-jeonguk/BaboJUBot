import path from "node:path";
import { buffer } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { type NameChange, readNameChanges } from "./git.ts";
import { javaScriptFormatNames } from "./test-files.mjs";

const javaScriptExtensions = new Set(
  javaScriptFormatNames.map((name) => `.${name}`)
);

export const isJavaScript = (file: string) =>
  javaScriptExtensions.has(path.extname(file));

export const addedJavaScript = (changes: readonly NameChange[]): string[] =>
  changes
    .filter(
      (change) =>
        isJavaScript(change.path) &&
        (change.kind === "added" ||
          change.kind === "copied" ||
          (change.kind === "renamed" && !isJavaScript(change.from)))
    )
    .map((change) => change.path);

export const refusal = (file: string) =>
  `${file}: a new JavaScript file. Write scripts, tests and tools in TypeScript; Node runs .ts directly (docs/agents/CODING_STANDARDS.md).`;

export const annotation = (file: string) =>
  `::error file=${file}::${refusal(file)}`;

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  // `git diff -z --name-status --find-renames`의 출력이다.
  const added = addedJavaScript(readNameChanges(await buffer(process.stdin)));
  // GitHub Actions가 파일에 붙여 보여 주는 형식이다. 로컬에서도 그대로 읽힌다.
  for (const file of added) console.log(annotation(file));
  if (added.length) process.exitCode = 1;
}
