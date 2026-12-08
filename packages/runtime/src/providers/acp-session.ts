import { mkdir, realpath } from "node:fs/promises";
import os from "node:os";
import { z } from "zod";
import type { ModelOption, RunRequest, RunResult } from "@babojubot/contracts";
import { failureCode, modelIdSchema } from "@babojubot/contracts";
import { TreeLaunchRefused } from "@babojubot/process";
import { connectionFolders } from "./folders.ts";
import { dedupeModelOptions, isAuthProblem } from "./host-cli.ts";
import { probeTimeoutMs, startProcess, startupLimitMs } from "./process.ts";
import { record } from "./record.ts";

/** 취소를 알린 뒤 프로그램이 스스로 멈추기를 기다리는 한도. */
export const cancelGraceMs = 3_000;
/** JSON-RPC 오류 코드: 메서드 미지원(-32601), 잘못된 매개변수(-32602). 과도기 ACP 에이전트의 모델 변경 fallback 판단에만 쓴다. */
const jsonRpcMethodNotFound = -32601;
const jsonRpcInvalidParams = -32602;

/** JSON-RPC로 거절한 요청. 문구는 공개 기록에 넣지 않고 로그인 문제·오류 코드만 가른다. */
class AcpRejection extends Error {
  readonly code: number | undefined;
  constructor(message: string, code?: number) {
    super(message);
    this.name = "AcpRejection";
    this.code = code;
  }
}

/**
 * JSON-RPC 응답이 규약 밖의 모양이다: `result`와 `error`가 둘 다 있거나 둘 다 없음, 객체가 아닌 `error`,
 * 협상 결과가 아닌 `initialize` 답. 성공도 거절도 아니라 판정할 수 없는 답이다. 메서드 이름만 남기고 답 내용은 남기지 않는다.
 */
class AcpProtocolError extends Error {
  constructor(method: string) {
    super(`ACP peer answered ${method} outside the protocol`);
    this.name = "AcpProtocolError";
  }
}

/** JSON-RPC 2.0 오류 객체(§5.1). 코드가 정수이고 문구가 문자열인 오류만 코드로 가른다(예: `-32601` 미지원). */
const jsonRpcErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
});

/**
 * JSON-RPC 응답 하나로 기다리던 요청을 끝낸다. 규약(§5)의 응답은 `jsonrpc: "2.0"`이고 `result`와 `error` 가운데 정확히 하나를
 * 가지며 `error`는 객체다. 그 밖은 판정할 수 없는 답(`AcpProtocolError`)이다. 규약 오류 객체가 아닌 오류(코드 없는 오류 등)는
 * 예전 에이전트와의 호환으로 코드 없는 거절로 두고, 코드로 가르는 판정(미지원 fallback)의 근거로 쓰지 않는다.
 */
function settleAnswer(
  waiter: {
    method: string;
    resolve: (value: Record<string, unknown>) => void;
    reject: (error: Error) => void;
  },
  frame: Record<string, unknown>
): void {
  const answered = Object.hasOwn(frame, "result");
  if (frame.jsonrpc !== "2.0" || answered === Object.hasOwn(frame, "error"))
    return waiter.reject(new AcpProtocolError(waiter.method));
  if (answered) return waiter.resolve(record(frame.result));
  if (
    frame.error === null ||
    typeof frame.error !== "object" ||
    Array.isArray(frame.error)
  )
    return waiter.reject(new AcpProtocolError(waiter.method));
  const error = jsonRpcErrorSchema.safeParse(frame.error);
  if (error.success)
    return waiter.reject(new AcpRejection(error.data.message, error.data.code));
  const message = record(frame.error).message;
  waiter.reject(new AcpRejection(typeof message === "string" ? message : ""));
}

/** 응답을 기다리는 동안 ACP 프로세스·파이프가 먼저 닫힌 경우. 호출자가 종료 코드·원인과 함께 진단한다. */
class AcpProtocolClosed extends Error {
  constructor() {
    super("Protocol closed");
    this.name = "AcpProtocolClosed";
  }
}

const acpFailed = (
  error: string | null = "프로바이더 실행이 실패했습니다."
): RunResult => ({
  stopReason: "failed",
  error,
  summary: null,
  usage: null,
  nextSession: null,
});

/** `configOptions` 항목을 모델 설정으로 보는 두 규칙. 앞의 규칙이 우선이다. */
const modelConfigRules = [
  (entry: Record<string, unknown>) => entry.category === "model",
  (entry: Record<string, unknown>) => entry.id === "model",
] as const;

/** `configOptions` 항목이 모델 설정인가. 모델 조회(`modelsFromConfigOptions`)와 실행의 모델 변경(`findModelConfigId`)이 같은 규칙을 쓴다. */
const isModelConfigEntry = (entry: Record<string, unknown>): boolean =>
  modelConfigRules.some((rule) => rule(entry));

/** 비지 않은(공백만이 아닌) 식별자. 값은 바꾸지 않고 그대로 쓴다. */
const acpIdSchema = z.string().refine((id) => id.trim().length > 0);

/**
 * ACP `configOptions` 배열에서 모델 설정 항목의 `id`를 찾는다. 없으면 `undefined`다.
 * `category: "model"` 항목을 먼저 찾고, 없을 때만 `id: "model"` 항목을 쓴다(이 PR 전 실행의 우선순위).
 */
function findModelConfigId(configOptions: unknown): string | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  const entries = configOptions.map(record);
  for (const rule of modelConfigRules)
    for (const entry of entries) {
      const id = acpIdSchema.safeParse(entry.id);
      if (rule(entry) && id.success) return id.data;
    }
  return undefined;
}

/** ACP `initialize` 요청의 `clientCapabilities`를 만든다. 프로바이더별 `_meta` 협상이 있으면 함께 붙인다. */
function buildClientCapabilities(
  meta: Record<string, unknown> | undefined
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
  };
  return meta && Object.keys(meta).length > 0 ? { ...base, _meta: meta } : base;
}

type ModelListParseResult =
  | { status: "ok"; models: ModelOption[] }
  | { status: "absent" }
  | { status: "invalid" };

/**
 * ACP 모델 선택지 하나(`SessionConfigSelectOption`, Cursor 확장 목록의 항목). ID는 계약(`modelIdSchema`)의 범위여야 한다.
 * 묶음 필드(`group`·`options`)를 함께 가진 항목은 선택지도 묶음도 아니라 받지 않는다.
 */
const acpModelChoiceSchema = z.object({
  value: modelIdSchema,
  name: z.string(),
  group: z.never().optional(),
  options: z.never().optional(),
});
/** Cursor 확장 목록의 모델 하나: 선택지에 그 모델의 설정 목록(`configOptions`)이 붙는다(Paseo 참조 구현과 같은 모양). */
const acpCatalogModelSchema = acpModelChoiceSchema.extend({
  configOptions: z.array(z.unknown()),
});
/** ACP 모델 선택지 묶음(`SessionConfigSelectGroup`). */
const acpModelGroupSchema = z.object({
  group: z.string(),
  name: z.string(),
  options: z.array(acpModelChoiceSchema),
  value: z.never().optional(),
});
/**
 * `configOptions` 항목 하나(`SessionConfigOption`). 모델 항목인지 가르는 `id`·`category`와 종류(`type`)가 알려진 타입이어야
 * "모델 항목이 없음"을 믿고 다음 목록으로 넘어갈 수 있다. 다른 설정의 선택지는 쓰지 않으므로 보지 않는다.
 */
const acpConfigOptionsSchema = z.array(
  z.looseObject({
    id: acpIdSchema,
    category: z.string().nullish(),
    type: z.string(),
  })
);
/** 모델 설정 항목: 고르기(`select`)이고, 선택지 목록이나 묶음 목록 하나를 가진다(ACP는 두 모양을 한 목록에 섞지 않는다). */
const acpModelConfigSchema = z.looseObject({
  type: z.literal("select"),
  options: z.union([
    z.array(acpModelChoiceSchema),
    z.array(acpModelGroupSchema),
  ]),
});
/** 구형 `session/new`의 `models.availableModels`(`ModelInfo`). */
const acpAvailableModelsSchema = z.array(
  z.object({ modelId: modelIdSchema, name: z.string() })
);
/** 프로바이더 확장 모델 목록 응답(`{ models: [...] }`). 묶음은 없다. */
const acpCatalogSchema = z.object({ models: z.array(acpCatalogModelSchema) });

/**
 * `session/new`·`config_option_update`의 `configOptions`에서 모델 선택 목록을 3상태로 읽는다(fail-closed).
 * 값이 없을 때(`undefined`·`null`)와 모든 항목이 유효하면서 모델 항목이 없을 때만 `"absent"`이고,
 * 항목·모델 항목·선택지가 하나라도 어긋나거나 모델 항목이 둘 이상이면 `"invalid"`다.
 */
function modelsFromConfigOptions(configOptions: unknown): ModelListParseResult {
  if (configOptions === undefined || configOptions === null)
    return { status: "absent" };
  const entries = acpConfigOptionsSchema.safeParse(configOptions);
  if (!entries.success) return { status: "invalid" };
  const modelEntries = entries.data.filter(isModelConfigEntry);
  if (modelEntries.length === 0) return { status: "absent" };
  if (modelEntries.length > 1) return { status: "invalid" };
  const modelConfig = acpModelConfigSchema.safeParse(modelEntries[0]);
  if (!modelConfig.success) return { status: "invalid" };
  const flat = modelConfig.data.options.flatMap((choice) =>
    choice.group === undefined ? [choice] : choice.options
  );
  return {
    status: "ok",
    models: dedupeModelOptions(
      flat.map((choice) => ({ id: choice.value, label: choice.name }))
    ),
  };
}

/**
 * `session/new`의 구형 `models.availableModels`를 3상태로 읽는다(fail-closed).
 * 필드가 없으면 `"absent"`, 구조·항목이 하나라도 어긋나면 부분 목록 대신 `"invalid"`다.
 */
function modelsFromAvailableModels(modelsField: unknown): ModelListParseResult {
  if (modelsField === undefined || modelsField === null)
    return { status: "absent" };
  if (typeof modelsField !== "object" || Array.isArray(modelsField))
    return { status: "invalid" };
  const state = record(modelsField);
  if (state.availableModels === undefined || state.availableModels === null)
    return { status: "absent" };
  const available = acpAvailableModelsSchema.safeParse(state.availableModels);
  if (!available.success) return { status: "invalid" };
  return {
    status: "ok",
    models: dedupeModelOptions(
      available.data.map((item) => ({ id: item.modelId, label: item.name }))
    ),
  };
}

type SessionConfigUpdateRecord = {
  /** `config_option_update`가 전달한 `configOptions` 원시 값(누락·비배열이면 `invalid` 판정 대상). */
  configOptions: unknown;
};

/**
 * `session/new`의 응답과 그 세션의 마지막 `config_option_update`에서 모델 목록을 읽는다.
 * 어느 목록이든 모양이 어긋나면 `undefined`(판정할 수 없음), 두 목록이 모두 없으면 빈 목록이다.
 */
function modelsFromSessionResponse(
  opened: Record<string, unknown>,
  configUpdate: SessionConfigUpdateRecord | undefined
): ModelOption[] | undefined {
  let fromConfig: ModelListParseResult;
  if (configUpdate !== undefined) {
    // update가 도착했는데 configOptions가 배열이 아니면 이전 목록으로 되돌아가지 않고 실패한다.
    fromConfig = Array.isArray(configUpdate.configOptions)
      ? modelsFromConfigOptions(configUpdate.configOptions)
      : { status: "invalid" };
  } else {
    fromConfig = modelsFromConfigOptions(opened.configOptions);
  }
  switch (fromConfig.status) {
    case "invalid":
      return undefined;
    case "ok":
      return fromConfig.models;
    case "absent":
      break;
  }
  const fromAvailable = modelsFromAvailableModels(opened.models);
  switch (fromAvailable.status) {
    case "invalid":
      return undefined;
    case "ok":
      return fromAvailable.models;
    case "absent":
      return [];
  }
}

/** 프로바이더 ACP 확장 모델 목록 응답(`{ models: [{ value, name, ... }] }`)을 검증하고 읽는다(fail-closed). */
function parseExtensionCatalogModels(response: unknown): ModelOption[] {
  const catalog = acpCatalogSchema.safeParse(response);
  if (!catalog.success)
    throw new Error("ACP model catalog returned an unexpected shape");
  return dedupeModelOptions(
    catalog.data.models.map((choice) => ({
      id: choice.value,
      label: choice.name,
    }))
  );
}

/** `session/request_permission` 선택지에서 `allow_once`를 우선 고르고, 없으면 다른 `allow*` 선택을 고른다. */
function choosePermissionOption(
  listed: unknown
): { optionId: string } | undefined {
  if (!Array.isArray(listed)) return undefined;
  const options = listed
    .map(record)
    .filter(
      (option): option is Record<string, unknown> & { optionId: string } =>
        typeof option.optionId === "string" && option.optionId.length > 0
    );
  const once = options.find((option) => option.kind === "allow_once");
  if (once) return { optionId: once.optionId };
  const anyAllow = options.find((option) =>
    String(option.kind).startsWith("allow")
  );
  return anyAllow ? { optionId: anyAllow.optionId } : undefined;
}

/** 지침과 이번 깨우기. 실행 시도 토큰은 조직 도구 헤더에만 있고 여기 넣지 않는다. */
function promptText(request: RunRequest): string {
  return (
    request.instructions.map((file) => file.content).join("\n\n") +
    "\n\n" +
    JSON.stringify({
      identity: request.identity,
      context: request.context,
      wakeReasons: request.wakeReasons,
    })
  );
}

type AcpStdioConnection = {
  rpc: (method: string, params: unknown) => Promise<Record<string, unknown>>;
  initialize: () => Promise<Record<string, unknown>>;
  write: (frame: Record<string, unknown>) => boolean;
  end: () => void;
  done: ReturnType<typeof startProcess>["done"];
};

/**
 * 공용 ACP v1 JSON-RPC stdio 연결을 열고 요청/응답·권한 요청·`session/update` 프레임을 중계한다.
 * 실행 세션(`runAcpSession`)과 모델 목록 프로브(`probeAcpModels`)가 같은 전송 계층을 공유한다.
 */
function openAcpStdio(options: {
  stateDir: string;
  command: readonly [string, ...string[]];
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  clientCapabilityMeta?: Record<string, unknown>;
  onSessionUpdate?: (params: Record<string, unknown>) => void;
  onPermissionRequest: (
    params: Record<string, unknown>
  ) => { optionId: string } | undefined;
}): AcpStdioConnection {
  let sequence = 0;
  const pending = new Map<
    number,
    {
      method: string;
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: Error) => void;
    }
  >();
  const child = startProcess({
    stateDir: options.stateDir,
    command: options.command,
    args: [...options.args],
    cwd: options.cwd,
    env: options.env,
    onFrame: async (raw) => {
      const frame = record(raw);
      if (typeof frame.id === "number" && !frame.method) {
        const waiter = pending.get(frame.id);
        if (!waiter) return;
        pending.delete(frame.id);
        // 기다리던 요청은 여기서 반드시 끝낸다(아래 판정은 던지지 않는다). 지운 뒤 끝내지 못하면 그 요청은 영영 끝나지 않는다.
        settleAnswer(waiter, frame);
        return;
      }
      if (frame.method === "session/update") {
        options.onSessionUpdate?.(record(frame.params));
        return;
      }
      if (typeof frame.id !== "number" && typeof frame.id !== "string") return;
      if (typeof frame.method !== "string") return;
      if (frame.method === "session/request_permission") {
        const chosen = options.onPermissionRequest(record(frame.params));
        child.write({
          jsonrpc: "2.0",
          id: frame.id,
          result: {
            outcome: chosen
              ? { outcome: "selected", optionId: chosen.optionId }
              : { outcome: "cancelled" },
          },
        });
        return;
      }
      // 처리하지 않는 요청을 열어 두면 턴이 끝나지 않는다.
      child.write({
        jsonrpc: "2.0",
        id: frame.id,
        error: {
          code: jsonRpcMethodNotFound,
          message: "Method not supported",
        },
      });
    },
  });
  void child.done.then(() => {
    for (const waiter of pending.values())
      waiter.reject(new AcpProtocolClosed());
    pending.clear();
  });
  const rpc = (method: string, params: unknown) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { method, resolve, reject });
      if (!child.write({ jsonrpc: "2.0", id, method, params })) {
        pending.delete(id);
        reject(new AcpProtocolClosed());
      }
    });
  return {
    rpc,
    // ACP v1만 말한다. 에이전트가 협상 결과로 다른 판을 답하거나 판을 답하지 않으면 세션을 열지 않는다(ACP `initialize`).
    initialize: async () => {
      const initialized = await rpc("initialize", {
        protocolVersion: 1,
        clientCapabilities: buildClientCapabilities(
          options.clientCapabilityMeta
        ),
        clientInfo: { name: "babojubot", version: "0.0.0" },
      });
      if (initialized.protocolVersion !== 1)
        throw new AcpProtocolError("initialize");
      return initialized;
    },
    write: child.write,
    end: child.end,
    done: child.done,
  };
}

export type AcpSessionOptions = {
  /** 진단 로그에 남길 연결 이름. */
  logName: string;
  /** 제품 데이터 폴더(`BABOJUBOT_HOME`). 연결 폴더(복구 기록)와 조직별 작업 폴더를 `connectionFolders`로 나눈다. */
  dataDir: string;
  /** 연결 ID. */
  connectionId: string;
  command: readonly [string, ...string[]];
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  /** `initialize`의 `clientCapabilities._meta`에 실을 프로바이더 협상 메타데이터. */
  clientCapabilityMeta?: Record<string, unknown>;
};

export type AcpModelProbeOptions = AcpSessionOptions & {
  /**
   * `session/new` 뒤에 호출할 프로바이더 확장 모델 목록 RPC(예: `"cursor/list_available_models"`).
   * `-32601`(Method not found)로 거절되면 `session/new`의 `configOptions`·`models.availableModels`로 fallback한다.
   */
  catalogExtensionMethod?: string;
};

/**
 * 표준 ACP(Agent Client Protocol) v1 stdio 세션을 한 번 실행한다.
 * - 격리 실행 요청(`request.execution === "container"`)은 인증 중계 없는 호스트 연결이 우회 실행되지 않도록 거절한다.
 * - 프로세스 복구 기록은 연결 폴더(`providers/<연결>`)에만 두고, `workspace`가 없는 `planning` 실행의 `cwd`는
 *   조직별 폴더(`providers/<연결>/organizations/<조직>`)로 분리해 복구 기록과 다른 조직에서 격리한다.
 * - 조직 도구 bearer는 ACP `session/new`·`session/load`의 `mcpServers`로만 넘기고 디스크나 명령 인수에 쓰지 않는다.
 * - `initialize`의 `agentCapabilities.loadSession`과 세션 `configOptions`(`config_option_update` 포함)를 읽어
 *   모델 변경 메서드(`session/set_config_option` / 과도기·구버전 `session/set_model`)를 일반화한다.
 */
export async function runAcpSession(
  options: AcpSessionOptions,
  request: RunRequest,
  control: {
    signal: AbortSignal;
    emit: (activity: unknown) => Promise<void>;
  }
): Promise<RunResult> {
  if (request.execution === "container")
    return acpFailed(
      "이 프로바이더 연결은 격리 실행에서 쓸 인증 중계가 아직 검증되지 않아 실행하지 않았습니다."
    );
  if (control.signal.aborted)
    return { ...acpFailed(null), stopReason: "cancelled" };
  try {
    const folders = connectionFolders(options.dataDir, options.connectionId);
    await mkdir(folders.connection, { recursive: true, mode: 0o700 });
    let cwd: string;
    if (request.workspace?.cwd) {
      cwd = await realpath(request.workspace.cwd);
    } else {
      const organizationDir = folders.organization(
        request.identity.organizationId
      );
      await mkdir(organizationDir, { recursive: true, mode: 0o700 });
      cwd = await realpath(organizationDir);
    }
    if (control.signal.aborted)
      return { ...acpFailed(null), stopReason: "cancelled" };

    const mcpServers = [
      {
        type: "http",
        name: "organization",
        url: new URL("/api/tools/mcp", request.access.toolsBaseUrl).href,
        headers: [
          { name: "Authorization", value: `Bearer ${request.access.token}` },
        ],
      },
    ];
    const sessionParams = (targetSessionId?: string) => ({
      ...(targetSessionId ? { sessionId: targetSessionId } : {}),
      cwd,
      mcpServers,
    });
    const previous =
      typeof request.previousSession?.id === "string"
        ? request.previousSession.id
        : null;
    let activeSessionId: string | undefined;
    let configOptions: unknown[] | undefined;
    let prompting = false;
    let startup: ReturnType<typeof setTimeout> | undefined;
    let ending: ReturnType<typeof setTimeout> | undefined;

    const conn = openAcpStdio({
      stateDir: folders.connection,
      command: options.command,
      args: options.args,
      cwd,
      env: options.env,
      clientCapabilityMeta: options.clientCapabilityMeta,
      onSessionUpdate: (params) => {
        const update = record(params.update);
        if (
          update.sessionUpdate === "config_option_update" &&
          Array.isArray(update.configOptions) &&
          (params.sessionId === activeSessionId ||
            (!activeSessionId && params.sessionId === previous))
        )
          configOptions = update.configOptions;
      },
      onPermissionRequest: (params) =>
        // 취소된 실행에 뒤늦게 도착한 권한 요청은 승인하지 않고 cancelled로 거절한다.
        control.signal.aborted
          ? undefined
          : choosePermissionOption(params.options),
    });
    const cancel = () => {
      if (activeSessionId && prompting) {
        const sent = conn.write({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: activeSessionId },
        });
        if (sent) ending ??= setTimeout(() => conn.end(), cancelGraceMs);
        else conn.end();
      } else conn.end();
    };
    control.signal.addEventListener("abort", cancel, { once: true });
    startup = setTimeout(() => conn.end(), startupLimitMs);
    let sessionError: string | undefined;
    let modelRefused = false;
    let outcome: Record<string, unknown> | undefined;
    let done: Awaited<ReturnType<typeof startProcess>["done"]> | undefined;

    /** 첫 시도가 `fallbackCodes`에 해당하는 거절일 때만 `fallback`을 한 번 더 시도한다. */
    const tryModelWithFallback = async (
      primary: () => Promise<Record<string, unknown>>,
      fallback: () => Promise<Record<string, unknown>>,
      fallbackCodes: readonly number[]
    ): Promise<void> => {
      try {
        await primary();
      } catch (error) {
        if (
          error instanceof AcpRejection &&
          !isAuthProblem(error.message) &&
          error.code !== undefined &&
          fallbackCodes.includes(error.code)
        ) {
          await fallback();
          return;
        }
        throw error;
      }
    };

    const selectModel = async (
      targetSessionId: string,
      model: string
    ): Promise<void> => {
      const setByConfigOption = (configId: string) =>
        conn.rpc("session/set_config_option", {
          sessionId: targetSessionId,
          configId,
          value: model,
        });
      const setByLegacyMethod = () =>
        conn.rpc("session/set_model", {
          sessionId: targetSessionId,
          modelId: model,
        });
      try {
        const discovered = findModelConfigId(configOptions);
        if (discovered !== undefined) {
          await setByConfigOption(discovered);
          return;
        }
        if (configOptions !== undefined) {
          // configOptions가 내려왔지만 모델 항목이 없는 과도기 ACP 에이전트는 session/set_model을 먼저 시도한다.
          await tryModelWithFallback(
            setByLegacyMethod,
            () => setByConfigOption("model"),
            [jsonRpcMethodNotFound]
          );
          return;
        }
        // configOptions 자체가 없는 경우: 표준 session/set_config_option 후 -32601/-32602일 때만 session/set_model로 fallback한다.
        await tryModelWithFallback(
          () => setByConfigOption("model"),
          setByLegacyMethod,
          [jsonRpcMethodNotFound, jsonRpcInvalidParams]
        );
      } catch (error) {
        if (error instanceof AcpRejection && !isAuthProblem(error.message))
          modelRefused = true;
        throw error;
      }
    };

    try {
      if (control.signal.aborted) cancel();
      else {
        const initialized = await conn.initialize();
        const canLoadSession =
          record(initialized.agentCapabilities).loadSession !== false;
        if (previous && canLoadSession)
          try {
            const loaded = await conn.rpc(
              "session/load",
              sessionParams(previous)
            );
            activeSessionId = previous;
            if (Array.isArray(loaded.configOptions))
              configOptions = loaded.configOptions;
          } catch (error) {
            if (!(error instanceof AcpRejection)) throw error;
            if (isAuthProblem(error.message)) throw error;
            // 실패한 session/load 도중 받은 configOptions가 새 세션으로 누출되지 않게 초기화한다.
            configOptions = undefined;
          }
        if (!activeSessionId) {
          const opened = await conn.rpc("session/new", sessionParams());
          if (typeof opened.sessionId !== "string" || !opened.sessionId)
            throw new AcpRejection("session id missing");
          activeSessionId = opened.sessionId;
          if (Array.isArray(opened.configOptions))
            configOptions = opened.configOptions;
          if (previous)
            await control.emit({
              type: "progress",
              text: "이전 세션을 이어 갈 수 없어 새 세션으로 시작합니다.",
            });
        }
        if (request.model) await selectModel(activeSessionId, request.model);
        clearTimeout(startup);
        startup = undefined;
        await control.emit({
          type: "progress",
          text: "프로바이더가 작업을 시작했습니다.",
        });
        prompting = true;
        if (control.signal.aborted) cancel();
        else
          outcome = await conn.rpc("session/prompt", {
            sessionId: activeSessionId,
            prompt: [{ type: "text", text: promptText(request) }],
          });
      }
    } catch (error) {
      if (error instanceof AcpRejection) sessionError = error.message;
      if (!control.signal.aborted && !modelRefused)
        console.warn(
          `[provider] the ${options.logName} session ended without a result (${failureCode(error)})`
        );
    } finally {
      if (startup) clearTimeout(startup);
      control.signal.removeEventListener("abort", cancel);
      conn.end();
      done = await conn.done;
      if (ending) clearTimeout(ending);
    }
    if (control.signal.aborted)
      return { ...acpFailed(null), stopReason: "cancelled" };
    if (outcome?.stopReason === "end_turn" && activeSessionId)
      return {
        stopReason: "completed",
        error: null,
        summary: null,
        usage: null,
        nextSession: { id: activeSessionId },
      };
    if (sessionError !== undefined && isAuthProblem(sessionError))
      return { ...acpFailed(), errorCode: "login_required" };
    if (done !== undefined && isAuthProblem(done.stderr))
      return { ...acpFailed(), errorCode: "login_required" };
    if (modelRefused)
      return acpFailed("고른 모델을 쓸 수 없어 실행하지 않았습니다.");
    return acpFailed();
  } catch (error) {
    if (error instanceof TreeLaunchRefused) throw error;
    if (!control.signal.aborted)
      console.warn(
        `[provider] the ${options.logName} run failed (${failureCode(error)})`
      );
    return control.signal.aborted
      ? { ...acpFailed(null), stopReason: "cancelled" }
      : acpFailed();
  }
}

/**
 * 짧은 ACP v1 stdio 프로브 세션을 열어 선택 가능한 모델 목록을 조회한다.
 * - `initialize` → `session/new(mcpServers: [])`만 수행하며, CLI의 저장된 기본 모델을 바꾸지 않도록 모델 전환 RPC를 보내지 않는다.
 * - `catalogExtensionMethod`가 지정되면 우선 호출하고, `-32601`(Method not found)일 때만 `session/new`의 `configOptions`·`models.availableModels`로 fallback한다.
 * - 시한(`probeTimeoutMs`)과 호출자 `signal`을 하나의 절대 기한으로 묶어 종료·정리를 보장하고,
 *   원시 peer 오류 문구는 밖으로 내보내지 않는다.
 */
export async function probeAcpModels(
  options: AcpModelProbeOptions,
  signal: AbortSignal
): Promise<ModelOption[]> {
  if (signal.aborted) throw new Error(`${options.logName} model probe aborted`);
  const deadline = AbortSignal.any([
    signal,
    AbortSignal.timeout(probeTimeoutMs),
  ]);
  const folders = connectionFolders(options.dataDir, options.connectionId);
  await mkdir(folders.connection, { recursive: true, mode: 0o700 });
  const cwd = await realpath(os.tmpdir());
  if (signal.aborted) throw new Error(`${options.logName} model probe aborted`);
  if (deadline.aborted)
    throw new Error(
      `${options.logName} model probe timed out after ${probeTimeoutMs}ms`
    );

  const updatesBySession = new Map<string, SessionConfigUpdateRecord>();
  const conn = openAcpStdio({
    stateDir: folders.connection,
    command: options.command,
    args: options.args,
    cwd,
    env: options.env,
    clientCapabilityMeta: options.clientCapabilityMeta,
    onSessionUpdate: (params) => {
      const update = record(params.update);
      if (
        update.sessionUpdate === "config_option_update" &&
        typeof params.sessionId === "string"
      )
        updatesBySession.set(params.sessionId, {
          configOptions: Object.hasOwn(update, "configOptions")
            ? update.configOptions
            : null,
        });
    },
    // 모델 조회 프로브는 도구를 실행하지 않으므로 권한 요청을 모두 취소로 거절한다.
    onPermissionRequest: () => undefined,
  });

  const onAbort = () => {
    conn.end();
  };
  deadline.addEventListener("abort", onAbort, { once: true });

  let models: ModelOption[] | undefined;
  /** 확장 목록이 미지원(`-32601`)이라 세션 목록을 쓸 세션. 목록은 프로그램이 끝나 그 출력을 모두 처리한 뒤에 정한다. */
  let fallbackSession:
    { opened: Record<string, unknown>; id: string } | undefined;
  let failure: unknown;
  let done: Awaited<ReturnType<typeof startProcess>["done"]>;
  try {
    if (deadline.aborted) throw new AcpProtocolClosed();
    await conn.initialize();
    const opened = await conn.rpc("session/new", { cwd, mcpServers: [] });
    if (typeof opened.sessionId !== "string" || !opened.sessionId)
      throw new AcpRejection("session id missing");
    if (options.catalogExtensionMethod) {
      try {
        const catalog = await conn.rpc(options.catalogExtensionMethod, {});
        models = parseExtensionCatalogModels(catalog);
      } catch (error) {
        if (
          error instanceof AcpRejection &&
          error.code === jsonRpcMethodNotFound
        )
          fallbackSession = { opened, id: opened.sessionId };
        else throw error;
      }
    } else fallbackSession = { opened, id: opened.sessionId };
  } catch (error) {
    failure = error;
  } finally {
    deadline.removeEventListener("abort", onAbort);
    conn.end();
    done = await conn.done;
  }
  // 프로그램이 낸 갱신(`config_option_update`)을 모두 처리한 뒤의 마지막 상태로 세션 목록을 읽는다.
  const sessionModels =
    fallbackSession === undefined
      ? undefined
      : modelsFromSessionResponse(
          fallbackSession.opened,
          updatesBySession.get(fallbackSession.id)
        );
  const requestFailure =
    failure ??
    (fallbackSession !== undefined && sessionModels === undefined
      ? new Error("ACP session model list returned an unexpected shape")
      : undefined);
  const listed = models ?? sessionModels;

  /**
   * 프로브 프로그램이 정상으로 끝났는가. 끝을 확인했고(`ended`), 실패한 시작·입력·정리가 없고, 종료 코드 0으로 끝났거나
   * 입력을 닫은 뒤에도 돌아서 이쪽이 껐어야 한다. 이쪽이 끈 끝의 신호·종료 코드는 운영체제가 정하므로 보지 않는다
   * (POSIX는 신호, Windows는 종료 코드 1). 스스로 죽었거나 바깥이 끈 끝은 정상이 아니다.
   */
  const ending = ((): Error | undefined => {
    if (!done.ended)
      return new Error(
        `${options.logName} model probe cleanup failed (${done.causes.join(", ") || "cleanup_unconfirmed"})`
      );
    if (done.broken || done.causes.length > 0)
      return new Error(
        `${options.logName} model probe failed (${done.causes.join(", ") || "broken"})`
      );
    if (done.code === 0 || done.stoppedAfterInputClosed) return undefined;
    return new Error(
      done.code === null
        ? `${options.logName} model probe ended by ${done.signal ?? "an unknown signal"}`
        : `${options.logName} model probe exited with code ${done.code}`
    );
  })();
  /**
   * 프로브를 멈춘 첫 원인. 연결이 닫히기 전에 난 요청 실패(거절·규약 밖 답·응답 해석 실패)가 가장 먼저이고, 그다음이 취소와 시한이다.
   * 연결이 닫혀 끝난 요청은 그 닫힘의 원인(취소·시한·프로그램의 끝)을 말한다. 원시 peer 문구는 담지 않는다.
   */
  const first = ((): Error | undefined => {
    if (requestFailure instanceof AcpRejection)
      return new Error(
        `${options.logName} model probe rejected (code ${requestFailure.code ?? "unknown"})`
      );
    if (
      requestFailure !== undefined &&
      !(requestFailure instanceof AcpProtocolClosed)
    )
      return requestFailure instanceof Error
        ? requestFailure
        : new Error(`${options.logName} model probe failed`);
    if (signal.aborted)
      return new Error(`${options.logName} model probe aborted`);
    if (deadline.aborted)
      return new Error(
        `${options.logName} model probe timed out after ${probeTimeoutMs}ms`
      );
    if (requestFailure === undefined) return undefined;
    return (
      ending ?? new Error(`${options.logName} model probe closed unexpectedly`)
    );
  })();
  if (first !== undefined) {
    // 끝의 실패는 따로 남기고 첫 원인을 덮지 않는다.
    if (ending !== undefined && ending !== first)
      console.warn(`[provider] the ${ending.message}`);
    throw first;
  }
  // 목록은 유효한 답을 낸 뒤 정상으로 끝난 프로브의 것만 돌려준다.
  if (ending !== undefined) throw ending;
  if (listed === undefined)
    throw new Error(`${options.logName} model probe failed`);
  return listed;
}
