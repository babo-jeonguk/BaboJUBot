import { mkdir, realpath } from "node:fs/promises";
import os from "node:os";
import type { ModelOption, RunRequest, RunResult } from "@babojubot/contracts";
import { failureCode } from "@babojubot/contracts";
import { TreeLaunchRefused } from "@babojubot/process";
import { connectionFolders } from "./folders.ts";
import { dedupeModelOptions, isAuthProblem } from "./host-cli.ts";
import { probeTimeoutMs, startProcess, startupLimitMs } from "./process.ts";
import { record } from "./record.ts";

/** 취소를 알린 뒤 프로그램이 스스로 멈추기를 기다리는 한도. */
const cancelGraceMs = 3_000;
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

/** ACP `configOptions` 배열에서 모델 설정 항목을 찾는다. 없으면 `undefined`다. */
function findModelConfigOption(
  configOptions: unknown
): Record<string, unknown> | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  const entries = configOptions.map(record);
  const byCategory = entries.find(
    (entry) =>
      entry.category === "model" && typeof entry.id === "string" && entry.id
  );
  if (byCategory) return byCategory;
  return entries.find((entry) => entry.id === "model");
}

/** ACP `configOptions` 배열에서 모델 설정 항목의 `id`를 찾는다. 없으면 `undefined`다. */
function findModelConfigId(configOptions: unknown): string | undefined {
  const entry = findModelConfigOption(configOptions);
  return entry && typeof entry.id === "string" ? entry.id : undefined;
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

function parseSelectModelOption(
  rawOption: unknown
): { id: string; label: string } | undefined {
  if (
    rawOption === null ||
    typeof rawOption !== "object" ||
    Array.isArray(rawOption)
  )
    return undefined;
  const option = record(rawOption);
  if (
    typeof option.value !== "string" ||
    option.value.trim().length === 0 ||
    typeof option.name !== "string"
  )
    return undefined;
  return { id: option.value, label: option.name };
}

/**
 * `session/new`·`config_option_update`의 `configOptions`에서 모델 선택 목록을 3상태로 읽는다(fail-closed).
 * 외부 응답 경계에서 배열 원소 구조·모델 항목의 `id` 유효성·중복 모델 항목 여부까지 함께 검증하며,
 * 명확하게 모델 항목이 없을 때만 `"absent"`, 구조·항목이 하나라도 어긋나면 `"invalid"`다.
 */
function modelsFromConfigOptions(configOptions: unknown): ModelListParseResult {
  if (configOptions === undefined || configOptions === null)
    return { status: "absent" };
  if (!Array.isArray(configOptions)) return { status: "invalid" };
  const modelEntries: Record<string, unknown>[] = [];
  for (const rawEntry of configOptions) {
    if (
      rawEntry === null ||
      typeof rawEntry !== "object" ||
      Array.isArray(rawEntry)
    )
      return { status: "invalid" };
    const entry = record(rawEntry);
    if (entry.category === "model" || entry.id === "model") {
      if (typeof entry.id !== "string" || entry.id.trim().length === 0)
        return { status: "invalid" };
      modelEntries.push(entry);
    }
  }
  if (modelEntries.length === 0) return { status: "absent" };
  if (modelEntries.length > 1) return { status: "invalid" };
  const entry = modelEntries[0];
  if (!entry || !Array.isArray(entry.options)) return { status: "invalid" };
  const validated: { id: string; label: string }[] = [];
  for (const rawOption of entry.options) {
    if (
      rawOption === null ||
      typeof rawOption !== "object" ||
      Array.isArray(rawOption)
    )
      return { status: "invalid" };
    const option = record(rawOption);
    if (Object.hasOwn(option, "options")) {
      if (!Array.isArray(option.options)) return { status: "invalid" };
      for (const nested of option.options) {
        const parsed = parseSelectModelOption(nested);
        if (!parsed) return { status: "invalid" };
        validated.push(parsed);
      }
    } else {
      const parsed = parseSelectModelOption(option);
      if (!parsed) return { status: "invalid" };
      validated.push(parsed);
    }
  }
  return { status: "ok", models: dedupeModelOptions(validated) };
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
  if (!Array.isArray(state.availableModels)) return { status: "invalid" };
  const validated: { id: string; label: string }[] = [];
  for (const rawModel of state.availableModels) {
    if (
      rawModel === null ||
      typeof rawModel !== "object" ||
      Array.isArray(rawModel)
    )
      return { status: "invalid" };
    const item = record(rawModel);
    if (
      typeof item.modelId !== "string" ||
      item.modelId.trim().length === 0 ||
      typeof item.name !== "string"
    )
      return { status: "invalid" };
    validated.push({ id: item.modelId, label: item.name });
  }
  return { status: "ok", models: dedupeModelOptions(validated) };
}

type SessionConfigUpdateRecord = {
  /** `config_option_update`가 전달한 `configOptions` 원시 값(누락·비배열이면 `invalid` 판정 대상). */
  configOptions: unknown;
};

function modelsFromSessionResponse(
  opened: Record<string, unknown>,
  configUpdate: SessionConfigUpdateRecord | undefined
): ModelOption[] {
  let fromConfig: ModelListParseResult;
  if (configUpdate !== undefined) {
    // update가 도착했는데 configOptions가 배열이 아니면 이전 목록으로 되돌아가지 않고 실패한다.
    fromConfig = Array.isArray(configUpdate.configOptions)
      ? modelsFromConfigOptions(configUpdate.configOptions)
      : { status: "invalid" };
  } else {
    fromConfig = modelsFromConfigOptions(opened.configOptions);
  }
  if (fromConfig.status === "invalid")
    throw new Error("ACP session model list returned an unexpected shape");
  if (fromConfig.status === "ok") return fromConfig.models;
  const fromAvailable = modelsFromAvailableModels(opened.models);
  if (fromAvailable.status === "invalid")
    throw new Error("ACP session model list returned an unexpected shape");
  if (fromAvailable.status === "ok") return fromAvailable.models;
  return [];
}

/**
 * 프로바이더 ACP 확장 모델 목록 응답(`{ models: [{ value, name, ... }] }`)을 검증하고 읽는다(fail-closed).
 * 일반·그룹 모델 옵션과 같은 `parseSelectModelOption` 검증을 공유한다.
 */
function parseExtensionCatalogModels(
  response: Record<string, unknown>
): ModelOption[] {
  if (!Array.isArray(response.models))
    throw new Error("ACP model catalog returned an unexpected shape");
  const validated: { id: string; label: string }[] = [];
  for (const rawModel of response.models) {
    const parsed = parseSelectModelOption(rawModel);
    if (!parsed)
      throw new Error("ACP model catalog returned an unexpected shape");
    validated.push(parsed);
  }
  return dedupeModelOptions(validated);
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
        if (frame.error) {
          const errObj = record(frame.error);
          const rawCode = errObj.code;
          waiter.reject(
            new AcpRejection(
              String(errObj.message ?? ""),
              typeof rawCode === "number" ? rawCode : undefined
            )
          );
        } else waiter.resolve(record(frame.result));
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
      pending.set(id, { resolve, reject });
      if (!child.write({ jsonrpc: "2.0", id, method, params })) {
        pending.delete(id);
        reject(new AcpProtocolClosed());
      }
    });
  return {
    rpc,
    initialize: () =>
      rpc("initialize", {
        protocolVersion: 1,
        clientCapabilities: buildClientCapabilities(
          options.clientCapabilityMeta
        ),
        clientInfo: { name: "babojubot", version: "0.0.0" },
      }),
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
  let failure: unknown;
  let done: Awaited<ReturnType<typeof startProcess>["done"]> | undefined;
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
        ) {
          models = modelsFromSessionResponse(
            opened,
            updatesBySession.get(opened.sessionId)
          );
        } else {
          throw error;
        }
      }
    } else {
      models = modelsFromSessionResponse(
        opened,
        updatesBySession.get(opened.sessionId)
      );
    }
  } catch (error) {
    failure = error;
  } finally {
    deadline.removeEventListener("abort", onAbort);
    conn.end();
    done = await conn.done;
  }

  if (signal.aborted) throw new Error(`${options.logName} model probe aborted`);
  if (deadline.aborted)
    throw new Error(
      `${options.logName} model probe timed out after ${probeTimeoutMs}ms`
    );
  if (done && !done.ended) {
    const detail =
      done.causes.length > 0 ? done.causes.join(", ") : "cleanup_unconfirmed";
    throw new Error(
      `${options.logName} model probe cleanup failed (${detail})`
    );
  }
  if (models !== undefined) return models;
  if (failure instanceof AcpRejection)
    throw new Error(
      `${options.logName} model probe rejected (code ${failure.code ?? "unknown"})`
    );
  if (failure instanceof AcpProtocolClosed) {
    if (done && done.causes.length > 0)
      throw new Error(
        `${options.logName} model probe failed (${done.causes.join(", ")})`
      );
    if (done && done.code !== null && done.code !== 0)
      throw new Error(
        `${options.logName} model probe exited with code ${done.code}`
      );
    throw new Error(`${options.logName} model probe closed unexpectedly`);
  }
  throw failure instanceof Error
    ? failure
    : new Error(`${options.logName} model probe failed`);
}
