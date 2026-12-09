import { lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, lstat, open, rm, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ProviderConnection,
  RunResult,
  Usage,
  SteerMessage,
  SteerOutcome,
} from "@babojubot/contracts";
import {
  callKeyRequiredHeader,
  continueAfterFailure,
  failureCode,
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
import { providerUsage } from "./usage.ts";
import { realClock, TreeLaunchRefused, type Clock } from "@babojubot/process";
import {
  startProcess,
  probeTimeoutMs,
  startupLimitMs,
  commandFor,
  providerEnvironment,
  probeEnding,
  runProbe,
} from "./process.ts";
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
import { providerDestinations } from "./destinations.ts";
import { connectionFolders } from "./folders.ts";
import { record } from "./record.ts";
import { attemptFolder } from "./attempt-folder.ts";
const failure = (): RunResult => ({
  stopReason: "failed",
  error: "프로바이더 실행이 실패했습니다.",
  summary: null,
  usage: null,
  nextSession: null,
});
/** 실행 시도에 남는 제품 문구에 붙이는 HTTP 상태. 100–599 정수만 붙이고, 그 밖의 값은 붙이지 않는다. */
const httpNote = (status: unknown) =>
  typeof status === "number" &&
  Number.isInteger(status) &&
  status >= 100 &&
  status <= 599
    ? `(HTTP ${status})`
    : "";
/**
 * 실행 시도가 실패로 끝난 경계마다 사용자에게 보이는 제품 문구(#305). 문구는 제품이 쓴 고정 문장이고, 사용자가 할 일만 담는다.
 * 응답 본문·원문 오류·자격 증명·연구 입력은 넣지 않는다. 진단에는 오류의 code만 로그로 남는다.
 */
const failedWith = (error: string): RunResult => ({ ...failure(), error });
const notReadyFailure = () =>
  failedWith(
    `OpenCode가 ${pluginActivationMs / 1000}초 안에 준비를 마치지 못해 실행을 시작하지 않았습니다. OpenCode 설정과 plugin을 확인한 뒤 다시 실행해 주세요.`
  );
const noModelsFailure = () =>
  failedWith(
    "OpenCode에서 쓸 수 있는 모델을 찾지 못해 실행을 시작하지 않았습니다. 프로바이더 로그인과 OpenCode 설정을 확인해 주세요."
  );
/** `model`은 조직이 고른 모델 ID다. 사용자가 고칠 값이라 문구에 넣는다. */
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
/**
 * 2.2.6 `session.execution.failed`의 `data.error`(type·선택 status)를 공개할 수 있는 종료 결과로 바꾼다.
 * 원문 `message`·`response.body`는 모델 서비스의 응답·연구 내용·비밀값을 담을 수 있어 옮기지 않고, 제품이 쓴 문구만 쓴다.
 * 요청 거부와 명시적 인증 실패는 각자의 안내로, 그 밖의 종류는 모르는 실패 종류로 알린다. 종류(`type`)를 글자로 읽을 수 없는
 * 오류는 모르는 종류와 다른, 읽을 수 없는 종료 정보다(#305).
 */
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
/** 서버가 실패로 답한 요청. 진단에는 HTTP 상태가 코드(`HTTP_503` 등)로 남는다. */
class HttpFailure extends Error {
  readonly status: number;
  readonly code: string;
  /** plugin 활성화 중이라는 답을 받고 기다리다 활성화 시한(`pluginActivationMs`)에 끊겼는가. */
  readonly activating: boolean;
  /** `activating`: plugin 활성화 중이라는 답을 받고 기다리다 활성화 시한(`pluginActivationMs`)에 끊겼다. 그 밖의 실패 답과 다른 code로 남는다. */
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
/** 제품이 아는 모양이 아닌 OpenCode 답(#305). 무엇의 답이었는지만 담고, 본문은 담지 않는다. */
class UnreadableAnswer extends Error {
  readonly code = "unreadable_answer";
  constructor(what: string) {
    super(`OpenCode answered ${what} in a shape the product does not know`);
  }
}
/**
 * 모델 목록 기다림이 활성화 시한(`pluginActivationMs`)에 끊겼다(#305). `stage`는 그때 기다리던 것이다: `plugins`는 첫 plugin
 * 활성화 회차가 끝나지 않음, `models`는 활성화 뒤에도 모델 목록이 빔, `model`은 목록에 지정한 모델이 없음.
 */
class CatalogNotSettled extends Error {
  readonly code: string;
  readonly stage: "plugins" | "models" | "model";
  /** 지정한 모델(`stage`가 `model`일 때). */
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
/** 요청이 상한(`requestTimeoutMs` 등) 안에 답(본문 포함)을 마치지 못했다. */
class RequestTimedOut extends Error {
  readonly code = "request_timed_out";
  constructor(route: string) {
    super(`OpenCode did not answer ${route} in time`);
  }
}
/** 요청하거나 답 본문을 읽는 중 서버와의 연결이 끊겼다(`cause`: fetch가 알린 네트워크 오류). */
class ConnectionLost extends Error {
  readonly code = "connection_lost";
  constructor(route: string, cause: unknown) {
    super(`The connection to OpenCode was lost during ${route}`, { cause });
  }
}
/**
 * fetch와 답 본문 읽기의 실패에서 끊긴 연결을 가린다. fetch는 네트워크 오류를 `TypeError`로, 끊긴(abort) 요청은 그 signal의 이유로
 * 거절한다(WHATWG Fetch). 그래서 `TypeError`만 끊긴 연결이고, 시한·취소의 이유(제품의 오류, `AbortError`)는 그대로 둔다.
 */
const lostConnectionOr = (error: unknown, route: string) =>
  error instanceof TypeError ? new ConnectionLost(route, error) : error;
/**
 * 답 본문을 JSON 값으로 받는다. 받다가 끊기면 그 이유(끊긴 연결은 `ConnectionLost`)로 실패하고, JSON이 아니면 `undefined`다. 어떤
 * 모양이어야 하는지는 부르는 쪽이 정한다(503 "준비 중" 판정, `json`의 객체 판정).
 */
async function parsedBody(response: Response, route: string) {
  const text = await response.text().catch((error: unknown) => {
    throw lostConnectionOr(error, route);
  });
  return orIfUnreadable(() => JSON.parse(text) as unknown, undefined);
}
/**
 * 서버가 주소를 알리기 전에 끝났다(`closed`), 시작 상한(`startupLimitMs`) 안에 주소를 알리지 않았다(`timeout`), 격리 실행의 역방향
 * 중계를 열지 못했다(`relay`).
 */
class ServerStartFailed extends Error {
  readonly code: string;
  constructor(kind: "closed" | "timeout" | "relay") {
    super(`The OpenCode server did not start (${kind})`);
    this.code = `server_start_${kind}`;
  }
}
/** 실행이 끝났다는 이벤트 없이 이벤트 흐름이 끝났거나 읽다가 끊겼다(`cause`: 끊긴 이유). */
class EventStreamEnded extends Error {
  readonly code = "event_stream_ended";
  constructor(cause?: unknown) {
    super(
      "The OpenCode event stream ended before the run ended",
      cause === undefined ? undefined : { cause }
    );
  }
}
/**
 * 이벤트 흐름의 조각. 읽다가 끊기면(서버가 끝나 연결이 끊김 등) 끝난 흐름과 같은 원인(`EventStreamEnded`)으로 실패한다. 부르는 쪽이
 * 먼저 그만두면 흐름을 닫는다(스트림 iterator의 `return`).
 */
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
/**
 * 실행 시도가 실패로 끝난 원인을 공개 결과로 바꾼다. 취소와 인증 중계 실패는 부르는 쪽이 먼저 가린다. 제품이 아는 원인만 각자의
 * 문구로 알리고, 그 밖의 예외는 일반 실패다.
 */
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
// OpenCode 답의 판독 경계(#305). 답은 종류마다 아래 판독 하나로만 읽고, 제품이 아는 모양이 아니면 빈 값·기본값으로 접지 않고
// `UnreadableAnswer`로 실패한다. 각 판독은 제품이 쓰는 최소 필수 필드만 본다.
/** 배열이 아닌 객체인가. */
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** OpenCode 답의 `data` 목록. 목록이 아니면 제품이 아는 모양이 아니다(빈 목록으로 치지 않는다). */
function listIn(answer: Record<string, unknown>, what: string): unknown[] {
  if (!Array.isArray(answer.data)) throw new UnreadableAnswer(what);
  return answer.data;
}
/** 항목마다 객체인 `data` 목록(로그인 목록 등). 객체가 아닌 항목이 있으면 `UnreadableAnswer`다. */
function objectsIn(
  answer: Record<string, unknown>,
  what: string
): Record<string, unknown>[] {
  return listIn(answer, what).map((item) => {
    if (!isObject(item)) throw new UnreadableAnswer(what);
    return item;
  });
}
/**
 * plugin 목록(`plugin.list`). 항목마다 OpenCode `Plugin.Info`의 필수 필드가 있어야 한다: `source`(글자 `type`), `state`(글자
 * `status`), `features`(객체). 이 스키마는 v2.2.6·v2.3.2·v2.4.0·v2.4.2에서 같다(packages/schema/src/plugin.ts; `id`는 선택). 깨진
 * 항목이 하나라도 있으면 목록 전체가 읽을 수 없는 답이다(모델 목록과 같은 규칙). 값(어느 상태인지)은 판정하지 않는다: 활성화가
 * 끝났는지는 이 판독을 지난 항목이 있는지로만 본다.
 */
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
/** 세션 답의 `data`. `id`는 OpenCode 세션의 필수 필드다. */
type ListedSession = Record<string, unknown> & { id: string };
/**
 * 세션 답(만들기·이전 세션 조회·실행 뒤 다시 읽기가 함께 쓴다). `data`가 객체이고 `id`가 글자여야 하며, 조회한 세션이면
 * (`expected`) 그 id여야 한다. 사용량 필드(`tokens`·`cost`)는 선택이라 여기서 보지 않는다(없으면 보고 안 됨, `sessionUsage`).
 */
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
/** 모델 목록의 항목. `id`·`providerID`는 OpenCode `Model.Info`의 필수 필드다. */
type ListedModel = Record<string, unknown> & { id: string; providerID: string };
/** 모델 목록. 항목마다 `id`·`providerID`가 글자가 아니면 목록 전체를 읽을 수 없는 답으로 본다(실행·준비 확인·목록 조회가 같다). */
function modelsIn(answer: Record<string, unknown>): ListedModel[] {
  return objectsIn(answer, "the model list").map((item) => {
    const { id, providerID } = item;
    if (typeof id !== "string" || typeof providerID !== "string")
      throw new UnreadableAnswer("the model list");
    return { ...item, id, providerID };
  });
}
/**
 * OpenCode가 Location의 plugin 활성화를 다 기다리지 못했다는 답인가. 2.2.6은 서버를 연 뒤에도 plugin 활성화를 이어 가고, 모델 목록 등
 * Location 경로는 활성화를 5초 기다린 뒤에도 끝나지 않으면 503 `{ _tag: "ServiceUnavailableError", service: "plugin" }`으로 답한다
 * (server/src/location.ts `awaitPlugins`). 이 모양만 "준비 중"으로 보고, 그 밖의 실패 답은 실패다. v2.4.0부터는 이 기다림 없이 그
 * 순간의 목록을 200으로 주므로, 모델 목록은 plugin 목록을 준비 신호로 삼아 다시 읽는다(`askUntil`, #305).
 */
const pluginsActivating = (body: unknown) => {
  const answer = record(body);
  return (
    answer._tag === "ServiceUnavailableError" && answer.service === "plugin"
  );
};
/**
 * 서버 주소를 받은 때부터의 plugin 활성화 시한. 그 안에서는 "준비 중" 답만 다시 묻는다(공식 Desktop 클라이언트도 이 답에만 다시
 * 묻는다: client/src/service-probe.ts). "준비 중" 답을 받은 뒤의 기다림(쉼·다시 묻기의 답과 그 본문·그 503 본문 판독)이 이 시한에 끊기면
 * `plugins_not_activated`, 첫 답의 503 본문 판독이 끊기면 활성화 중인지 모르는 503(`HTTP_503`)으로 실패한다. 모델 목록이 차기를
 * 기다리는 다시 묻기(`askUntil`)도 같은 활성화 기다림이라 이 시한 하나에 묶인다(#305).
 */
export const pluginActivationMs = 60_000;
/** 실행을 멈출 때 서버에 보내는 중단 요청(`/interrupt`) 하나의 상한. 답을 기다리지 않고 그 뒤 서버를 끈다. */
export const interruptRequestMs = 1500;
/** "준비 중" 답 뒤 다시 묻기 전의 쉼. 서버가 답하기 전에 이미 5초 기다리므로, 곧바로 답한 경우에도 연달아 묻지 않게만 한다. */
export const activationPauseMs = 1_000;
/**
 * 200으로 온 plugin·모델 목록이 아직 차지 않았을 때 다시 묻기 전의 쉼(#305). v2.4는 목록을 기다리지 않고 바로 답하므로 짧게 둔다
 * (v2.4.2 실제 CLI에서 목록이 차기까지 0.97–1.95초).
 */
export const catalogPauseMs = 250;
/** `clock`으로 `ms`를 쉰다. `signal`이 끝나면 타이머를 풀고 그 이유로 거절한다. */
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
/** 서버 요청의 응답(본문 포함) 제한. 모델 목록은 실제로 몇 초씩 걸린다. 지나면 `RequestTimedOut`이다. */
export const requestTimeoutMs = 60_000;
/** 끼워 넣기 응답 제한. 시험은 끼워 넣기를 기다리는 시한을 이것으로 계산한다(내보내기만, 값은 그대로). */
export const steerTimeoutMs = 10_000;
/** 이보다 큰 이벤트는 메모리를 지키려고 버린다. */
const maxEventLength = 64 * 1024 * 1024;
/**
 * OpenCode의 인증 중계(#148). Go 구독 모델은 연결의 Go 키를 쓰고, Zen 무료 모델은 연결의 로그인 없이 공개 키를 쓴다.
 * Google 프로토콜을 쓰는 Go 모델은 경로가 없다.
 */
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
/**
 * 인증 중계가 이 컴퓨터에서 연결의 Go 키를 읽는다. 컨테이너에는 키를 주지 않는다.
 * DB가 없거나 값이 Go 키가 아니면 `undefined`다. 그 밖의 읽기 오류는 던진다.
 */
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
/** 확인한 저장소를 개인 폴더로 복사해 읽는 최대 크기. 이보다 크면 확인하지 않고 남은 로그인으로 본다. */
const residueCopyMaxBytes = 512 * 1024 * 1024;
/** 저장소를 개인 폴더로 복사할 때 읽는 조각. */
const residueChunkBytes = 1024 * 1024;
/**
 * 확인한 파일 하나를 처음부터 위치를 명시해 읽어 개인 폴더 `destination`에 쓰면서 SHA-256을 계산한다.
 * `from.info.size`나 읽은 합이 `limit`을 넘으면 `unsafe`다. `destination` handle은 이 함수가 닫고, `from`은 부르는 쪽이 닫는다.
 * 위치를 명시해 읽으므로 handle의 현재 위치가 달라도 같은 구간을 읽는다.
 */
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
          console.warn(
            `[provider] a login store handle could not be closed (${failureCode(error)})`
          )
      );
  }
}
/**
 * 같은 handle을 위치 0부터 최대 `length` 바이트(파일이 더 짧으면 끝까지) 다시 읽어 읽은 바이트 수와 SHA-256을 돌려준다.
 * 복사한 구간이 그대로인지 확인하는 데 쓴다. `from`은 닫지 않는다.
 */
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
/** 파일 핸들에 다 쓸 때까지 쓴다. */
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
 * 조직의 제품 폴더에 남은 로그인 흔적이 있는가. 서버를 띄우기 전에 보므로, 그 폴더의 로그인을 읽을 수 있는
 * 컨테이너는 시작하지 않는다. 값은 읽지 않고 표의 개수만 센다. 저장소는 확인한 폴더의 handle로 열어 개인 폴더에 복사한 뒤 읽는다:
 * 링크는 따라가지 않고 FIFO에서는 기다리지 않으며, 복사본의 크기가 제한을 넘으면 남은 로그인으로 본다.
 *
 * DB와 WAL을 각각 한 handle로 처음부터 읽어 사본에 쓰면서 SHA-256을 계산하고, 둘 다 복사한 뒤 같은 handle로 DB 전체와 WAL의
 * 앞부분(복사한 바이트 수만큼)을 다시 읽어 비교한다. 체크포인트가 복사 사이에 WAL의 프레임을 DB로 옮기고 WAL을 비우면, 옛 DB와
 * 빈 WAL을 복사해 정상으로 열리지만 행을 0개로 세는 사본이 된다. DB가 그대로면 그 사이 체크포인트가 DB를 바꾸지 않았고, WAL의
 * 앞부분이 그대로면 WAL이 재시작(새 salt의 머리로 처음부터 다시 씀)되지 않았다. 끝에 새 프레임이 붙는 것은 앞부분을 바꾸지
 * 않으므로 같은 조직의 OpenCode가 쓰는 중이어도 통과하며, 사본을 열면 SQLite는 salt·checksum이 맞는 마지막 commit 프레임까지만
 * 쓴다(https://www.sqlite.org/walformat.html §3 Recovery). 둘 중 하나라도 다르면 사본이 원본의 어느 한 때와도 같다고 할 수
 * 없으므로 확인하지 못한 것으로 보고 그 이유를 돌려준다(fail closed). 내용이 그대로여도 그 사이 DB나 WAL의 이름이 다른 파일로
 * 바뀌었으면(WAL이 새로 생겼거나 사라진 것 포함) 읽은 것이 그 이름의 저장소라고 할 수 없으므로 같은 이유로 돌려준다. 체크포인트는 DB를 바꾸고
 * (https://www.sqlite.org/fileformat2.html §4.3 Checkpoint Algorithm), WAL 재시작은 머리의 salt를 바꾼다(같은 문서
 * §4.4 WAL Reset).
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
              console.warn(
                "[provider] the OpenCode login store changed place while it was opened; the remaining login could not be checked"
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
              console.warn(
                "[provider] the OpenCode login store changed place while it was opened; the remaining login could not be checked"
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
            // 복사한 handle의 내용이 그대로여도 그 사이 이름이 다른 파일로 바뀌었으면, 읽은 것은 지금 그 이름의 저장소가 아니다(DB와
            // WAL이 서로 다른 저장소의 짝일 수도 있다). 두 이름이 아직 읽은 그 파일일 때(WAL은 열 때 없었으면 지금도 없을 때)만 사본을
            // 그 저장소로 본다.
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
              console.warn(
                "[provider] the OpenCode login store changed while it was copied; the remaining login could not be checked"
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
                  console.warn(
                    `[provider] the copied OpenCode store could not be closed; its folder ${copyFolder} is kept (${failureCode(error)})`
                  )
              );
              if (!closed) return;
              await continueAfterFailure(
                () => rm(copyFolder, { recursive: true, force: true }),
                (error) =>
                  console.warn(
                    `[provider] the copied OpenCode store folder could not be removed (${failureCode(error)})`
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
                      console.warn(
                        `[provider] a login store handle could not be closed (${failureCode(error)})`
                      )
                  ),
              closedWal === undefined
                ? undefined
                : continueAfterFailure(
                    () => closedWal.handle.close(),
                    (error) =>
                      console.warn(
                        `[provider] a login store handle could not be closed (${failureCode(error)})`
                      )
                  ),
            ]);
          }
        }
      );
    },
    { state: "unverified", reason: "unreadable" },
    (error) =>
      console.warn(
        `[provider] the OpenCode login store could not be read; the remaining login could not be checked (${failureCode(error)})`
      )
  );
}
export function createOpenCodeProvider(options: {
  dataDir: string;
  command?: readonly [string, ...string[]];
  id?: string;
  label?: string;
  container?: ContainerSettings;
  /** 인증 중계 설정. 시험·합성 검증이 상류를 바꾸고 검증 여부를 정한다. 제품은 기본값(공식 상류, 검증됨: 2026-11-12 실제 구독으로 확인)을 쓴다. */
  relay?: { upstream?: string; verified?: boolean };
  /** plugin 활성화 시한과 그 쉼을 재는 시계. 시험이 넣고, 제품은 실제 시계. 프로그램 시작·끄기 시한에는 쓰지 않는다. */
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
  /** 그 제품 폴더로 띄우는 환경. 로그인과 세션은 그 폴더의 DB 하나에 함께 있다. */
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
      console.warn(
        "[provider] /etc/opencode exists; OpenCode will also read this machine's system configuration"
      );
    }
  };
  const startups = new Map<string, Promise<void>>();
  /**
   * 같은 제품 폴더의 서버는 하나씩 띄운다. 새 폴더에 서버 둘이 함께 뜨면 그 폴더의 DB를 함께 만들다 하나가 끝난다
   * (2.2.6 실제 CLI 확인: `table … already exists`, #147). 띄우는 동안만 차례를 지키며, 띄운 서버의 실행은 함께 돈다.
   * 차례를 기다리다 취소되면 기다림을 그만두고 차례를 넘긴다.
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
      // 먼저 시작한 서버가 아직 뜨는 중이면 실행 활동에 알린다.
      if (ahead) await waiting?.();
      await Promise.race([
        previous,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(new Error("Provider stopped"));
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
    runId?: string
  ) {
    const release = await startupTurn(productHome, signal, waiting);
    try {
      return await launch(signal, config, container, productHome, runId);
    } finally {
      release();
    }
  }
  /** 서버 하나를 띄워 첫 응답(주소)까지 기다린다. */
  async function launch(
    signal: AbortSignal,
    config: Record<string, unknown>,
    container: ContainerLaunch | undefined,
    productHome: string,
    runId?: string
  ) {
    const attempt = attemptFolder(
        await mkdtemp(path.join(productHome, "attempt-")),
        { kind: "attempt folder", connection: connectionId, runId }
      ),
      directory = attempt.path,
      password = crypto.randomUUID();
    const lifetime = new AbortController();
    let interrupt: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let listening = false;
    let cleaned = false;
    const abort = () => {
      if (interrupt) interrupt();
      else lifetime.abort();
    };
    /** 지금까지 만든 것 중 이미 있는 것만 되돌린다. 성공한 뒤 부르는 `close`도 이것을 한 번만 쓴다. */
    const cleanup = async () => {
      if (cleaned) return;
      cleaned = true;
      if (timer) clearTimeout(timer);
      lifetime.abort();
      // 맡긴 서버를 끝내고 그 끝을 확인한 뒤에만 폴더를 지운다(`attemptFolder`의 `remove`).
      await attempt.remove();
      if (listening) signal.removeEventListener("abort", abort);
    };
    const close = cleanup;
    try {
      // 조직 도구 호출마다 같은 호출 키를 넣는 plugin. 설정 폴더의 `plugins/`는 OpenCode가 스스로 읽는다.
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
      // 이 실행 시도 폴더(설정)를 쓰는 서버. 폴더가 띄우고 맡으며, 폴더 정리가 끝내고 그 끝을 기다린다.
      const started = attempt.usedBy(() =>
        startProcess({
          // 프로세스 기록은 에이전트가 고칠 수 있는 조직 폴더가 아니라 연결 폴더에 둔다.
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
                // 컨테이너에는 네트워크가 없다. 컨테이너 안 서버는 중계가 이 컴퓨터 loopback에 연 주소로만 제어한다(비밀번호 인증 유지).
                const parsed = orIfUnreadable(() => new URL(url), undefined);
                if (parsed?.protocol === "http:") {
                  try {
                    resolveUrl(await started.inboundOrigin());
                  } catch (error) {
                    console.warn(
                      `[provider] the OpenCode inbound relay could not open; stopping the server (${failureCode(error)})`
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
      const stop = () => started.end();
      lifetime.signal.addEventListener("abort", stop, { once: true });
      if (lifetime.signal.aborted) stop();
      timer = setTimeout(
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
      clearTimeout(timer);
      const headers = {
        authorization:
          "Basic " + Buffer.from("opencode:" + password).toString("base64"),
        "content-type": "application/json",
      };
      // plugin 활성화 시한: 서버 주소를 받은 때부터 `pluginActivationMs`. 한 서버의 활성화 기다림(다시 물을지 정하는 503 본문 판독, 쉼,
      // 다시 묻기의 답과 그 본문)은 모두 이 시한 하나에 묶인다. 서버가 끝나면(lifetime) 타이머를 푼다.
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
      /** 시도 하나(`step`)를 활성화 시한에 잇는다. 시한이 지났거나 지나면 `reason()`으로 그 시도를 끊는다. 돌려준 함수로 푼다. */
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
      /**
       * 요청 시도 하나의 상한 타이머(주입한 시계). 지나면 `RequestTimedOut`으로 끊는다. 시도를 연 쪽(`exchange`)이 그 시도가 끝날 때
       * (성공·실패·끊김 모두) `clear`로 푼다.
       */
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
        /** 시도 하나(요청과 답 받기)의 상한. */
        timeout?: number;
        /** 부르는 쪽이 이 요청과 답 받기를 끊는 signal(모델 목록 기다림이 다시 묻기를 활성화 시한에 묶는다). */
        signal?: AbortSignal;
      };
      /**
       * 서버에 묻고 성공한 답을 `take`로 받는 작업 하나(#305). 요청부터 `take`가 답 본문을 다 받을 때까지가 한 시도이고, 그 시도의
       * 시한(요청 상한 `timeout`, "준비 중" 답 뒤라면 활성화 시한도)과 그 이음은 시도가 끝나면(성공·실패·끊김 모두) 푼다. `timeout`이
       * 0이면 상한이 없다(이벤트 흐름만, `events`). "준비 중"(503) 답이면 시한 안에서 쉬고 다시 묻는다: 그 뒤의 시도는 쉼부터 답 본문
       * 끝까지 활성화 시한에 묶이고, 시한에 끊기면 `plugins_not_activated`로 실패한다.
       */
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
        // 이 호출이 plugin 활성화 중이라는 답을 받아 기다리는 중인가.
        let waiting = false;
        for (;;) {
          // 시도 하나(쉼, 요청, 답 받기)를 끊는 signal.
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
            // 503 본문은 활성화를 더 기다릴지 정하려고만 읽는다(`pluginsActivating`). 시한이 지나 정할 것이 없으면 읽지 않고, 읽는
            // 동안은 시한에 묶인다. 첫 시도의 판독이 시한에 끊기면 활성화 중인지 모르는 503이다. JSON이 아닌 본문은 "준비 중"이 아니다.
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
      /** 본문을 쓰지 않는 요청(POST 등). 답 본문은 같은 시도 안에서 버린다. */
      const request = (route: string, options: RequestOptions = {}) =>
        exchange(route, options, async (response) => {
          await response.body?.cancel();
        });
      /**
       * 요청의 답 본문을 JSON 객체로 읽는다. 본문 읽기는 그 시도의 시한에 묶여, 끊기면 그 이유로 실패한다. 해석할 수 없거나 객체가
       * 아닌 본문은 빈 값으로 치지 않고 `UnreadableAnswer`다(#305).
       */
      const json = (route: string, options: RequestOptions = {}) =>
        exchange(route, options, async (response) => {
          const value = await parsedBody(response, route);
          if (!isObject(value))
            throw new UnreadableAnswer(`${options.method ?? "GET"} ${route}`);
          return value;
        });
      /**
       * 이벤트 흐름(`/api/event`). 상한 없이 답을 그대로 돌려주고, 그 본문은 서버의 끝(lifetime)에 묶인다. 정리: 읽기를 먼저 그만두면
       * `chunksOf`가 흐름을 닫고, 실행이 끝나면 execute의 정리(`closeServiceThenDrainEvents`)가 서버를 닫아(lifetime) 흐름이 끝난다.
       */
      const events = (route: string) =>
        exchange(route, { timeout: 0 }, async (response) => response);
      /**
       * 같은 서버에 `route`를 다시 물어 `read`가 값을 돌려줄 때까지 기다린다(#305). 첫 확인은 다른 요청처럼 서버의 끝(lifetime)과 요청
       * 상한(`requestTimeoutMs`)에만 묶여, 앞 단계(로그인 옮기기 등)가 길어 활성화 시한이 이미 지났어도 한 번은 본다. 그 뒤의 쉼과
       * 다시 묻기(요청과 본문 읽기)는 활성화 시한에 묶이고, 시한에 끊기면 `reason()`(그때까지 본 것으로 정한 원인)으로 실패한다.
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
       * 활성화가 끝난 뒤의 모델 목록에서 `pick`이 고른 것(#305). OpenCode v2.4.0(#63814)부터 모델 목록은 plugin 활성화를 기다리지
       * 않고 그 순간의 목록을 주므로, 먼저 plugin 목록이 비지 않을 때까지 묻는다. plugin 목록(`plugin.list`)은 빈 목록으로 시작해 첫
       * 활성화 회차가 로컬 plugin(설정의 모델 공급자 `opencode.config.provider` 포함)을 모두 불러온 뒤에만 채워진다(v2.2.6–v2.4.2
       * core/src/plugin.ts `inventory`, core/src/plugin/supervisor.ts `activate`; v2.4.0 릴리스 노트가 한 번 쓰는 클라이언트에 권하는
       * 기다림). 이 서버는 늘 채워진다: OpenCode 내장 plugin이 목록에 들고, 이 연결은 서버마다 설정 폴더의 `plugins/`에 조직 도구
       * plugin을 써 넣는다(`launch` 앞부분). 그 뒤 모델 목록을 `pick`이 값을 줄 때까지 다시 읽는다. 시한에 끊기면 마지막으로 본 목록이
       * 비었으면 `models`, 아니면 지정한 모델이 없는 `model`이다.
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
        /**
         * 실행에 쓸 모델. 지정한 모델(`providerID/id`)은 목록에 나타날 때까지 기다린다. 정하지 않았으면 활성화 뒤 비지 않은 목록에서
         * 비용이 들지 않도록 무료 모델을 먼저 고르고, 없으면 그 연결이 제공하는 첫 모델을 쓴다.
         */
        choose: (model: string | null) =>
          settledModels(
            model
              ? (models) =>
                  models.find((m) => `${m.providerID}/${m.id}` === model)
              : (models) => models.find(isFree) ?? models[0],
            model ?? ""
          ),
        /** 활성화 뒤의 첫 모델 목록. 빈 목록도 확인된 답이다(모델이 없는 설치가 시한까지 기다리지 않는다). */
        list: () => settledModels((models) => models),
      };
    } catch (error) {
      try {
        await cleanup();
      } catch (cleanupError) {
        console.warn(
          `[provider] could not clean up after preparing the OpenCode server of run ${runId ?? "(none)"} on connection ${connectionId}`,
          cleanupError
        );
      }
      throw error;
    }
  }
  const active = new Map<
    string,
    (message: SteerMessage) => Promise<SteerOutcome>
  >();
  /** 조직마다 살아 있는 격리 실행 수. 그동안 이 컴퓨터의 실행은 그 조직 폴더로 연결의 로그인을 옮기지 않는다(PR #171 SP-2). */
  const isolatedRuns = new Map<string, number>();
  /** 조직마다 진행 중인 로그인 옮기기. 격리 실행은 이것이 끝난 뒤에 남은 로그인을 확인한다. */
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
  /**
   * 조직 폴더에 로그인이 하나도 없으면 연결의 로그인을 옮겨 넣는다. `auth import`와 같은 규칙으로 같은 ID는 건너뛰고, 세션은 옮기지 않는다.
   * 실행 중인 서버는 넣은 로그인을 바로 쓴다(2.2.5 확인). 옮기지 못하면(로그인 목록을 주지 않는 판, 이 컴퓨터에 프로그램이 없음 등) 건너뛰고 그대로 돈다.
   */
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
      console.warn(
        `[provider] the OpenCode login could not be moved; the run goes on without it (${failureCode(error)})`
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
        // 프로그램이 있는지만 본다. 어떤 판이든 실제로 동작하면 쓴다.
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
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT")
          return { status: "not_ready", reason: "program_missing" };
        console.warn(
          `[provider] the ${connectionId} readiness check failed (${probeEnding(e)})`
        );
        return { status: "not_ready", reason: "check_failed" };
      }
    },
    async steer(message) {
      return active.get(message.runId)?.(message) ?? "rejected";
    },
    async execute(input, control) {
      let service: Awaited<ReturnType<typeof server>> | undefined,
        grant: RelayGrant | undefined,
        events: Promise<void> | undefined;
      const organizationId = input.identity.organizationId;
      let counted = false;
      /** 서비스를 닫은 뒤 그 이벤트 흐름이 끝나기를 기다린다. 이벤트 흐름은 서비스가 닫혀야 끝나므로 닫기가 실패하면 기다리지 않는 한 단계다. */
      const closeServiceThenDrainEvents = async () => {
        await service?.close();
        if (events) await settled(events);
      };
      try {
        // 그 조직의 제품 폴더로 돈다.
        const organization = folders.organization(
          input.identity.organizationId
        );
        const placement = placeAttempt(options.container, organization, input);
        if (!placement) return failure();
        // 같은 조직의 격리 실행이 살아 있는 동안 이 컴퓨터의 실행은 그 조직 폴더로 연결의 로그인을 옮기지 않는다(PR #171 SP-2).
        if (placement.container) {
          isolatedRuns.set(
            organizationId,
            (isolatedRuns.get(organizationId) ?? 0) + 1
          );
          counted = true;
        }
        await prepare();
        await mkdir(organization, { recursive: true, mode: 0o700 });
        // 이 컴퓨터의 실행이 옮기던 로그인은 다 옮겨진 뒤에 본다. 기다릴 옮기기가 있으면 실행 활동에 알린다.
        const copies = placement.container && copying.get(organizationId);
        if (copies && copies.size > 0) {
          await control.emit({
            type: "progress",
            text: "로그인 정보를 옮기는 중이라 끝날 때까지 기다립니다.",
          });
          await Promise.all(copies);
        }
        // 격리 실행은 조직 폴더에 남은 로그인을 컨테이너가 읽을 수 있으므로, 서버를 띄우기 전에 확인하고 시작하지 않는다.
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
            // 이 컴퓨터가 컨테이너 안 OpenCode 서버를 중계의 역방향 연결로 부른다.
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
              console.warn(
                `[provider] the isolated run relay refused a grant (${failureCode(error)})`
              )
          );
          if (!grant) return { ...failure(), error: relayFailure };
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
          input.identity.runId
        );
        const api = service;
        // 격리 실행에는 연결의 로그인을 옮기지 않는다(#148). 조직 폴더에 옮겨 둔 로그인이 남아 있으면 컨테이너가 읽을 수 있으므로 시작하지 않는다.
        if (container) {
          if (
            objectsIn(await api.json("/api/credential"), "the login list")
              .length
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
          const pending =
            copying.get(organizationId) ?? new Set<Promise<void>>();
          pending.add(copy);
          copying.set(organizationId, pending);
          try {
            await copy;
          } finally {
            pending.delete(copy);
            if (!pending.size) copying.delete(organizationId);
          }
        }
        const selected = await api.choose(input.model);
        let session: ListedSession | undefined;
        if (typeof input.previousSession?.id === "string") {
          try {
            // 답이 그 세션이 아니면 엉뚱한 세션에 모델을 정하지 않는다(#305).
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
              value: input.instructions
                .map((file) => file.content)
                .join("\n\n"),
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
            console.warn(
              `[provider] the OpenCode event stream failed; the run ends as failed (${failureCode(error)})`
            );
          end();
        });
        active.set(input.identity.runId, async (message) => {
          if (!began || finished || runControl.signal.aborted)
            return "rejected";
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
              console.warn(
                `[provider] the OpenCode interrupt request failed; the connection is closed (${failureCode(error)})`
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
          // 다시 읽은 답이 이 세션이 아니면 다른 세션의 누계로 사용량을 세지 않는다(#305).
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
          console.warn(
            `[provider] the OpenCode run failed (${failureCode(error)})`
          );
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
    },
  };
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
