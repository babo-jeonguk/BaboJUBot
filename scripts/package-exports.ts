// 해석 규칙(조건, `*` 무늬와 더 긴 키의 우선, 막힌 입구, 대상 거부)을 다시 짜면 Node와 어긋나므로, 패키지 폴더를 작업 폴더로 둔 Node가
// 자기 참조(`import.meta.resolve("<이름>/<입구>")`)로 풀고 풀지 못하면 그 오류 코드를 돌려준다.
// Node는 대상 파일이 있는지 보지 않으므로 그것은 부르는 쪽이 본다.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { invariantBroken } from "@babojubot/contracts/failure";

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

export type EntriesUnresolvedDetail =
  | {
      code: "RESOLVER_FAILED";
      name: string;
      folder: string;
      status: number | null;
      signal: NodeJS.Signals | null;
      stderr: string;
    }
  | { code: "ANSWER_UNREADABLE"; name: string; stdout: string };

function unresolvedText(detail: EntriesUnresolvedDetail): string {
  switch (detail.code) {
    case "RESOLVER_FAILED":
      return `could not resolve the entries of ${detail.name} in ${detail.folder} (exit ${detail.status ?? detail.signal ?? "unknown"}): ${detail.stderr}`;
    case "ANSWER_UNREADABLE":
      return `could not read the entries of ${detail.name}: ${detail.stdout}`;
  }
}

/** 입구를 푸는 Node가 답을 주지 못한 것이다. Node가 거부한 입구는 답(`refused`)이라 실패가 아니다. */
export class EntriesUnresolved extends Error {
  override readonly name = "EntriesUnresolved";
  readonly code: EntriesUnresolvedDetail["code"];
  readonly detail: EntriesUnresolvedDetail;

  constructor(detail: EntriesUnresolvedDetail, options?: ErrorOptions) {
    super(unresolvedText(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 파일이 아닌 URL이면 던진다. */
function answerOf(answer: unknown): EntryResolution | undefined {
  if (!answer || typeof answer !== "object") return undefined;
  if ("url" in answer && typeof answer.url === "string")
    return { file: fileURLToPath(answer.url) };
  if ("refused" in answer && typeof answer.refused === "string")
    return { refused: answer.refused };
  return undefined;
}

/** `stdout`은 `resolver`의 출력이고, 답은 `entries`와 같은 차례다. */
export function readAnswers(
  name: string,
  entries: string[],
  stdout: string
): EntryResolution[] {
  const unreadable = (options?: ErrorOptions) =>
    new EntriesUnresolved({ code: "ANSWER_UNREADABLE", name, stdout }, options);
  let answers: unknown;
  try {
    answers = JSON.parse(stdout);
  } catch (error) {
    throw unreadable({ cause: error });
  }
  if (!Array.isArray(answers) || answers.length !== entries.length)
    throw unreadable();
  return answers.map((answer: unknown) => {
    let resolution: EntryResolution | undefined;
    try {
      resolution = answerOf(answer);
    } catch (error) {
      throw unreadable({ cause: error });
    }
    if (!resolution) throw unreadable();
    return resolution;
  });
}

const cache = new Map<string, EntryResolution>();

/** 입구를 푸는 Node 한 번의 상한. */
const entryResolveMs = 60_000;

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
      throw new EntriesUnresolved(
        {
          code: "RESOLVER_FAILED",
          name,
          folder,
          status: result.status,
          signal: result.signal,
          stderr: result.stderr ?? "",
        },
        result.error && { cause: result.error }
      );
    const answers = readAnswers(name, missing, result.stdout);
    missing.forEach((entry, index) => {
      const answer = answers[index];
      if (answer) cache.set(key(entry), answer);
    });
  }
  return new Map(
    entries.map((entry) => {
      const found = cache.get(key(entry));
      if (!found) invariantBroken(`entry ${entry} of ${name} was not resolved`);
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
  if (!found) invariantBroken(`entry ${entry} of ${name} was not resolved`);
  return found;
}

/** pnpm-workspace.yaml의 `packages`가 고르는 패키지의 package.json. */
const isWorkspaceManifest = (file: string) =>
  path.posix.matchesGlob(file, "{apps,packages}/*/package.json");

/** `files`(저장소 기준 경로)에 든 워크스페이스 패키지의 이름으로 적은 가져오기를 푼다. 그 이름이 아니면 `undefined`다. */
export function workspaceResolver(
  root: string,
  files: readonly string[],
  resolveEntries = resolvePackageEntries
): (specifier: string) => EntryResolution | undefined {
  const workspaces = files.filter(isWorkspaceManifest).flatMap((file) => {
    const location = path.join(root, file);
    // Git의 목록에는 작업 폴더에서 지운 파일도 든다.
    if (!existsSync(location)) return [];
    const manifest: unknown = JSON.parse(readFileSync(location, "utf8"));
    return typeof manifest === "object" &&
      manifest !== null &&
      "name" in manifest &&
      typeof manifest.name === "string"
      ? [
          {
            name: manifest.name,
            folder: path.join(root, path.dirname(file)),
            plain: plainEntries("exports" in manifest ? manifest.exports : {}),
          },
        ]
      : [];
  });
  return (specifier) => {
    const found = workspaces.find(
      (each) => specifier === each.name || specifier.startsWith(`${each.name}/`)
    );
    if (found === undefined) return undefined;
    const { name, folder, plain } = found;
    const entry = specifier === name ? "." : `.${specifier.slice(name.length)}`;
    // 답은 기억되므로, 무늬 없는 입구를 함께 물으면 그 패키지의 다음 입구에는 Node를 띄우지 않는다.
    const entries = [...new Set([...plain, entry])];
    const answer = resolveEntries(folder, name, entries).get(entry);
    if (!answer) invariantBroken(`entry ${entry} of ${name} was not resolved`);
    return answer;
  };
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

/** `*` 무늬가 없어 이름만으로 물을 수 있는 입구. */
export const plainEntries = (exports: unknown): string[] =>
  exportKeys(exports).filter((entry) => !entry.includes("*"));
