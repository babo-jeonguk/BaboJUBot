import path from "node:path";
import { pathToFileURL } from "node:url";
import { javaScriptFormatNames } from "./test-files.mjs";

const javaScriptExtensions = new Set(
  javaScriptFormatNames.map((name) => `.${name}`)
);

export const isJavaScript = (file: string) =>
  javaScriptExtensions.has(path.extname(file));

/** `diff`는 `git diff -z --name-status --find-renames`의 출력이다. */
export function addedJavaScript(diff: string): string[] {
  const fields = diff.split("\0");
  const added: string[] = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index] ?? "";
    index += 1;
    if (!status) continue;
    // 이름 바꾸기(R)와 복사(C)는 원래 경로와 새 경로, 나머지는 경로 하나가 따른다.
    const from = /^[RC]/.test(status) ? fields[index++] : undefined;
    const file = fields[index++];
    if (file === undefined || !isJavaScript(file)) continue;
    if (status.startsWith("A") || status.startsWith("C")) added.push(file);
    else if (
      status.startsWith("R") &&
      from !== undefined &&
      !isJavaScript(from)
    )
      added.push(file);
  }
  return added;
}

export const refusal = (file: string) =>
  `${file}: a new JavaScript file. Write scripts, tests and tools in TypeScript; Node runs .ts directly (CODING_STANDARDS.md).`;

export const annotation = (file: string) =>
  `::error file=${file}::${refusal(file)}`;

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  let diff = "";
  for await (const chunk of process.stdin) diff += String(chunk);
  const added = addedJavaScript(diff);
  // GitHub Actions가 파일에 붙여 보여 주는 형식이다. 로컬에서도 그대로 읽힌다.
  for (const file of added) console.log(annotation(file));
  if (added.length) process.exitCode = 1;
}
