// Node에는 폴더 핸들로 여는 기능이 없어, 작업 폴더(프로세스에 하나라 서버 밖의 이 프로세스)로 폴더를 붙들고 한 칸씩 확인하며 들어간다.
// 파일 작업은 차례로 하나씩 기다린다. 동시에 도는 작업이 없어 상대 경로는 늘 그때의 작업 폴더를 기준으로 풀린다.
import type { BigIntStats } from "node:fs";
import { lstat, readlink, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import {
  continueAfterFailure,
  hasErrorCode,
  orIfProbeFailed,
  orIfUnreadable,
  invariantBroken,
} from "@babojubot/contracts/failure";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { afterOutput } from "@babojubot/process/after-output";
import { enterFolder, openRegularFile, sameEntry } from "@babojubot/files";
import {
  identityFile,
  identityMaxBytes,
  readerExit,
} from "./workspace-reader-contract.ts";

/** 정해진 거절. 맨 위 한 곳(파일 끝)이 이 코드로 끝낸다. */
class ReaderStop extends Error {
  override readonly name = "ReaderStop";
  readonly code = "READER_STOPPED";
  readonly exitCode: number;
  constructor(exitCode: number, options?: ErrorOptions) {
    super(`the reader ends with ${exitCode}`, options);
    this.exitCode = exitCode;
  }
}
function stop(exitCode: number, cause?: unknown): never {
  throw new ReaderStop(exitCode, { cause });
}

function requestedValues(): readonly unknown[] {
  const given: unknown = JSON.parse(process.argv[2] ?? "");
  return Array.isArray(given) ? given : [];
}

const bigint = { bigint: true } as const;
const [maxBytes, organizationId, requested, working, real] = requestedValues();
if (
  typeof maxBytes !== "number" ||
  typeof organizationId !== "string" ||
  typeof requested !== "string" ||
  typeof working !== "string" ||
  typeof real !== "string"
)
  invariantBroken("the file reader was started with invalid arguments");

const windows = path.sep === "\\";
/** Windows는 경로의 ".."를 글자로 줄여 연다(Win32). 링크 대상은 이것만 따른다. */
const lexical = (value: string) => (windows ? path.normalize(value) : value);
/** 에이전트가 입력한 경로. Windows는 글자로 줄인 뒤 끝의 구분자도 떼고 연다(Win32). */
const typed = (value: string) => {
  if (!windows) return value;
  const cleaned = path.normalize(value);
  return cleaned.length > path.parse(cleaned).root.length
    ? cleaned.replace(/[\\/]+$/, "")
    : cleaned;
};
const separator = windows ? /[\\/]+/ : /\/+/;
const names = (value: string) =>
  value.split(separator).filter((name) => name !== "" && name !== ".");
/** 대소문자까지 같아야 한다. Windows도 폴더마다 대소문자를 가리게 할 수 있어 대소문자만 다른 이름은 다른 폴더일 수 있다(안전한 오거부). */
const sameName = (a: string, b: string) =>
  a === b ||
  (windows && /^[A-Za-z]:$/.test(a) && a.toLowerCase() === b.toLowerCase());
/** Windows가 이름 하나를 다른 것으로 읽으면 그 거부 종료 코드, 아니면 undefined다(Go filepath.IsLocal·os.Root, cap-std, node-tar와 같은 규칙). */
const windowsName = (name: string) => {
  if (!windows) return undefined;
  // 드라이브 문자로 시작하면 그 드라이브의 현재 폴더 기준이다.
  if (/^[A-Za-z]:/.test(name)) return readerExit.outside;
  // 이름 중간의 ":"는 NTFS 스트림이다.
  if (name.includes(":")) return readerExit.notFile;
  // Win32는 끝의 점·공백을 떼고 연다. ".. "는 위 폴더가 된다.
  if (/[. ]$/.test(name)) return readerExit.notFile;
  // 예약된 장치 이름은 확장자가 붙어도 장치다.
  const base = (name.split(".")[0] ?? "").replace(/ +$/, "").toUpperCase();
  if (/^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/.test(base))
    return readerExit.notFile;
  return undefined;
};
/** 절대 경로가 작업 폴더(그 실제 경로 포함) 안이면 작업 폴더 뒤의 이름들, 아니면 undefined. */
const inside = (absolute: string, clean: (value: string) => string) => {
  // 확장 표기는 같은 곳이다. "\\?\C:\…"는 "C:\…", "\\?\UNC\server\share\…"는 "\\server\share\…"다.
  const target = !windows
    ? absolute
    : absolute.startsWith("\\\\?\\UNC\\")
      ? "\\\\" + absolute.slice(8)
      : absolute.startsWith("\\\\?\\")
        ? absolute.slice(4)
        : absolute;
  const given = clean(target).split(separator);
  for (const base of [working, real]) {
    const prefix = names(base);
    let at = 0;
    let matched = 0;
    while (matched < prefix.length && at < given.length) {
      const name = given[at] ?? "";
      at += 1;
      if (name === "" || name === ".") continue;
      if (!sameName(name, prefix[matched] ?? "")) break;
      matched += 1;
    }
    if (matched === prefix.length) return given.slice(at);
  }
  return undefined;
};
/** 이미 정한 거절은 그대로 두고, 파일 시스템의 오류를 거절로 가린다. */
function exitCodeOf(error: unknown): number {
  if (error instanceof ReaderStop) return error.exitCode;
  if (hasErrorCode("ENOENT", "ENOTDIR", "ENAMETOOLONG")(error))
    return readerExit.notFound;
  if (hasErrorCode("EACCES", "EPERM")(error)) return readerExit.unreadable;
  if (hasErrorCode("ELOOP")(error)) return readerExit.changed;
  return readerExit.failed;
}
/** 확인하지 못하면 표식 불일치처럼 서버 쪽 문제로 끝낸다. */
async function server(name: string) {
  const entered = await orIfProbeFailed(
    async () => {
      const expected = await lstat(name, bigint);
      return expected.isDirectory() && (await enterFolder(name, expected));
    },
    false,
    (error) =>
      diagnostic(
        "warn",
        "reader.server-folder-unverified",
        "the server folder could not be entered",
        { cause: error }
      )
  );
  if (!entered) stop(readerExit.identity);
}
/** 걸으며 확인한 폴더가 들어가기 전에 사라지거나 바뀌었으면 `changed`, 그 폴더에 권한이 없으면 `unreadable`이다. */
async function into(name: string, expected: BigIntStats) {
  let entered: boolean;
  try {
    entered = await enterFolder(name, expected);
  } catch (error) {
    if (hasErrorCode("ENOENT", "ENOTDIR", "ELOOP")(error))
      stop(readerExit.changed, error);
    if (hasErrorCode("EACCES", "EPERM")(error)) {
      const now = await orIfProbeFailed(
        () => lstat(name, bigint),
        undefined,
        (cause) =>
          diagnostic(
            "warn",
            "reader.folder-unverified",
            "a folder could not be checked again",
            { cause }
          )
      );
      if (now && sameEntry(expected, now) && now.isDirectory())
        stop(readerExit.unreadable, error);
      stop(readerExit.changed, error);
    }
    throw error;
  }
  if (!entered) stop(readerExit.changed);
}
/** 읽는 사이 줄었으면 읽은 만큼이다. */
async function readAll(handle: FileHandle, size: bigint) {
  const buffer = Buffer.alloc(Number(size));
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await handle.read(
      buffer,
      length,
      buffer.length - length,
      null
    );
    if (!bytesRead) break;
    length += bytesRead;
  }
  return buffer.subarray(0, length);
}

/** 폴더 표식에 적힌 조직. 읽지 못하면 `undefined`. */
function claimedOrganization(): Promise<unknown> {
  return orIfProbeFailed(
    async () => {
      const opened = await openRegularFile(identityFile);
      if (typeof opened === "string") return undefined;
      try {
        if (opened.info.size > BigInt(identityMaxBytes)) return undefined;
        const text = (await readAll(opened.handle, opened.info.size)).toString(
          "utf8"
        );
        const parsed = orIfUnreadable(
          (): unknown => JSON.parse(text),
          undefined
        );
        return typeof parsed === "object" && parsed !== null
          ? (parsed as { organizationId?: unknown }).organizationId
          : undefined;
      } finally {
        await continueAfterFailure(
          () => opened.handle.close(),
          (error) =>
            diagnostic(
              "warn",
              "reader.walk-handle-close-failed",
              "a file handle could not be closed",
              { cause: error }
            )
        );
      }
    },
    undefined,
    (error) =>
      diagnostic(
        "warn",
        "reader.mark-read-failed",
        "the folder mark could not be read",
        { cause: error }
      )
  );
}

try {
  await server(organizationId);
  if ((await claimedOrganization()) !== organizationId)
    stop(readerExit.identity);
  await server("shared");
  const dirs: BigIntStats[] = [await stat(".", bigint)];
  const done: string[] = [];
  const up = async () => {
    dirs.pop();
    done.pop();
    const parent = dirs.at(-1);
    if (!parent || !(await enterFolder("..", parent))) stop(readerExit.changed);
  };
  let pending: string[];
  if (path.isAbsolute(requested)) {
    const fromRoot = inside(requested, typed);
    if (!fromRoot) stop(readerExit.outside);
    pending = fromRoot;
  } else pending = typed(requested).split(separator);
  let links = 0;
  let name: string | undefined;
  let checked: BigIntStats | undefined;
  while (pending.length > 0) {
    const part = pending.shift() ?? "";
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (done.length === 0) stop(readerExit.outside);
      await up();
      continue;
    }
    const refused = windowsName(part);
    if (refused !== undefined) stop(refused);
    const info = await lstat(part, bigint);
    if (info.isSymbolicLink()) {
      links += 1;
      if (links > 40) stop(readerExit.linkLoop);
      let target: string;
      try {
        target = await readlink(part);
      } catch (error) {
        if (hasErrorCode("ENOENT", "EINVAL", "ENOTDIR")(error))
          stop(readerExit.changed, error);
        throw error;
      }
      if (path.isAbsolute(target)) {
        const fromRoot = inside(target, lexical);
        if (!fromRoot) stop(readerExit.outside);
        while (done.length > 0) await up();
        pending = [...fromRoot, ...pending];
      } else pending = [...lexical(target).split(separator), ...pending];
      continue;
    }
    if (pending.length === 0) {
      name = part;
      checked = info;
      break;
    }
    if (!info.isDirectory()) stop(readerExit.notFound);
    await into(part, info);
    dirs.push(info);
    done.push(part);
  }
  if (name === undefined || checked === undefined) stop(readerExit.notFile);
  if (!checked.isFile()) stop(readerExit.notFile);
  // 걸으며 확인한 그 파일을 연다. 다시 확인하면 그 사이에 사라지거나 바뀐 것을 없는 파일·다른 종류로 잘못 알린다.
  const opened = await openRegularFile(name);
  if (typeof opened === "string" || !sameEntry(checked, opened.info))
    stop(readerExit.changed);
  try {
    if (opened.info.size > BigInt(maxBytes)) stop(readerExit.tooLarge);
    if (opened.info.nlink !== 1n) stop(readerExit.hardLink);
    process.stdout.write(
      Buffer.concat([
        Buffer.from(JSON.stringify([...done, name]) + "\n"),
        await readAll(opened.handle, opened.info.size),
      ])
    );
  } finally {
    await continueAfterFailure(
      () => opened.handle.close(),
      (error) =>
        diagnostic(
          "warn",
          "reader.answer-handle-close-failed",
          "the handle of the file being sent could not be closed",
          { cause: error }
        )
    );
  }
} catch (error) {
  process.exit(await afterOutput(exitCodeOf(error)));
}
