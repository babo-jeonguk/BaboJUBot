// 해석 규칙(조건, `*` 무늬와 더 긴 키의 우선, 막힌 입구, 대상 거부)을 다시 짜면 Node와 어긋나므로, 패키지 폴더를 작업 폴더로 둔 Node가
// 자기 참조(`import.meta.resolve("<이름>/<입구>")`)로 풀고 풀지 못하면 그 오류 코드를 돌려준다.
// Node는 대상 파일이 있는지 보지 않으므로 그것은 부르는 쪽이 본다.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** `file`은 대상 파일의 절대 경로, `refused`는 Node가 거부한 오류 코드다. */
export type EntryResolution = { file: string } | { refused: string };

const resolver = `
const results = process.argv.slice(1).map((specifier) => {
  try {
    return { url: import.meta.resolve(specifier) };
  } catch (error) {
    return { refused: error && typeof error === "object" && "code" in error ? String(error.code) : String(error) };
  }
});
process.stdout.write(JSON.stringify(results));
`;

const cache = new Map<string, EntryResolution>();

/** 입구를 푸는 Node 한 번의 상한. 이 해석을 거치는 도구를 띄우는 시험은 이 이름으로 그 몫을 센다. */
export const entryResolveMs = 60_000;

/** `folder`는 package.json이 있는 절대 경로, `name`은 그 패키지 이름이다. */
export function resolvePackageEntries(
  folder: string,
  name: string,
  entries: string[]
): Map<string, EntryResolution> {
  const key = (entry: string) => `${folder}\0${name}\0${entry}`;
  const missing = [...new Set(entries)].filter(
    (entry) => !cache.has(key(entry))
  );
  if (missing.length > 0) {
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        resolver,
        ...missing.map((entry) =>
          entry === "." ? name : `${name}${entry.slice(1)}`
        ),
      ],
      {
        cwd: folder,
        encoding: "utf8",
        timeout: entryResolveMs,
        killSignal: "SIGKILL",
        maxBuffer: 16 * 1024 * 1024,
      }
    );
    if (result.error || result.status !== 0)
      throw new Error(
        `could not resolve the entries of ${name} in ${folder}: ${result.error?.message ?? `exit ${result.status ?? result.signal}`} ${result.stderr}`
      );
    const answers: unknown = JSON.parse(result.stdout);
    if (!Array.isArray(answers) || answers.length !== missing.length)
      throw new Error(
        `could not read the entries of ${name}: ${result.stdout}`
      );
    missing.forEach((entry, index) => {
      const answer: unknown = answers[index];
      if (
        answer &&
        typeof answer === "object" &&
        "url" in answer &&
        typeof answer.url === "string"
      )
        cache.set(key(entry), { file: fileURLToPath(answer.url) });
      else if (
        answer &&
        typeof answer === "object" &&
        "refused" in answer &&
        typeof answer.refused === "string"
      )
        cache.set(key(entry), { refused: answer.refused });
      else
        throw new Error(
          `could not read the entry ${entry} of ${name}: ${JSON.stringify(answer)}`
        );
    });
  }
  return new Map(
    entries.map((entry) => {
      const found = cache.get(key(entry));
      if (!found) throw new Error(`entry ${entry} of ${name} was not resolved`);
      return [entry, found];
    })
  );
}

export function resolvePackageEntry(
  folder: string,
  name: string,
  entry: string
): EntryResolution {
  const found = resolvePackageEntries(folder, name, [entry]).get(entry);
  if (!found) throw new Error(`entry ${entry} of ${name} was not resolved`);
  return found;
}

/** 메시지에 적을 입구 이름이며 해석에는 쓰지 않는다. */
export function exportKeys(exports: unknown): string[] {
  if (
    exports !== null &&
    typeof exports === "object" &&
    !Array.isArray(exports) &&
    Object.keys(exports).some((entry) => entry.startsWith("."))
  )
    return Object.keys(exports);
  return ["."];
}

export const repositoryRelative = (root: string, file: string) =>
  path.relative(root, file).split(path.sep).join("/");
