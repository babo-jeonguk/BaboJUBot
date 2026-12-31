import { lstat, mkdir, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import {
  artifactFileMaxBytes,
  continueAfterFailure,
  failureCode,
  hasErrorCode,
  orIfUnreadable,
  type ArtifactFileRead,
  type ArtifactFileRefusal,
  type ArtifactSnapshot,
  type RunRequest,
  invariantBroken,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import {
  findOrganization,
  hasWorkspaceIdentity,
  recordWorkspaceIdentity,
  type Database,
} from "@babojubot/db";
import { openRegularFile, publishFile } from "@babojubot/files";
import { runForAnswer, type Clock, type TreeSignal } from "@babojubot/process";
import { acceptQueryLeft } from "@babojubot/runtime";
import { ServerOperationFailure } from "./server-operation-failure.ts";
import {
  identityFile,
  identityMaxBytes,
  pinnedReaderFile,
  readerExit,
} from "./workspace-reader-contract.ts";

export { pinnedReaderFile, readerExit } from "./workspace-reader-contract.ts";

/** 표식 불일치는 거부가 아니라 서버 쪽 문제라 따로 던진다. */
const readerRefusals: Record<number, ArtifactFileRefusal> = {
  [readerExit.changed]: "file_changed",
  [readerExit.notFile]: "not_regular_file",
  [readerExit.tooLarge]: "file_too_large",
  [readerExit.hardLink]: "hard_link_refused",
  [readerExit.notFound]: "file_not_found",
  [readerExit.unreadable]: "file_unreadable",
  [readerExit.linkLoop]: "link_loop",
  [readerExit.outside]: "path_outside_folder",
};

type PinnedRead =
  | { ok: true; parts: string[]; name: string; bytes: Buffer }
  | { ok: false; refusal: ArtifactFileRefusal };

type WorkspaceIdentityDetail =
  | { code: "READER_IDENTITY_UNCONFIRMED" }
  | { code: "MARK_MISMATCH" | "MARK_MISSING" | "MARK_CORRUPT"; file: string }
  | {
      code: "MARK_READ_BLOCKED" | "MARK_WRITE_BLOCKED";
      file: string;
      errno: string;
    };

function identityMessage(detail: WorkspaceIdentityDetail) {
  switch (detail.code) {
    case "READER_IDENTITY_UNCONFIRMED":
      return "조직 폴더가 이 조직의 것으로 확인되지 않아 파일을 읽지 않았습니다. 조직 폴더가 옮겨지거나 링크로 바뀌었는지 확인해 주세요.";
    case "MARK_MISMATCH":
      return `조직 폴더의 표식이 이 조직과 다릅니다. 다른 조직의 폴더가 옮겨졌는지 ${detail.file}을 확인해 주세요.`;
    case "MARK_CORRUPT":
      return `조직 폴더의 표식을 알아볼 수 없습니다. ${detail.file}이 올바른 표식 파일인지 확인하고 복원해 주세요.`;
    case "MARK_MISSING":
      return `조직 폴더에 표식이 없습니다. 이 조직의 폴더가 맞는지 확인하고 ${detail.file}을 복원해 주세요.`;
    case "MARK_READ_BLOCKED":
    case "MARK_WRITE_BLOCKED":
      return `조직 폴더의 표식을 ${detail.code === "MARK_READ_BLOCKED" ? "읽을" : "쓸"} 수 없습니다(${detail.errno}). ${detail.file}의 경로와 권한을 확인해 주세요.`;
  }
}

/** 다른 조직의 폴더를 잘못 쓰지 않도록 실행을 멈춘다. 문구는 실행 시도의 실패 원인으로 그대로 보인다. */
export class WorkspaceIdentityError extends Error {
  override readonly name = "WorkspaceIdentityError";
  readonly code: WorkspaceIdentityDetail["code"];
  readonly detail: WorkspaceIdentityDetail;
  constructor(detail: WorkspaceIdentityDetail, options?: ErrorOptions) {
    super(identityMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 원본 오류는 원인으로 남겨 서버 기록에 보인다. */
function identityBlocked(
  code: "MARK_READ_BLOCKED" | "MARK_WRITE_BLOCKED",
  file: string,
  error: unknown
) {
  const errno = failureCode(error);
  return new WorkspaceIdentityError({ code, file, errno }, { cause: error });
}

type PinnedReaderDetail =
  | {
      code: "STOPPED";
      stoppedBy: "limit" | "aborted" | "output";
      signal: TreeSignal | null;
    }
  | { code: "READER_NOT_STARTED"; reason: string }
  | { code: "READER_HEADER_INVALID" }
  | { code: "READER_SIGNALLED"; signal: TreeSignal | null }
  | { code: "READER_FAILED"; exitCode: number };

function readerMessage(detail: PinnedReaderDetail) {
  switch (detail.code) {
    case "STOPPED":
      return `file reader was stopped at its ${detail.stoppedBy} limit${detail.signal ? ` (signal ${detail.signal})` : ""}`;
    case "READER_NOT_STARTED":
      return `file reader could not start: ${detail.reason}`;
    case "READER_HEADER_INVALID":
      return "file reader returned an invalid header";
    case "READER_SIGNALLED":
      return `file reader ended by ${detail.signal ?? "an unknown cause"}`;
    case "READER_FAILED":
      return "artifact file could not be read";
  }
}

/** 파일을 읽는 프로세스가 답하지 못했다. 파일을 거부한 것이 아니라 서버 쪽 문제다. */
export class PinnedReaderFailure extends Error {
  override readonly name = "PinnedReaderFailure";
  readonly code: PinnedReaderDetail["code"];
  readonly detail: PinnedReaderDetail;
  constructor(detail: PinnedReaderDetail, options?: ErrorOptions) {
    super(readerMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 파일을 읽는 프로세스가 이 상한에 닿으면 그 트리를 끄고 끝난 것을 확인한 뒤 서버 쪽 문제로 던진다. */
export const pinnedReadLimitMs = 30_000;

async function readPinned(
  start: string,
  args: string[],
  clock: Clock
): Promise<PinnedRead> {
  const run = await runForAnswer(
    {
      command: [process.execPath],
      args: [pinnedReaderFile, JSON.stringify([artifactFileMaxBytes, ...args])],
      cwd: start,
      // 서버의 실행 옵션(NODE_OPTIONS 등)을 넘기지 않는다. Windows는 시스템 폴더 위치만 있으면 된다.
      env: process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {},
      clock,
      limitMs: pinnedReadLimitMs,
      maxOutputBytes: artifactFileMaxBytes + 64 * 1024,
      overflow: "stop",
    },
    acceptQueryLeft(clock)
  );
  // 띄우지 못했거나 시간·출력 상한에 닿았으면 서버 쪽 문제다.
  if (!run.started)
    throw new PinnedReaderFailure(
      { code: "READER_NOT_STARTED", reason: run.reason },
      { cause: run.error }
    );
  if (run.stopped)
    throw new PinnedReaderFailure({
      code: "STOPPED",
      stoppedBy: run.stopped,
      signal: run.signal,
    });
  if (run.code === 0) {
    const at = run.stdout.indexOf(0x0a);
    const parts = orIfUnreadable(
      (): unknown => JSON.parse(run.stdout.subarray(0, at).toString("utf8")),
      undefined
    );
    if (
      !Array.isArray(parts) ||
      !parts.every((part): part is string => typeof part === "string")
    )
      throw new PinnedReaderFailure({ code: "READER_HEADER_INVALID" });
    const name = parts.at(-1);
    if (name === undefined)
      throw new PinnedReaderFailure({ code: "READER_HEADER_INVALID" });
    return { ok: true, parts, name, bytes: run.stdout.subarray(at + 1) };
  }
  // 끝난 코드가 있으면 읽기를 거부한 것이고, 없으면(신호로 끝남) 서버 쪽 문제다.
  if (run.code === null)
    throw new PinnedReaderFailure({
      code: "READER_SIGNALLED",
      signal: run.signal,
    });
  if (run.code === readerExit.identity)
    throw new WorkspaceIdentityError({ code: "READER_IDENTITY_UNCONFIRMED" });
  const refusal = readerRefusals[run.code];
  // 알려진 거부 코드가 아니면 파일 문제가 아니라 서버 쪽 문제다.
  if (!refusal)
    throw new PinnedReaderFailure({
      code: "READER_FAILED",
      exitCode: run.code,
    });
  return { ok: false, refusal };
}

/** Folder access is enforced by isolated execution mounts, or by instructions on the host. */
export class Workspaces {
  private readonly root: string;
  private readonly db: Database;
  private readonly clock: Clock;
  /** `clock`은 파일을 읽는 프로세스의 상한을 잰다. */
  constructor(root: string, db: Database, clock: Clock) {
    this.root = root;
    this.db = db;
    this.clock = clock;
  }
  organization(id: string) {
    return path.resolve(this.root, "organizations", id, "shared");
  }
  private identityPath(id: string) {
    return path.resolve(this.root, "organizations", id, identityFile);
  }
  /** 한 번 적은 뒤로는 표식이 없는 폴더를 믿지 않는다. 없다고 다시 적으면 옮겨 온 다른 조직의 폴더에도 이 조직의 표식이 붙는다. */
  private async confirmIdentity(id: string) {
    const file = this.identityPath(id);
    // 기록은 표식을 쓴 뒤에 남긴다. 기록을 먼저 읽어야 함께 도는 준비가 막 쓴 표식을 없다고 오판하지 않는다.
    const recorded = await hasWorkspaceIdentity(this.db, id);
    const claimed = await readIdentity(file);
    if (claimed === id) {
      await recordWorkspaceIdentity(this.db, id, new Date());
      return;
    }
    if (claimed !== undefined)
      throw new WorkspaceIdentityError({ code: "MARK_MISMATCH", file });
    const folder = path.dirname(file);
    if (recorded && (await exists(folder)))
      throw new WorkspaceIdentityError({ code: "MARK_MISSING", file });
    // 처음 쓰는 폴더이거나 폴더가 통째로 없어 다른 조직과 헷갈릴 일이 없다. 한 번에 나타나게 쓴다.
    try {
      await mkdir(folder, { recursive: true });
      await publishFile(
        file,
        JSON.stringify({ version: 1, organizationId: id }),
        { mode: 0o600 }
      );
    } catch (e) {
      throw identityBlocked("MARK_WRITE_BLOCKED", file, e);
    }
    await recordWorkspaceIdentity(this.db, id, new Date());
  }
  private personal(orgId: string, agentId: string) {
    return path.resolve(this.root, "organizations", orgId, "agents", agentId);
  }
  async ensure(orgId: string) {
    const org = await findOrganization(this.db, orgId);
    if (!org) invariantBroken("workspace organization missing");
    await this.confirmIdentity(orgId);
    await mkdir(this.organization(orgId), { recursive: true });
    for (const agent of org.agents)
      await mkdir(this.personal(orgId, agent.id), { recursive: true });
    return org;
  }
  async forRun(
    orgId: string,
    agentId: string
  ): Promise<NonNullable<RunRequest["workspace"]>> {
    const org = await this.ensure(orgId);
    return {
      cwd: this.organization(orgId),
      organization: this.organization(orgId),
      personal: this.personal(orgId, agentId),
      peers: org.agents
        .filter((a) => a.id !== agentId)
        .map((a) => ({
          agentId: a.id,
          path: this.personal(orgId, a.id),
          access: "read" as const,
        })),
    };
  }
  /**
   * 경로는 고정한 폴더 안에서 읽는 프로세스가 한 칸씩 풀므로 서버 프로세스는 조직 폴더 안을 들여다보지 않는다.
   * 표식이 이 조직과 맞지 않으면 `WorkspaceIdentityError`를 던진다.
   */
  async readArtifact(
    orgId: string,
    requested: string
  ): Promise<ArtifactFileRead> {
    const organizations = await realpath(
      path.resolve(this.root, "organizations")
    );
    const read = await readPinned(
      organizations,
      [
        orgId,
        requested,
        this.organization(orgId),
        path.join(organizations, orgId, "shared"),
      ],
      this.clock
    );
    if (!read.ok) return read;
    const { parts, name, bytes } = read;
    const extension = path.extname(name).toLowerCase();
    let content = "";
    let format: ArtifactSnapshot["format"] = "binary";
    // 확장자는 에이전트가 지은 파일 이름에서 온다. 일반 객체로 찾지 않고 Map으로 찾는다(docs/agents/CODING_STANDARDS.md#product-code).
    const binaryTypes = new Map([
      [".pdf", "application/pdf"],
      [".png", "image/png"],
      [".jpg", "image/jpeg"],
      [".jpeg", "image/jpeg"],
      [".zip", "application/zip"],
      [".svg", "image/svg+xml"],
      [".html", "text/html"],
    ]);
    let mediaType = binaryTypes.get(extension) ?? "application/octet-stream";
    const textTypes = new Map([
      [".md", "text/markdown"],
      [".markdown", "text/markdown"],
      [".txt", "text/plain"],
      [".csv", "text/csv"],
      [".json", "application/json"],
      [".log", "text/plain"],
      [".tsv", "text/tab-separated-values"],
    ]);
    const textType = textTypes.get(extension);
    if (textType) {
      const text = orIfUnreadable(
        () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        undefined
      );
      // Invalid UTF-8 remains a binary artifact.
      if (text !== undefined && !text.includes("\0")) {
        content = text;
        mediaType = textType;
        format = mediaType === "text/markdown" ? "markdown" : "text";
      }
    }
    return {
      ok: true,
      snapshot: {
        format,
        content,
        file: {
          name,
          path: parts.join(path.sep),
          mediaType,
          size: bytes.length,
        },
        bytes: bytes.toString("base64"),
      },
    };
  }
}

const markCorrupt = (file: string, options?: ErrorOptions) =>
  new WorkspaceIdentityError({ code: "MARK_CORRUPT", file }, options);

/** BOM도 글자로 남겨, 표식이 아닌 것으로 거절되게 한다. */
const markText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** 없으면 `undefined`다. 있는데 표식이 아니면 `MARK_CORRUPT`, 읽지 못했거나 여는 사이 자리가 바뀌었으면 `MARK_READ_BLOCKED`로 던진다. */
async function readIdentity(file: string): Promise<string | undefined> {
  const bytes = await readMark(file);
  if (bytes === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(markText.decode(bytes));
  } catch (error) {
    throw markCorrupt(file, { cause: error });
  }
  if (
    typeof value !== "object" ||
    value === null ||
    !("organizationId" in value) ||
    typeof value.organizationId !== "string"
  )
    throw markCorrupt(file);
  return value.organizationId;
}

async function readMark(file: string): Promise<Buffer | undefined> {
  let opened;
  try {
    opened = await openRegularFile(file);
  } catch (e) {
    throw identityBlocked("MARK_READ_BLOCKED", file, e);
  }
  if (opened === "missing") return undefined;
  if (opened === "not-regular") throw markCorrupt(file);
  if (opened === "changed")
    throw identityBlocked(
      "MARK_READ_BLOCKED",
      file,
      new ServerOperationFailure(
        "changed",
        "the mark changed while it was opened"
      )
    );
  const { handle, info } = opened;
  try {
    if (info.size > BigInt(identityMaxBytes)) throw markCorrupt(file);
    const bytes = await readUpTo(handle, identityMaxBytes + 1).catch(
      (error: unknown) => {
        throw identityBlocked("MARK_READ_BLOCKED", file, error);
      }
    );
    // 확인한 뒤 커졌을 수 있다.
    if (bytes.length > identityMaxBytes) throw markCorrupt(file);
    return bytes;
  } finally {
    await continueAfterFailure(
      () => handle.close(),
      (error) =>
        diagnostic(
          "warn",
          "workspace.handle-close-failed",
          "a file handle could not be closed",
          { cause: error }
        )
    );
  }
}

async function readUpTo(handle: FileHandle, limit: number): Promise<Buffer> {
  const buffer = Buffer.alloc(limit);
  let length = 0;
  while (length < limit) {
    const { bytesRead } = await handle.read(
      buffer,
      length,
      limit - length,
      length
    );
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return buffer.subarray(0, length);
}

const isMissing = hasErrorCode("ENOENT");

async function exists(target: string) {
  try {
    await lstat(target);
    return true;
  } catch (e) {
    if (isMissing(e)) return false;
    throw identityBlocked("MARK_READ_BLOCKED", target, e);
  }
}
