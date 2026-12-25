import { lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, lstat, open, rm, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ProviderConnection,
  RunRequest,
  RuntimeAdapter,
  RunResult,
  Usage,
  SteerMessage,
  SteerOutcome,
} from "@babojubot/contracts";
import {
  callKeyRequiredHeader,
  continueAfterFailure,
  hasErrorCode,
  orIfMissing,
  orIfProbeFailed,
  orIfUnreadable,
  settled,
  subtractUsage,
  usageAmount,
} from "@babojubot/contracts";
import {
  openRegularFile,
  sameEntry,
  type OpenedRegularFile,
} from "@babojubot/files";
import { organizationKeysPluginSource } from "./opencode-keys-plugin.ts";
import type { UsageUnit } from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { providerUsage } from "./usage.ts";
import {
  realClock,
  reportAfter,
  TreeLaunchRefused,
  type Clock,
} from "@babojubot/process";
import {
  probeTimeoutMs,
  runEndMs,
  startupLimitMs,
  commandFor,
  providerEnvironment,
  runProbe,
} from "./process.ts";
import { reportReadinessFailure, programMissing } from "./probe-failure.ts";
import { startProcess } from "./start-process.ts";
import type { ContainerSettings } from "./container.ts";
import {
  ContainerRefusal,
  placeAttempt,
  type ContainerLaunch,
} from "./container.ts";
import {
  createCredentialRelay,
  residueInFolder,
  residueRefusalFor,
  type RelayGrant,
  type RelayProfile,
  type ResidueCheck,
  residueRefusal,
} from "./credential-relay.ts";
import { publishCallPlans, type CallPlan } from "./call-plans.ts";
import {
  gatheringUsers,
  grantDrained,
  type CallUsers,
  usersEnded,
} from "./users-ended.ts";
import { providerDestinations } from "./destinations.ts";
import { connectionFolders } from "./folders.ts";
import { record } from "./record.ts";
import { attemptFolder } from "./attempt-folder.ts";
import { RuntimeFailure } from "./runtime-failure.ts";
const failure = (): RunResult => ({
  stopReason: "failed",
  error: "프로바이더 실행이 실패했습니다.",
  summary: null,
  usage: null,
  nextSession: null,
});
/** 100–599 정수만 붙이고, 그 밖의 값은 붙이지 않는다. */
const httpNote = (status: unknown) =>
  typeof status === "number" &&
  Number.isInteger(status) &&
  status >= 100 &&
  status <= 599
    ? `(HTTP ${status})`
    : "";
/** 응답 본문·원문 오류·자격 증명·연구 입력은 넣지 않는다. 진단에는 오류의 code만 로그로 남는다. */
const failedWith = (error: string): RunResult => ({ ...failure(), error });
const notReadyFailure = () =>
  failedWith(
    `OpenCode가 ${pluginActivationMs / 1000}초 안에 준비를 마치지 못해 실행을 시작하지 않았습니다. OpenCode 설정과 plugin을 확인한 뒤 다시 실행해 주세요.`
  );
const noModelsFailure = () =>
  failedWith(
    "OpenCode에서 쓸 수 있는 모델을 찾지 못해 실행을 시작하지 않았습니다. 프로바이더 로그인과 OpenCode 설정을 확인해 주세요."
  );
/** 사용자가 고칠 값이라 문구에 넣는다. */
const missingModelFailure = (model: string) =>
  failedWith(
    `선택한 모델(${model})을 OpenCode에서 찾지 못해 실행을 시작하지 않았습니다. 조직의 모델 설정과 프로바이더 로그인을 확인해 주세요.`
  );
const unreadableFailure = () =>
  failedWith(
    "OpenCode가 보낸 응답을 읽을 수 없어 실행을 끝냈습니다. 다시 실행해 보고, 같은 일이 계속되면 OpenCode 판을 확인해 주세요."
  );
const cutOffFailure = () =>
  failedWith(
    "실행이 끝났다는 알림을 받기 전에 OpenCode와의 연결이 끊겼습니다. 다시 실행해 주세요."
  );
const startFailure = () =>
  failedWith(
    "OpenCode 서버를 시작하지 못했습니다. OpenCode 설치와 설정을 확인한 뒤 다시 실행해 주세요."
  );
const connectionLostFailure = () =>
  failedWith(
    "OpenCode 서버에 요청하는 중 연결이 끊겼습니다. 다시 실행해 보고, 같은 일이 계속되면 OpenCode 설치를 확인해 주세요."
  );
const timedOutFailure = () =>
  failedWith(
    "OpenCode 서버가 제한 시간 안에 답하지 않아 실행을 끝냈습니다. 다시 실행해 보고, 같은 일이 계속되면 OpenCode 설치를 확인해 주세요."
  );
const httpFailure = (status: number) =>
  failedWith(
    `OpenCode 서버가 요청을 처리하지 못했습니다${httpNote(status)}. 다시 실행해 보고, 같은 일이 계속되면 OpenCode 설치를 확인해 주세요.`
  );
/** 원문 `message`·`response.body`는 모델 서비스의 응답·연구 내용·비밀값을 담을 수 있어 옮기지 않는다. */
function failedExecution(error: unknown): RunResult {
  const { type, status } = record(error);
  const http = httpNote(status);
  if (typeof type !== "string")
    return failedWith(
      "OpenCode가 보낸 실행 종료 정보를 읽을 수 없습니다. 다시 실행해 보고, 같은 일이 계속되면 OpenCode 판을 확인해 주세요."
    );
  if (type === "provider.invalid-request")
    return failedWith(
      `모델 서비스가 요청을 거부했습니다${http}. 도구 정의나 입력이 이 모델과 맞지 않을 수 있습니다.`
    );
  if (type === "provider.auth")
    return {
      ...failedWith(
        `모델 서비스가 인증을 거부했습니다${http}. 프로바이더 로그인을 확인해 주세요.`
      ),
      errorCode: "login_required",
    };
  return failedWith(
    `OpenCode가 실행을 실패로 끝냈습니다${http}. 다시 실행해 보고, 같은 일이 계속되면 프로바이더 상태를 확인해 주세요.`
  );
}
class HttpFailure extends Error {
  override readonly name = "HttpFailure";
  readonly status: number;
  readonly code: string;
  readonly activating: boolean;
  constructor(status: number, activating = false) {
    super(
      activating
        ? `OpenCode's plugins did not finish activating within ${pluginActivationMs} ms (HTTP ${status})`
        : `Provider request failed (HTTP ${status})`
    );
    this.status = status;
    this.activating = activating;
    this.code = activating ? "plugins_not_activated" : `HTTP_${status}`;
  }
}
/** 무엇의 답이었는지만 담고, 본문은 담지 않는다. */
class UnreadableAnswer extends Error {
  override readonly name = "UnreadableAnswer";
  readonly code = "unreadable_answer";
  constructor(what: string) {
    super(`OpenCode answered ${what} in a shape the product does not know`);
  }
}
/** `plugins`는 첫 plugin 활성화 회차가 끝나지 않음, `models`는 활성화 뒤에도 모델 목록이 빔, `model`은 목록에 지정한 모델이 없음이다. */
class CatalogNotSettled extends Error {
  override readonly name = "CatalogNotSettled";
  readonly code: string;
  readonly stage: "plugins" | "models" | "model";
  readonly model: string;
  constructor(stage: "plugins" | "models" | "model", model = "") {
    super(`OpenCode's model list did not settle (${stage})`);
    this.stage = stage;
    this.model = model;
    this.code = {
      plugins: "plugins_not_activated",
      models: "models_empty",
      model: "model_missing",
    }[stage];
  }
}
class RequestTimedOut extends Error {
  override readonly name = "RequestTimedOut";
  readonly code = "request_timed_out";
  constructor(route: string) {
    super(`OpenCode did not answer ${route} in time`);
  }
}
class ConnectionLost extends Error {
  override readonly name = "ConnectionLost";
  readonly code = "connection_lost";
  constructor(route: string, cause: unknown) {
    super(`The connection to OpenCode was lost during ${route}`, { cause });
  }
}
/** fetch는 네트워크 오류를 `TypeError`로, 끊긴(abort) 요청은 그 signal의 이유로 거절한다(WHATWG Fetch). 그래서 `TypeError`만 끊긴 연결로 본다. */
const lostConnectionOr = (error: unknown, route: string) =>
  error instanceof TypeError ? new ConnectionLost(route, error) : error;
/** JSON이 아니면 `undefined`이고, 어떤 모양이어야 하는지는 부르는 쪽이 정한다. */
async function parsedBody(response: Response, route: string) {
  const text = await response.text().catch((error: unknown) => {
    throw lostConnectionOr(error, route);
  });
  return orIfUnreadable(() => JSON.parse(text) as unknown, undefined);
}
class ServerStartFailed extends Error {
  override readonly name = "ServerStartFailed";
  readonly code: string;
  constructor(kind: "closed" | "timeout" | "relay") {
    super(`The OpenCode server did not start (${kind})`);
    this.code = `server_start_${kind}`;
  }
}
class EventStreamEnded extends Error {
  override readonly name = "EventStreamEnded";
  readonly code = "event_stream_ended";
  constructor(cause?: unknown) {
    super(
      "The OpenCode event stream ended before the run ended",
      cause === undefined ? undefined : { cause }
    );
  }
}
/** 읽다가 끊기면 끝난 흐름과 같은 원인(`EventStreamEnded`)으로 실패한다. */
async function* chunksOf(body: ReadableStream<Uint8Array>) {
  const iterator = body[Symbol.asyncIterator]();
  try {
    for (;;) {
      let next: IteratorResult<Uint8Array>;
      try {
        next = await iterator.next();
      } catch (cause) {
        throw new EventStreamEnded(cause);
      }
      if (next.done) return;
      yield next.value;
    }
  } finally {
    await iterator.return?.();
  }
}
/** 취소와 인증 중계 실패는 부르는 쪽이 먼저 가린다. */
function failureFor(error: unknown): RunResult {
  if (error instanceof CatalogNotSettled)
    switch (error.stage) {
      case "plugins":
        return notReadyFailure();
      case "models":
        return noModelsFailure();
      case "model":
        return missingModelFailure(error.model);
    }
  if (error instanceof HttpFailure)
    return error.activating ? notReadyFailure() : httpFailure(error.status);
  if (error instanceof UnreadableAnswer) return unreadableFailure();
  if (error instanceof EventStreamEnded) return cutOffFailure();
  if (error instanceof RequestTimedOut) return timedOutFailure();
  if (error instanceof ConnectionLost) return connectionLostFailure();
  if (error instanceof ServerStartFailed) return startFailure();
  // 제품이 이름 붙이지 않은 예외다. 원인은 부르는 쪽이 code로 로그에 남긴다.
  return failure();
}
// OpenCode 답은 종류마다 아래 판독 하나로만 읽고, 제품이 아는 모양이 아니면 빈 값·기본값으로 접지 않고 `UnreadableAnswer`로 실패한다.
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** 목록이 아니면 빈 목록으로 치지 않는다. */
function listIn(answer: Record<string, unknown>, what: string): unknown[] {
  if (!Array.isArray(answer.data)) throw new UnreadableAnswer(what);
  return answer.data;
}
function objectsIn(
  answer: Record<string, unknown>,
  what: string
): Record<string, unknown>[] {
  return listIn(answer, what).map((item) => {
    if (!isObject(item)) throw new UnreadableAnswer(what);
    return item;
  });
}
/** 값(어느 상태인지)은 판정하지 않는다: 활성화가 끝났는지는 이 판독을 지난 항목이 있는지로만 본다. */
function pluginsIn(answer: Record<string, unknown>): Record<string, unknown>[] {
  return objectsIn(answer, "the plugin list").map((item) => {
    const { source, state, features } = item;
    if (
      !isObject(source) ||
      typeof source.type !== "string" ||
      !isObject(state) ||
      typeof state.status !== "string" ||
      !isObject(features)
    )
      throw new UnreadableAnswer("the plugin list");
    return item;
  });
}
type ListedSession = Record<string, unknown> & { id: string };
/** 사용량 필드(`tokens`·`cost`)는 선택이라 여기서 보지 않는다(없으면 보고 안 됨, `sessionUsage`). */
function sessionIn(
  answer: Record<string, unknown>,
  what: string,
  expected?: string
): ListedSession {
  const { data } = answer;
  if (
    !isObject(data) ||
    typeof data.id !== "string" ||
    (expected !== undefined && data.id !== expected)
  )
    throw new UnreadableAnswer(what);
  return { ...data, id: data.id };
}
type ListedModel = Record<string, unknown> & { id: string; providerID: string };
/** 항목 하나라도 어긋나면 목록 전체를 읽을 수 없는 답으로 본다. */
function modelsIn(answer: Record<string, unknown>): ListedModel[] {
  return objectsIn(answer, "the model list").map((item) => {
    const { id, providerID } = item;
    if (typeof id !== "string" || typeof providerID !== "string")
      throw new UnreadableAnswer("the model list");
    return { ...item, id, providerID };
  });
}
/**
 * 2.2.6의 Location 경로는 plugin 활성화를 5초 기다린 뒤에도 끝나지 않으면 이 503으로 답한다(server/src/location.ts `awaitPlugins`).
 * 이 모양만 "준비 중"으로 보고, 그 밖의 실패 답은 실패다.
 */
const pluginsActivating = (body: unknown) => {
  const answer = record(body);
  return (
    answer._tag === "ServiceUnavailableError" && answer.service === "plugin"
  );
};
/**
 * 공식 Desktop 클라이언트도 "준비 중" 답에만 다시 묻는다(client/src/service-probe.ts).
 * 첫 답의 503 본문 판독이 끊기면 활성화 중인지 모르는 503(`HTTP_503`)으로 실패한다.
 */
export const pluginActivationMs = 60_000;
/** 답을 기다리지 않고 그 뒤 서버를 끈다. */
export const interruptRequestMs = 1500;
/** OpenCode 실행이 멈춘 뒤 돌아오기까지: 서버에 보내는 중단 요청(`interruptRequestMs`)과 서버 실행 시도의 끝. */
export const openCodeRunEndMs = interruptRequestMs + runEndMs;
/** 서버가 답하기 전에 이미 5초 기다리므로, 곧바로 답한 경우에도 연달아 묻지 않게만 한다. */
export const activationPauseMs = 1_000;
/** v2.4는 목록을 기다리지 않고 바로 답하므로 짧게 둔다(v2.4.2 실제 CLI에서 목록이 차기까지 0.97–1.95초). */
export const catalogPauseMs = 250;
function pauseOn(clock: Clock, ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason as Error);
    const stop = () => {
      clock.clearTimeout(timer);
      reject(signal.reason as Error);
    };
    const timer = clock.setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal.addEventListener("abort", stop, { once: true });
  });
}
/** 모델 목록은 실제로 몇 초씩 걸린다. */
export const requestTimeoutMs = 60_000;
export const steerTimeoutMs = 10_000;
export const openCodeSteerMs = reportAfter(steerTimeoutMs);
/** 이보다 큰 이벤트는 메모리를 지키려고 버린다. */
const maxEventLength = 64 * 1024 * 1024;
export const opencodeRelayProfile: RelayProfile = {
  upstream: "https://opencode.ai/inference",
  routes: [
    {
      method: "POST",
      path: "/zen/chat/completions",
      upstreamPath: "/openai/v1/chat/completions",
      fixed: { authorization: "Bearer public" },
    },
    {
      method: "POST",
      path: "/zen/responses",
      upstreamPath: "/openai/v1/responses",
      fixed: { authorization: "Bearer public" },
    },
    {
      method: "POST",
      path: "/go/chat/completions",
      upstreamPath: "/go/openai/v1/chat/completions",
    },
    {
      method: "POST",
      path: "/go/responses",
      upstreamPath: "/go/openai/v1/responses",
    },
    {
      method: "POST",
      path: "/go/messages",
      upstreamPath: "/go/anthropic/v1/messages",
      authorize: (key) => ({
        headers: { "x-api-key": key },
        secrets: [key],
      }),
    },
  ],
  authorize: (key) => ({
    headers: { authorization: `Bearer ${key}` },
    secrets: [key],
  }),
};
const relayFailure =
  "인증 중계가 연결의 로그인을 쓰지 못해 실행을 끝냈습니다. 로그인을 확인한 뒤 다시 실행하세요.";
/** DB가 없거나 값이 Go 키가 아니면 `undefined`다. 그 밖의 읽기 오류는 던진다. */
function goKey(dataHome: string): string | undefined {
  const file = path.join(dataHome, "opencode", "opencode.db");
  let db: DatabaseSync | undefined;
  try {
    if (
      !orIfMissing(
        () => lstatSync(file),
        hasErrorCode("ENOENT", "ENOTDIR"),
        undefined
      )
    )
      return undefined;
    db = new DatabaseSync(file, { readOnly: true });
    const row = db
      .prepare(
        "select value from credential where integration_id = 'opencode-go' order by active desc limit 1"
      )
      .get() as { value?: unknown } | undefined;
    if (typeof row?.value !== "string") return undefined;
    const stored = row.value;
    const value = orIfUnreadable(() => record(JSON.parse(stored)), undefined);
    return value?.type === "key" && typeof value.key === "string" && value.key
      ? value.key
      : undefined;
  } finally {
    db?.close();
  }
}
/** 이보다 크면 확인하지 않고 확인하지 못한 것(`too_large`)으로 본다. */
const residueCopyMaxBytes = 512 * 1024 * 1024;
const residueChunkBytes = 1024 * 1024;
/** `destination` handle은 이 함수가 닫고, `from`은 부르는 쪽이 닫는다. */
async function copyOpened(
  from: OpenedRegularFile,
  destination: string,
  limit: number
): Promise<{ copied: number; digest: string } | "unsafe"> {
  if (from.info.size > limit) return "unsafe";
  let to: FileHandle | undefined;
  try {
    to = await open(destination, "wx", 0o600);
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(residueChunkBytes);
    let copied = 0;
    for (;;) {
      const { bytesRead } = await from.handle.read(
        buffer,
        0,
        buffer.length,
        copied
      );
      if (bytesRead === 0) break;
      copied += bytesRead;
      if (copied > limit) return "unsafe";
      hash.update(buffer.subarray(0, bytesRead));
      await writeAll(to, buffer.subarray(0, bytesRead));
    }
    return { copied, digest: hash.digest("hex") };
  } finally {
    const opened = to;
    if (opened !== undefined)
      await continueAfterFailure(
        () => opened.close(),
        (error) =>
          diagnostic(
            "warn",
            "opencode.copy-handle-close-failed",
            "the handle of a login store copy could not be closed",
            { cause: error }
          )
      );
  }
}
/** 복사한 구간이 그대로인지 확인하는 데 쓴다. `from`은 닫지 않는다. */
async function digestOf(
  from: OpenedRegularFile,
  length: number
): Promise<{ read: number; digest: string }> {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(residueChunkBytes);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await from.handle.read(
      buffer,
      0,
      Math.min(buffer.length, length - read),
      read
    );
    if (bytesRead === 0) break;
    read += bytesRead;
    hash.update(buffer.subarray(0, bytesRead));
  }
  return { read, digest: hash.digest("hex") };
}
async function writeAll(file: FileHandle, buffer: Buffer): Promise<void> {
  let written = 0;
  while (written < buffer.length) {
    const { bytesWritten } = await file.write(
      buffer,
      written,
      buffer.length - written
    );
    written += bytesWritten;
  }
}
/**
 * 체크포인트는 DB를 바꾸고 WAL 재시작은 머리의 salt를 바꾸므로(SQLite fileformat2 §4.3·§4.4), 복사 뒤 같은 handle로 DB 전체와 WAL 앞부분을 다시 읽어 견준다.
 * 끝에 붙은 새 프레임은 앞부분을 바꾸지 않아 통과하며, 사본을 열면 SQLite는 맞는 마지막 commit 프레임까지만 쓴다(walformat §3).
 * 둘 중 하나라도 다르거나 그 사이 이름이 다른 파일로 바뀌었으면 확인하지 못한 것이다(fail closed).
 */
async function openCodeLoginResidue(
  organization: string
): Promise<ResidueCheck> {
  return orIfProbeFailed(
    async () => {
      return await residueInFolder(
        organization,
        ["data", "opencode"],
        async (folder) => {
          if (
            await orIfMissing(
              async () => {
                await lstat(folder.at("auth.json"));
                return true;
              },
              hasErrorCode("ENOENT", "ENOTDIR"),
              false
            )
          )
            return { state: "left" };
          const copyFolder = await mkdtemp(
            path.join(os.tmpdir(), "babojubot-opencode-residue-")
          );
          let db: DatabaseSync | undefined;
          let main: OpenedRegularFile | undefined;
          let wal: OpenedRegularFile | undefined;
          try {
            const copy = path.join(copyFolder, "opencode.db");
            const openedMain = await openRegularFile(folder.at("opencode.db"));
            if (openedMain === "missing") return { state: "none" };
            if (openedMain === "changed") {
              diagnostic(
                "warn",
                "opencode.login-store-moved",
                "the OpenCode login store changed place while it was opened; the remaining login could not be checked",
                { fields: { file: "opencode.db" } }
              );
              return { state: "unverified", reason: "changed_while_checked" };
            }
            if (openedMain === "not-regular")
              return { state: "unverified", reason: "not_regular" };
            main = openedMain;
            const mainCopy = await copyOpened(main, copy, residueCopyMaxBytes);
            if (mainCopy === "unsafe")
              return { state: "unverified", reason: "too_large" };
            // DB 복사를 끝낸 뒤에 WAL을 연다. 시험은 이 열기 직전에 원본의 체크포인트를 일으켜, DB 다시 읽기가 그것을 잡는지 본다.
            const openedWal = await openRegularFile(
              folder.at("opencode.db-wal")
            );
            if (openedWal === "changed") {
              diagnostic(
                "warn",
                "opencode.login-store-moved",
                "the OpenCode login store changed place while it was opened; the remaining login could not be checked",
                { fields: { file: "opencode.db-wal" } }
              );
              return { state: "unverified", reason: "changed_while_checked" };
            }
            if (openedWal === "not-regular")
              return { state: "unverified", reason: "not_regular" };
            let walCopy: { copied: number; digest: string } | undefined;
            if (openedWal !== "missing") {
              wal = openedWal;
              const copiedWal = await copyOpened(
                wal,
                `${copy}-wal`,
                residueCopyMaxBytes - mainCopy.copied
              );
              if (copiedWal === "unsafe")
                return { state: "unverified", reason: "too_large" };
              walCopy = copiedWal;
            }
            const mainAgain = await digestOf(main, mainCopy.copied + 1);
            let same =
              mainAgain.read === mainCopy.copied &&
              mainAgain.digest === mainCopy.digest;
            if (walCopy !== undefined && wal !== undefined) {
              const walAgain = await digestOf(wal, walCopy.copied);
              same =
                same &&
                walAgain.read === walCopy.copied &&
                walAgain.digest === walCopy.digest;
            }
            // 복사한 handle의 내용이 그대로여도 그 사이 이름이 다른 파일로 바뀌었으면 읽은 것은 지금 그 이름의 저장소가 아니다(DB와 WAL이 서로 다른 저장소의 짝일 수도 있다).
            const stillNamed = async (
              name: string,
              read: OpenedRegularFile | undefined
            ) => {
              const now = await orIfMissing(
                () => lstat(folder.at(name), { bigint: true }),
                hasErrorCode("ENOENT"),
                undefined
              );
              return read === undefined
                ? now === undefined
                : now !== undefined && sameEntry(now, read.info);
            };
            if (
              !same ||
              !(await stillNamed("opencode.db", main)) ||
              !(await stillNamed("opencode.db-wal", wal))
            ) {
              diagnostic(
                "warn",
                "opencode.login-store-changed",
                "the OpenCode login store changed while it was copied; the remaining login could not be checked"
              );
              return { state: "unverified", reason: "changed_while_checked" };
            }
            db = new DatabaseSync(copy);
            // 없는 표는 로그인이 없다. 표가 있는지는 SQLite의 목록(sqlite_master)으로 묻는다(오류 문구로 짐작하지 않는다). 그 밖의
            // 읽기 오류는 그대로 던져 확인 실패로 다룬다.
            const hasTable = db.prepare(
              "select 1 from sqlite_master where type = 'table' and name = ?"
            );
            for (const table of ["credential", "account", "control_account"]) {
              if (hasTable.get(table) === undefined) continue;
              const row = db
                .prepare(`select count(*) as n from "${table}"`)
                .get() as { n?: unknown } | undefined;
              if (typeof row?.n === "number" && row.n > 0)
                return { state: "left" };
            }
            return { state: "none" };
          } finally {
            const closedMain = main;
            const closedWal = wal;
            // 복사본 폴더는 그 안의 DB를 닫은 뒤에만 지운다. 닫지 못하면 폴더를 남기고 그 원인을 알린다(원본 저장소의 handle은
            // 이 폴더와 무관해 따로 닫는다).
            const removeCopy = async () => {
              const closed = continueAfterFailure(
                () => {
                  db?.close();
                  return true;
                },
                (error) =>
                  diagnostic(
                    "warn",
                    "opencode.store-copy-close-failed",
                    "the copied OpenCode store could not be closed; its folder is kept",
                    { fields: { folder: copyFolder }, cause: error }
                  )
              );
              if (!closed) return;
              await continueAfterFailure(
                () => rm(copyFolder, { recursive: true, force: true }),
                (error) =>
                  diagnostic(
                    "warn",
                    "opencode.store-copy-kept",
                    "the copied OpenCode store folder could not be removed",
                    { fields: { folder: copyFolder }, cause: error }
                  )
              );
            };
            await Promise.all([
              removeCopy(),
              closedMain === undefined
                ? undefined
                : continueAfterFailure(
                    () => closedMain.handle.close(),
                    (error) =>
                      diagnostic(
                        "warn",
                        "opencode.login-store-handle-close-failed",
                        "a login store handle could not be closed",
                        { fields: { file: "opencode.db" }, cause: error }
                      )
                  ),
              closedWal === undefined
                ? undefined
                : continueAfterFailure(
                    () => closedWal.handle.close(),
                    (error) =>
                      diagnostic(
                        "warn",
                        "opencode.login-store-handle-close-failed",
                        "a login store handle could not be closed",
                        { fields: { file: "opencode.db-wal" }, cause: error }
                      )
                  ),
            ]);
          }
        }
      );
    },
    { state: "unverified", reason: "unreadable" },
    (error) =>
      diagnostic(
        "warn",
        "opencode.login-store-unread",
        "the OpenCode login store could not be read; the remaining login could not be checked",
        { cause: error }
      )
  );
}
export function createOpenCodeProvider(options: {
  dataDir: string;
  command?: readonly [string, ...string[]];
  id?: string;
  label?: string;
  container?: ContainerSettings;
  /** 시험·합성 검증이 상류를 바꾸고 검증 여부를 정한다. 제품은 기본값(공식 상류, 검증됨)을 쓴다. */
  relay?: { upstream?: string; verified?: boolean };
  /** 프로그램 시작·끄기 시한에는 쓰지 않는다. */
  clock?: Clock;
}): ProviderConnection {
  const clock = options.clock ?? realClock;
  const connectionId = options.id ?? "opencode";
  const folders = connectionFolders(options.dataDir, connectionId);
  const home = folders.connection,
    command = options.command ?? commandFor(connectionId, "opencode");
  const relay = createCredentialRelay({
    profile: {
      ...opencodeRelayProfile,
      upstream: options.relay?.upstream ?? opencodeRelayProfile.upstream,
    },
    verified: options.relay?.verified ?? true,
    credential: async () => goKey(path.join(home, "data")),
  });
  const env = (productHome = home, isolated = false) =>
    providerEnvironment(
      connectionId,
      productHome,
      {
        XDG_CONFIG_HOME: path.join(productHome, "config"),
        XDG_DATA_HOME: path.join(productHome, "data"),
        XDG_CACHE_HOME: path.join(productHome, "cache"),
        XDG_STATE_HOME: path.join(productHome, "state"),
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_DISABLE_CLAUDE_CODE: "1",
        OPENCODE_DISABLE_FILEWATCHER: "1",
        // 격리 컨테이너는 스스로 판을 올리지 않는다(바깥으로 나가는 길은 중계와 모델 목록뿐이다).
        ...(isolated ? { OPENCODE_DISABLE_AUTOUPDATE: "1" } : {}),
      },
      { isolated }
    );
  let warnedSystemConfig = false;
  const prepare = async () => {
    await mkdir(home, { recursive: true, mode: 0o700 });
    if (warnedSystemConfig) return;
    // 이 프로그램은 시스템 설정을 끌 방법이 없다. 막지 않고 알린다.
    if (
      await orIfMissing(
        async () => {
          await lstat("/etc/opencode");
          return true;
        },
        hasErrorCode("ENOENT"),
        false
      )
    ) {
      warnedSystemConfig = true;
      diagnostic(
        "warn",
        "opencode.system-config-present",
        "/etc/opencode exists; OpenCode will also read this machine's system configuration"
      );
    }
  };
  const startups = new Map<string, Promise<void>>();
  /**
   * 새 폴더에 서버 둘이 함께 뜨면 그 폴더의 DB를 함께 만들다 하나가 끝난다(2.2.6 실제 CLI: `table … already exists`).
   * 띄우는 동안만 차례를 지키며, 차례를 기다리다 취소되면 기다림을 그만두고 차례를 넘긴다.
   */
  const startupTurn = async (
    folder: string,
    signal: AbortSignal,
    waiting?: () => Promise<void>
  ) => {
    const ahead = startups.get(folder);
    const previous = ahead ?? Promise.resolve();
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const turn = previous.then(() => done);
    startups.set(folder, turn);
    void turn.then(() => {
      if (startups.get(folder) === turn) startups.delete(folder);
    });
    let onAbort: (() => void) | undefined;
    try {
      if (ahead) await waiting?.();
      await Promise.race([
        previous,
        new Promise<never>((_, reject) => {
          onAbort = () =>
            reject(
              new RuntimeFailure("START_QUEUE_ABORTED", "Provider stopped")
            );
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } catch (e) {
      release();
      throw e;
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
    return release;
  };
  async function server(
    signal: AbortSignal,
    config: Record<string, unknown> = {},
    container?: ContainerLaunch,
    productHome = home,
    waiting?: () => Promise<void>,
    runId?: string,
    users?: CallUsers
  ) {
    const release = await startupTurn(productHome, signal, waiting);
    try {
      return await launch(signal, config, container, productHome, runId, users);
    } finally {
      release();
    }
  }
  async function launch(
    signal: AbortSignal,
    config: Record<string, unknown>,
    container: ContainerLaunch | undefined,
    productHome: string,
    runId?: string,
    /** 띄운 서버를 그 호출의 쓰는 쪽으로 단다. */
    users?: CallUsers
  ) {
    const attempt = attemptFolder(
        await mkdtemp(path.join(productHome, "attempt-")),
        { kind: "attempt folder", connection: connectionId, runId }
      ),
      directory = attempt.path,
      password = crypto.randomUUID();
    const lifetime = new AbortController();
    let interrupt: (() => void) | undefined;
    let timer: unknown;
    let listening = false;
    let cleaned = false;
    const abort = () => {
      if (interrupt) interrupt();
      else lifetime.abort();
    };
    /** 성공한 뒤 부르는 `close`도 이것을 한 번만 쓴다. */
    const cleanup = async () => {
      if (cleaned) return;
      cleaned = true;
      if (timer) clock.clearTimeout(timer);
      lifetime.abort();
      // 맡긴 서버를 끝내고 그 끝을 확인한 뒤에만 폴더를 지운다(`attemptFolder`의 `remove`).
      await attempt.remove();
      if (listening) signal.removeEventListener("abort", abort);
    };
    const close = cleanup;
    try {
      // 설정 폴더의 `plugins/`는 OpenCode가 스스로 읽는다.
      await mkdir(path.join(directory, "plugins"), { mode: 0o700 });
      await writeFile(
        path.join(directory, "plugins", "babojubot-organization-keys.js"),
        organizationKeysPluginSource,
        { mode: 0o600 }
      );
      signal.addEventListener("abort", abort, { once: true });
      listening = true;
      if (signal.aborted) abort();
      let resolveUrl!: (url: string) => void;
      const ready = new Promise<string>((resolve) => {
        resolveUrl = resolve;
      });
      const started = attempt.usedBy(() =>
        startProcess({
          stateDir: home,
          command,
          args: container
            ? ["serve", "--stdio", "--hostname", "0.0.0.0", "--port", "4096"]
            : ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"],
          cwd: productHome,
          env: {
            ...env(productHome, Boolean(container)),
            OPENCODE_CONFIG_DIR: directory,
            OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
            OPENCODE_SERVER_PASSWORD: password,
          },
          ...(container ? { container } : {}),
          onFrame: async (raw) => {
            const url = record(raw).url;
            if (typeof url === "string") {
              if (container) {
                const parsed = orIfUnreadable(() => new URL(url), undefined);
                if (parsed?.protocol === "http:") {
                  try {
                    resolveUrl(await started.inboundOrigin());
                  } catch (error) {
                    diagnostic(
                      "warn",
                      "opencode.inbound-relay-open-failed",
                      "the OpenCode inbound relay could not open; stopping the server",
                      { cause: error }
                    );
                    lifetime.abort(new ServerStartFailed("relay"));
                  }
                }
              } else {
                const parsed = new URL(url);
                if (
                  parsed.hostname === "127.0.0.1" &&
                  parsed.protocol === "http:"
                )
                  resolveUrl(parsed.origin);
              }
            }
          },
        })
      );
      users?.add(usersEnded(started));
      const stop = () => started.end();
      lifetime.signal.addEventListener("abort", stop, { once: true });
      if (lifetime.signal.aborted) stop();
      timer = clock.setTimeout(
        () => lifetime.abort(new ServerStartFailed("timeout")),
        startupLimitMs
      );
      // 주소를 받기 전에 서버가 끝나면 시작 실패, 서버가 끊기면 그 이유(시작 상한·중계 실패는 `ServerStartFailed`, 취소는 abort)다.
      const base = await Promise.race([
        ready,
        started.done.then(() => {
          throw new ServerStartFailed("closed");
        }),
        new Promise<never>((_, reject) =>
          lifetime.signal.addEventListener(
            "abort",
            () => reject(lifetime.signal.reason as Error),
            { once: true }
          )
        ),
      ]);
      clock.clearTimeout(timer);
      const headers = {
        authorization:
          "Basic " + Buffer.from("opencode:" + password).toString("base64"),
        "content-type": "application/json",
      };
      // 한 서버의 활성화 기다림은 모두 이 시한 하나에 묶인다. 서버가 끝나면(lifetime) 타이머를 푼다.
      const activation = new AbortController();
      const deadline = clock.setTimeout(
        () => activation.abort(),
        pluginActivationMs
      );
      const clearDeadline = () => clock.clearTimeout(deadline);
      if (lifetime.signal.aborted) clearDeadline();
      else
        lifetime.signal.addEventListener("abort", clearDeadline, {
          once: true,
        });
      const untilActivationEnds = (
        step: AbortController,
        reason: () => Error
      ) => {
        const cut = () => step.abort(reason());
        if (activation.signal.aborted) {
          cut();
          return () => {};
        }
        activation.signal.addEventListener("abort", cut, { once: true });
        return () => activation.signal.removeEventListener("abort", cut);
      };
      /** 시도를 연 쪽(`exchange`)이 그 시도가 끝날 때(성공·실패·끊김 모두) `clear`로 푼다. */
      const limitOf = (route: string, timeout: number) => {
        const limit = new AbortController();
        const timer = clock.setTimeout(
          () => limit.abort(new RequestTimedOut(route)),
          timeout
        );
        return {
          signal: limit.signal,
          clear: () => clock.clearTimeout(timer),
        };
      };
      type RequestOptions = {
        method?: string;
        body?: unknown;
        timeout?: number;
        /** 모델 목록 기다림이 다시 묻기를 활성화 시한에 묶는다. */
        signal?: AbortSignal;
      };
      /** 요청부터 `take`가 답 본문을 다 받을 때까지가 한 시도이고, 그 시도의 시한은 시도가 끝나면 푼다. `timeout`이 0이면 상한이 없다(이벤트 흐름만). */
      const exchange = async <T>(
        route: string,
        {
          method = "GET",
          body,
          timeout = requestTimeoutMs,
          signal: cut,
        }: RequestOptions,
        take: (response: Response) => Promise<T>
      ): Promise<T> => {
        let waiting = false;
        for (;;) {
          const step = new AbortController();
          let release = waiting
            ? untilActivationEnds(step, () => new HttpFailure(503, true))
            : () => {};
          let limit: ReturnType<typeof limitOf> | undefined;
          const signal = AbortSignal.any(
            cut
              ? [lifetime.signal, step.signal, cut]
              : [lifetime.signal, step.signal]
          );
          try {
            if (waiting) await pauseOn(clock, activationPauseMs, signal);
            // 요청 상한은 쉼 뒤에 건다(쉼은 활성화 시한에만 묶인다).
            limit = timeout === 0 ? undefined : limitOf(route, timeout);
            const response = await fetch(base + route, {
              method,
              headers,
              body: body === undefined ? undefined : JSON.stringify(body),
              signal: limit ? AbortSignal.any([signal, limit.signal]) : signal,
            }).catch((error: unknown) => {
              throw lostConnectionOr(error, route);
            });
            // 답 본문은 fetch의 signal에 묶여 있다. 받는 동안 이 시도의 시한이 그대로 걸린다.
            if (response.ok) return await take(response);
            // 503 본문은 활성화를 더 기다릴지 정하려고만 읽는다. 첫 시도의 판독이 시한에 끊기면 활성화 중인지 모르는 503이다.
            if (
              response.status !== 503 ||
              (!waiting && activation.signal.aborted)
            ) {
              await response.body?.cancel();
              throw new HttpFailure(response.status);
            }
            if (!waiting)
              release = untilActivationEnds(step, () => new HttpFailure(503));
            if (!pluginsActivating(await parsedBody(response, route)))
              throw new HttpFailure(503);
            waiting = true;
          } catch (error) {
            // "준비 중" 답을 받고 기다리다 활성화 시한이 지났다. 그때 어느 signal이 먼저 끊었든(부르는 쪽의 기다림이 같은 시한에 묶여
            // 있다) 원인은 plugin 활성화가 끝나지 않은 것이다.
            if (
              waiting &&
              activation.signal.aborted &&
              !lifetime.signal.aborted
            )
              throw new HttpFailure(503, true);
            throw error;
          } finally {
            release();
            limit?.clear();
          }
        }
      };
      /** 답 본문은 같은 시도 안에서 버린다. */
      const request = (route: string, options: RequestOptions = {}) =>
        exchange(route, options, async (response) => {
          await response.body?.cancel();
        });
      /** 해석할 수 없거나 객체가 아닌 본문은 빈 값으로 치지 않고 `UnreadableAnswer`다. */
      const json = (route: string, options: RequestOptions = {}) =>
        exchange(route, options, async (response) => {
          const value = await parsedBody(response, route);
          if (!isObject(value))
            throw new UnreadableAnswer(`${options.method ?? "GET"} ${route}`);
          return value;
        });
      /** 본문은 서버의 끝(lifetime)에 묶이고, 실행이 끝나면 `closeServiceThenDrainEvents`가 서버를 닫아 흐름이 끝난다. */
      const events = (route: string) =>
        exchange(route, { timeout: 0 }, async (response) => response);
      /**
       * 첫 확인은 요청 상한에만 묶여, 앞 단계가 길어 활성화 시한이 이미 지났어도 한 번은 본다.
       * 답의 모양이 맞지 않으면(`read`가 던짐) 다시 묻지 않는다.
       */
      const askUntil = async <T>(
        route: string,
        read: (answer: Record<string, unknown>) => T | undefined,
        reason: () => Error
      ): Promise<T> => {
        for (let first = true; ; first = false) {
          const step = new AbortController();
          const release = first ? () => {} : untilActivationEnds(step, reason);
          try {
            if (!first)
              await pauseOn(
                clock,
                catalogPauseMs,
                AbortSignal.any([lifetime.signal, step.signal])
              );
            const value = read(await json(route, { signal: step.signal }));
            if (value !== undefined) return value;
          } finally {
            release();
          }
        }
      };
      /**
       * OpenCode v2.4.0부터 모델 목록은 plugin 활성화를 기다리지 않고 그 순간의 목록을 주므로, 먼저 plugin 목록이 비지 않을 때까지 묻는다.
       * 이 서버의 plugin 목록은 늘 채워진다: 내장 plugin이 들고, 이 연결은 서버마다 조직 도구 plugin을 써 넣는다.
       */
      const settledModels = async <T>(
        pick: (models: ListedModel[]) => T | undefined,
        model = ""
      ): Promise<T> => {
        await askUntil(
          "/api/plugin",
          (answer) => (pluginsIn(answer).length ? true : undefined),
          () => new CatalogNotSettled("plugins")
        );
        let last: ListedModel[] = [];
        return await askUntil(
          "/api/model",
          (answer) => {
            last = modelsIn(answer);
            return pick(last);
          },
          () =>
            last.length
              ? new CatalogNotSettled("model", model)
              : new CatalogNotSettled("models")
        );
      };
      return {
        request,
        events,
        close,
        setInterrupt: (callback: () => void) => {
          interrupt = callback;
        },
        closed: started.done,
        lifetime,
        json,
        choose: (model: string | null) =>
          settledModels(
            model
              ? (models) =>
                  models.find((m) => `${m.providerID}/${m.id}` === model)
              : (models) => models.find(isFree) ?? models[0],
            model ?? ""
          ),
        /** 빈 목록도 확인된 답이다(모델이 없는 설치가 시한까지 기다리지 않는다). */
        list: () => settledModels((models) => models),
      };
    } catch (error) {
      try {
        await cleanup();
      } catch (cleanupError) {
        diagnostic(
          "warn",
          "opencode.preparation-cleanup-failed",
          "could not clean up after preparing the OpenCode server",
          {
            fields: { runId: runId ?? null, connectionId },
            cause: cleanupError,
          }
        );
      }
      throw error;
    }
  }
  const active = new Map<
    string,
    (message: SteerMessage) => Promise<SteerOutcome>
  >();
  const isolatedRuns = new Map<string, number>();
  const copying = new Map<string, Set<Promise<void>>>();
  const catalog = async (signal: AbortSignal) => {
    await prepare();
    const service = await server(signal);
    try {
      return await service.list();
    } finally {
      await service.close();
    }
  };
  /** 실행 중인 서버는 넣은 로그인을 바로 쓴다(2.2.5 확인). */
  const copyLogin = async (
    target: Awaited<ReturnType<typeof server>>,
    signal: AbortSignal
  ) => {
    let source: Awaited<ReturnType<typeof server>> | undefined;
    try {
      if (
        objectsIn(await target.json("/api/credential"), "the login list").length
      )
        return;
      source = await server(signal);
      for (const credential of objectsIn(
        await source.json("/api/credential"),
        "the login list"
      ))
        await target
          .request("/api/credential", {
            method: "POST",
            body: {
              id: credential.id,
              integrationID: credential.integrationID,
              label: credential.label,
              value: credential.value,
              activate: credential.active === true,
            },
          })
          .catch((e: unknown) => {
            if (!(e instanceof HttpFailure && e.status === 409)) throw e;
          });
    } catch (error) {
      diagnostic(
        "warn",
        "opencode.login-move-failed",
        "the OpenCode login could not be moved; the run goes on without it",
        { cause: error }
      );
      // 옮기지 못해도 실행은 그대로 한다. 무료 모델은 로그인 없이 돌고, 로그인이 필요하면 실행 시도가 로그인 필요로 드러난다. 중단은 다음 단계가 처리한다.
    } finally {
      await source?.close();
    }
  };

  const adapter: ProviderConnection["adapter"] = {
    capabilities: {
      steer: true,
      resume: true,
      reinjectInstructionsOnResume: true,
      usageTokens: true,
      usageCost: true,
      precompact: false,
    },
    loginCommand: `pnpm provider:login ${connectionId}`,
    async checkReadiness(signal) {
      try {
        await prepare();
        await runProbe(command, ["--version"], {
          cwd: home,
          env: env(),
          signal,
          timeout: probeTimeoutMs,
          maxBuffer: 65536,
        });
        const listed = await catalog(signal);
        return listed.some(isFree)
          ? { status: "ready", reason: null }
          : { status: "unknown", reason: "credentials_unverified" };
      } catch (error) {
        if (programMissing(error))
          return { status: "not_ready", reason: "program_missing" };
        reportReadinessFailure(connectionId, error);
        return { status: "not_ready", reason: "check_failed" };
      }
    },
    async steer(message) {
      return active.get(message.runId)?.(message) ?? "rejected";
    },
    execute: (request, control) => prepareExecute(request).run(control),
  };
  /** 실행 시도는 서버 하나뿐이라 다음 시도가 없다. 입력은 여기서 한 번 받아 둔다. */
  const prepareExecute = (input: RunRequest): CallPlan => {
    const request = { ...input };
    return {
      followUp: "none",
      run: (control) =>
        gatheringUsers(control, (users) =>
          executeOpenCode(request, control, users)
        ),
    };
  };
  async function executeOpenCode(
    input: RunRequest,
    control: Parameters<RuntimeAdapter["execute"]>[1],
    users: CallUsers
  ): Promise<RunResult> {
    let service: Awaited<ReturnType<typeof server>> | undefined,
      grant: RelayGrant | undefined,
      events: Promise<void> | undefined;
    const organizationId = input.identity.organizationId;
    let counted = false;
    /** 이벤트 흐름은 서비스가 닫혀야 끝나므로 닫기가 실패하면 기다리지 않는다. */
    const closeServiceThenDrainEvents = async () => {
      await service?.close();
      if (events) await settled(events);
    };
    try {
      const organization = folders.organization(input.identity.organizationId);
      const placement = placeAttempt(options.container, organization, input);
      if (!placement) return failure();
      if (placement.container) {
        isolatedRuns.set(
          organizationId,
          (isolatedRuns.get(organizationId) ?? 0) + 1
        );
        counted = true;
      }
      await prepare();
      await mkdir(organization, { recursive: true, mode: 0o700 });
      const copies = placement.container && copying.get(organizationId);
      if (copies && copies.size > 0) {
        await control.emit({
          type: "progress",
          text: "로그인 정보를 옮기는 중이라 끝날 때까지 기다립니다.",
        });
        await Promise.all(copies);
      }
      if (placement.container) {
        const refusal = residueRefusalFor(
          await openCodeLoginResidue(organization)
        );
        if (refusal !== undefined) return { ...failure(), error: refusal };
      }
      let container: ContainerLaunch | undefined;
      try {
        container = placement.container?.({
          cwd: organization,
          program: "opencode",
          destinations: providerDestinations.opencode,
          inbound: 4096,
        });
      } catch (error) {
        if (error instanceof ContainerRefusal)
          return { ...failure(), error: error.message };
        throw error;
      }
      if (placement.container) {
        grant = continueAfterFailure(
          () =>
            relay.grant({
              signal: control.signal,
              organizationId: input.identity.organizationId,
              runId: input.identity.runId,
            }),
          (error) =>
            diagnostic(
              "warn",
              "provider.relay-grant-refused",
              "the isolated run relay refused a grant",
              { fields: { connectionId }, cause: error }
            )
        );
        if (!grant) return { ...failure(), error: relayFailure };
        users.add(grantDrained(grant));
      }
      const runControl = grant
        ? {
            ...control,
            signal: AbortSignal.any([control.signal, grant.failed]),
          }
        : control;
      const relayBase = new URL(
        `/api/relay/${encodeURIComponent(connectionId)}`,
        input.access.toolsBaseUrl
      ).href;
      // Instructions are attached separately; never set agent.system, which replaces the native prompt.
      const config = {
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
        mcp: {
          servers: {
            organization: {
              type: "remote",
              url: new URL("/api/tools/mcp", input.access.toolsBaseUrl).href,
              headers: {
                Authorization: `Bearer ${input.access.token}`,
                // 쓰기 도구는 plugin이 넣는 호출 키 없이는 거부된다(키 없는 쓰기로 우회하지 않음).
                [callKeyRequiredHeader]: "required",
              },
              oauth: false,
              codemode: false,
            },
          },
        },
        // 권한은 이 실행 시도의 환경에만 들어간다. Zen 무료 모델은 공개 키를 그대로 두고 권한은 `x-api-key`로 싣는다.
        // 정책은 따로 나가는 다른 제공자들을 쓰지 않게 한다.
        ...(grant
          ? {
              policies: [
                { action: "provider.use", resource: "*", effect: "deny" },
                {
                  action: "provider.use",
                  resource: "opencode-go",
                  effect: "allow",
                },
                {
                  action: "provider.use",
                  resource: "opencode",
                  effect: "allow",
                },
              ],
              share: "disabled",
              providers: {
                opencode: {
                  settings: { baseURL: `${relayBase}/zen` },
                  headers: { "x-api-key": grant.token },
                },
                "opencode-go": {
                  settings: {
                    baseURL: `${relayBase}/go`,
                    apiKey: grant.token,
                  },
                },
              },
            }
          : {}),
      };
      service = await server(
        runControl.signal,
        config,
        container,
        organization,
        () =>
          control.emit({
            type: "progress",
            text: "먼저 시작한 OpenCode가 준비될 때까지 기다립니다.",
          }),
        input.identity.runId,
        users
      );
      const api = service;
      if (container) {
        if (
          objectsIn(await api.json("/api/credential"), "the login list").length
        )
          return { ...failure(), error: residueRefusal };
      } else if (isolatedRuns.get(organizationId)) {
        // 살아 있는 격리 컨테이너가 조직의 제품 폴더를 넣은 채 돌고 있다.
        await runControl.emit({
          type: "progress",
          text: "같은 조직의 격리 실행이 진행 중이라 연결의 로그인을 조직 폴더로 옮기지 않았습니다.",
        });
      } else {
        const copy = copyLogin(api, runControl.signal);
        const pending = copying.get(organizationId) ?? new Set<Promise<void>>();
        pending.add(copy);
        copying.set(organizationId, pending);
        try {
          await copy;
        } finally {
          pending.delete(copy);
          if (!pending.size) copying.delete(organizationId);
        }
      }
      // 서버가 이 호출의 마지막 실행 시도다. 아래에서는 더 띄우지 않는다.
      users.close();
      const selected = await api.choose(input.model);
      let session: ListedSession | undefined;
      if (typeof input.previousSession?.id === "string") {
        try {
          // 답이 그 세션이 아니면 엉뚱한 세션에 모델을 정하지 않는다.
          session = sessionIn(
            await api.json(
              `/api/session/${encodeURIComponent(input.previousSession.id)}`
            ),
            "the previous session",
            input.previousSession.id
          );
        } catch (e) {
          // 없는 세션도, 받아들이지 않는 세션도 새 세션으로 시작한다. 로그인 오류와 서버 오류는 세션 문제가 아니다.
          if (
            !(e instanceof HttpFailure) ||
            e.status < 400 ||
            e.status >= 500 ||
            e.status === 401 ||
            e.status === 403
          )
            throw e;
          await runControl.emit({
            type: "progress",
            text: "이전 세션을 이어 갈 수 없어 새 세션으로 시작합니다.",
          });
        }
      }
      const model = { providerID: selected.providerID, id: selected.id };
      if (!session)
        session = sessionIn(
          await api.json("/api/session", {
            method: "POST",
            body: {
              location: {
                directory: input.workspace?.cwd ?? organization,
              },
              agent: "build",
              model,
              permissions: [{ action: "*", resource: "*", effect: "allow" }],
            },
          }),
          "the new session"
        );
      else
        await api.request(
          `/api/session/${encodeURIComponent(session.id)}/model`,
          { method: "POST", body: { model } }
        );
      const id = session.id,
        route = `/api/session/${encodeURIComponent(id)}`;
      await api.request(
        `/api/experimental/session/${encodeURIComponent(id)}/instructions/entries/babojubot`,
        {
          method: "PUT",
          body: {
            value: input.instructions.map((file) => file.content).join("\n\n"),
          },
        }
      );
      const before = session;
      let began = false,
        finished = false,
        success = false,
        failedError: unknown;
      let end!: () => void;
      const ended = new Promise<void>((resolve) => {
        end = resolve;
      });
      const stream = await api.events("/api/event");
      if (!stream.body) throw new UnreadableAnswer("the event stream");
      events = (async () => {
        const decoder = new TextDecoder();
        let buffer = "";
        for await (const chunk of chunksOf(stream.body!)) {
          buffer += decoder.decode(chunk, { stream: true });
          if (buffer.length > maxEventLength) buffer = "";
          let boundary: RegExpExecArray | null;
          while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
            const block = buffer.slice(0, boundary.index);
            buffer = buffer.slice(boundary.index + boundary[0].length);
            const data = block
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart())
              .join("\n");
            if (!data) continue;
            const event = orIfUnreadable(
              () => record(JSON.parse(data)),
              undefined
            );
            if (!event) continue;
            const payload = record(event.data);
            if (payload.sessionID !== id) continue;
            if (event.type === "session.execution.started") {
              began = true;
              await runControl.emit({
                type: "progress",
                text: "프로바이더가 작업을 시작했습니다.",
              });
            }
            if (
              began &&
              [
                "session.execution.succeeded",
                "session.execution.failed",
                "session.execution.interrupted",
              ].includes(String(event.type))
            ) {
              finished = true;
              success = event.type === "session.execution.succeeded";
              if (event.type === "session.execution.failed")
                failedError = payload.error;
              end();
              return;
            }
          }
        }
        throw new EventStreamEnded();
      })();
      // Attach a handler immediately: a disconnected stream is a failed attempt, never a false success.
      void events.catch((error: unknown) => {
        if (!runControl.signal.aborted)
          diagnostic(
            "warn",
            "opencode.event-stream-failed",
            "the OpenCode event stream failed; the run ends as failed",
            { cause: error }
          );
        end();
      });
      active.set(input.identity.runId, async (message) => {
        if (!began || finished || runControl.signal.aborted) return "rejected";
        try {
          await api.request(route + "/prompt", {
            method: "POST",
            body: { text: message.body, delivery: "steer" },
            timeout: steerTimeoutMs,
          });
          return "accepted";
        } catch (e) {
          if (e instanceof HttpFailure && e.status >= 400 && e.status < 500)
            return "rejected";
          throw e;
        }
      });
      const cancel = () => {
        void continueAfterFailure(
          () =>
            api.request(route + "/interrupt", {
              method: "POST",
              timeout: interruptRequestMs,
            }),
          (error) =>
            diagnostic(
              "warn",
              "opencode.interrupt-failed",
              "the OpenCode interrupt request failed; the connection is closed",
              { cause: error }
            )
        ).then(() => api.lifetime.abort());
      };
      // Server lifetime uses a separate signal below so interrupt can be sent before escalation.
      api.setInterrupt(cancel);
      if (runControl.signal.aborted) cancel();
      try {
        await api.request(route + "/prompt", {
          method: "POST",
          body: {
            text: JSON.stringify({
              identity: input.identity,
              context: input.context,
              wakeReasons: input.wakeReasons,
            }),
          },
        });
        await Promise.race([ended, api.closed, events]);
        if (grant?.failed.aborted && !control.signal.aborted)
          return { ...failure(), error: relayFailure };
        if (control.signal.aborted)
          return { ...failure(), stopReason: "cancelled", error: null };
        if (!finished) return cutOffFailure();
        // 실패를 같은 요청으로 다시 보내지 않는다. 요청 거부는 다시 보내도 거부된다.
        if (!success) return failedExecution(failedError);
        // 다시 읽은 답이 이 세션이 아니면 다른 세션의 누계로 사용량을 세지 않는다.
        const after = sessionIn(
          await api.json(route),
          "the session after the run",
          id
        );
        return {
          stopReason: "completed",
          error: null,
          summary: null,
          usage: sessionUsage(connectionId, before, after),
          nextSession: { id },
        };
      } finally {
        api.setInterrupt(() => api.lifetime.abort());
      }
    } catch (error) {
      // 감독 실행기를 쓸 수 없어 띄우지 않은 거절은 그 이유가 실행 시도의 실패 원인으로 보이도록 넘긴다.
      if (error instanceof TreeLaunchRefused) throw error;
      if (!control.signal.aborted)
        diagnostic("warn", "opencode.run-failed", "the OpenCode run failed", {
          cause: error,
        });
      if (grant?.failed.aborted && !control.signal.aborted)
        return { ...failure(), error: relayFailure };
      return control.signal.aborted
        ? { ...failure(), stopReason: "cancelled", error: null }
        : failureFor(error);
    } finally {
      grant?.revoke();
      active.delete(input.identity.runId);
      try {
        await closeServiceThenDrainEvents();
      } finally {
        // 컨테이너를 지운 뒤에야 이 격리 실행을 센 것에서 뺀다.
        if (counted) {
          const remaining = (isolatedRuns.get(organizationId) ?? 1) - 1;
          if (remaining) isolatedRuns.set(organizationId, remaining);
          else isolatedRuns.delete(organizationId);
        }
      }
    }
  }
  publishCallPlans(adapter, prepareExecute);
  return {
    id: connectionId,
    label: options.label ?? "OpenCode",
    isolatable: true,
    credentialRelay: relay,
    login: { command, args: ["auth", "login"], env: env() },
    adapter,
    models: [],
    async listModels(signal) {
      return (await catalog(signal)).map((m) => ({
        id: `${m.providerID}/${m.id}`,
        label: typeof m.name === "string" ? m.name : m.id,
      }));
    },
  };
}
function isFree(model: Record<string, unknown>) {
  return (
    Array.isArray(model.cost) &&
    model.cost.length > 0 &&
    model.cost.every(
      (item) => record(item).input === 0 && record(item).output === 0
    )
  );
}
/**
 * 실행 전·후 세션 누계의 차이. 실행 후 값이 없으면 보고 안 됨이고, 실행 전 값이 보고 안 됐으면 0으로 본다(새 세션).
 * 잘못된 값과 줄어든 누계는 그 항목만 비운다.
 */
function sessionUsage(
  provider: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>
): Usage {
  const b = record(before.tokens),
    a = record(after.tokens),
    bc = record(b.cache),
    ac = record(a.cache);
  const delta = (unit: UsageUnit, a: unknown, b: unknown) =>
    subtractUsage(unit, usageAmount(unit, a), usageAmount(unit, b) ?? 0);
  return providerUsage(provider, {
    inputTokens: delta("tokens", a.input, b.input),
    outputTokens: delta("tokens", a.output, b.output),
    cacheReadTokens: delta("tokens", ac.read, bc.read),
    cacheWriteTokens: delta("tokens", ac.write, bc.write),
    costUsd: delta("usd", after.cost, before.cost),
  });
}
