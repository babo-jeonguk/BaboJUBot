import { mkdir, realpath } from "node:fs/promises";
import os from "node:os";
import { z } from "zod";
import type { ModelOption, RunRequest, RunResult } from "@babojubot/contracts";
import { failureCode, modelIdSchema } from "@babojubot/contracts";
import { TreeLaunchRefused } from "@babojubot/process";
import { openAcpConnection } from "./acp-connection.ts";
import { connectionFolders } from "./folders.ts";
import { dedupeModelOptions, isAuthProblem } from "./host-cli.ts";
import {
  methodNotFound,
  ProtocolClosed,
  ProtocolRejection,
} from "./json-rpc-connection.ts";
import { ModelListFailure } from "./model-list-failure.ts";
import { probeTimeoutMs, runEndMs, startupLimitMs } from "./process.ts";
import { record } from "./record.ts";

export const cancelGraceMs = 3_000;
/** ACP 프로그램(cursor·kiro·grok) 실행이 멈춘 뒤 돌아오기까지: 취소를 알린 뒤의 유예(`cancelGraceMs`)와 실행 시도의 끝. */
export const acpRunEndMs = cancelGraceMs + runEndMs;
const jsonRpcInvalidParams = -32602;

const acpFailed = (
  error: string | null = "프로바이더 실행이 실패했습니다."
): RunResult => ({
  stopReason: "failed",
  error,
  summary: null,
  usage: null,
  nextSession: null,
});

const modelConfigRules = [
  (entry: Record<string, unknown>) => entry.category === "model",
  (entry: Record<string, unknown>) => entry.id === "model",
] as const;

const isModelConfigEntry = (entry: Record<string, unknown>): boolean =>
  modelConfigRules.some((rule) => rule(entry));

const acpIdSchema = z.string().refine((id) => id.trim().length > 0);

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

type ModelListParseResult =
  | { status: "ok"; models: ModelOption[] }
  | { status: "absent" }
  | { status: "invalid" };

/** 묶음 필드(`group`·`options`)를 함께 가진 항목은 선택지도 묶음도 아니라 받지 않는다. */
const acpModelChoiceSchema = z.object({
  value: modelIdSchema,
  name: z.string(),
  group: z.never().optional(),
  options: z.never().optional(),
});
/** Paseo 참조 구현과 같은 모양이다. */
const acpCatalogModelSchema = acpModelChoiceSchema.extend({
  configOptions: z.array(z.unknown()),
});
const acpModelGroupSchema = z.object({
  group: z.string(),
  name: z.string(),
  options: z.array(acpModelChoiceSchema),
  value: z.never().optional(),
});
/** `id`·`category`·`type`이 알려진 타입이어야 "모델 항목이 없음"을 믿고 다음 목록으로 넘어갈 수 있다. */
const acpConfigOptionsSchema = z.array(
  z.looseObject({
    id: acpIdSchema,
    category: z.string().nullish(),
    type: z.string(),
  })
);
/** ACP는 선택지 목록과 묶음 목록을 한 목록에 섞지 않는다. */
const acpModelConfigSchema = z.looseObject({
  type: z.literal("select"),
  options: z.union([
    z.array(acpModelChoiceSchema),
    z.array(acpModelGroupSchema),
  ]),
});
const acpAvailableModelsSchema = z.array(
  z.object({ modelId: modelIdSchema, name: z.string() })
);
const acpCatalogSchema = z.object({ models: z.array(acpCatalogModelSchema) });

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
  configOptions: unknown;
};

/** 어느 목록이든 모양이 어긋나면 `undefined`(판정할 수 없음), 두 목록이 모두 없으면 빈 목록이다. */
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

function parseExtensionCatalogModels(response: unknown): ModelOption[] {
  const catalog = acpCatalogSchema.safeParse(response);
  if (!catalog.success)
    throw new ModelListFailure(
      { code: "CATALOG_SHAPE" },
      "ACP model catalog returned an unexpected shape"
    );
  return dedupeModelOptions(
    catalog.data.models.map((choice) => ({
      id: choice.value,
      label: choice.name,
    }))
  );
}

/** 실행 시도 토큰은 조직 도구 헤더에만 있고 여기 넣지 않는다. */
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

export type AcpSessionOptions = {
  logName: string;
  dataDir: string;
  connectionId: string;
  command: readonly [string, ...string[]];
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  clientCapabilityMeta?: Record<string, unknown>;
};

export type AcpModelProbeOptions = AcpSessionOptions & {
  catalogExtensionMethod?: string;
};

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
    const previous =
      typeof request.previousSession?.id === "string"
        ? request.previousSession.id
        : null;
    let activeSessionId: string | undefined;
    let configOptions: unknown[] | undefined;
    let prompting = false;
    let startup: ReturnType<typeof setTimeout> | undefined;
    let ending: ReturnType<typeof setTimeout> | undefined;

    const conn = openAcpConnection({
      stateDir: folders.connection,
      command: options.command,
      args: [...options.args],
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
      allowsTools: () => !control.signal.aborted,
    });
    const cancel = () => {
      if (activeSessionId && prompting) {
        if (conn.cancel(activeSessionId))
          ending ??= setTimeout(() => conn.close(), cancelGraceMs);
        else conn.close();
      } else conn.close();
    };
    control.signal.addEventListener("abort", cancel, { once: true });
    startup = setTimeout(() => conn.close(), startupLimitMs);
    let refusal: ProtocolRejection | undefined;
    let modelRefused = false;
    let outcome: Record<string, unknown> | undefined;
    let done: Awaited<typeof conn.done> | undefined;

    const tryModelWithFallback = async (
      primary: () => Promise<Record<string, unknown>>,
      fallback: () => Promise<Record<string, unknown>>,
      fallbackCodes: readonly number[]
    ): Promise<void> => {
      try {
        await primary();
      } catch (error) {
        if (
          error instanceof ProtocolRejection &&
          !error.peerMessageMatches(isAuthProblem) &&
          error.rpcCode !== undefined &&
          fallbackCodes.includes(error.rpcCode)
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
        conn.request("session/set_config_option", {
          sessionId: targetSessionId,
          configId,
          value: model,
        });
      const setByLegacyMethod = () =>
        conn.request("session/set_model", {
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
            [methodNotFound]
          );
          return;
        }
        // configOptions 자체가 없는 경우: 표준 session/set_config_option 후 -32601/-32602일 때만 session/set_model로 fallback한다.
        await tryModelWithFallback(
          () => setByConfigOption("model"),
          setByLegacyMethod,
          [methodNotFound, jsonRpcInvalidParams]
        );
      } catch (error) {
        if (
          error instanceof ProtocolRejection &&
          !error.peerMessageMatches(isAuthProblem)
        )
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
            const loaded = await conn.request("session/load", {
              sessionId: previous,
              cwd,
              mcpServers,
            });
            activeSessionId = previous;
            if (Array.isArray(loaded.configOptions))
              configOptions = loaded.configOptions;
          } catch (error) {
            if (!(error instanceof ProtocolRejection)) throw error;
            if (error.peerMessageMatches(isAuthProblem)) throw error;
            // 실패한 session/load 도중 받은 configOptions가 새 세션으로 누출되지 않게 초기화한다.
            configOptions = undefined;
          }
        if (!activeSessionId) {
          const { sessionId, opened } = await conn.openSession({
            cwd,
            mcpServers,
          });
          activeSessionId = sessionId;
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
          outcome = await conn.request("session/prompt", {
            sessionId: activeSessionId,
            prompt: [{ type: "text", text: promptText(request) }],
          });
      }
    } catch (error) {
      if (error instanceof ProtocolRejection) refusal = error;
      if (!control.signal.aborted && !modelRefused)
        console.warn(
          `[provider] the ${options.logName} session ended without a result (${failureCode(error)})`
        );
    } finally {
      if (startup) clearTimeout(startup);
      control.signal.removeEventListener("abort", cancel);
      conn.close();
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
    if (refusal?.peerMessageMatches(isAuthProblem))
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

/** CLI의 저장된 기본 모델을 바꾸지 않도록 모델 전환 RPC를 보내지 않는다. */
export async function probeAcpModels(
  options: AcpModelProbeOptions,
  signal: AbortSignal
): Promise<ModelOption[]> {
  if (signal.aborted)
    throw new ModelListFailure(
      { code: "ABORTED" },
      `${options.logName} model probe aborted`
    );
  const deadline = AbortSignal.any([
    signal,
    AbortSignal.timeout(probeTimeoutMs),
  ]);
  const folders = connectionFolders(options.dataDir, options.connectionId);
  await mkdir(folders.connection, { recursive: true, mode: 0o700 });
  const cwd = await realpath(os.tmpdir());
  if (signal.aborted)
    throw new ModelListFailure(
      { code: "ABORTED" },
      `${options.logName} model probe aborted`
    );
  if (deadline.aborted)
    throw new ModelListFailure(
      { code: "TIMED_OUT" },
      `${options.logName} model probe timed out after ${probeTimeoutMs}ms`
    );

  const updatesBySession = new Map<string, SessionConfigUpdateRecord>();
  const conn = openAcpConnection({
    stateDir: folders.connection,
    command: options.command,
    args: [...options.args],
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
    allowsTools: () => false,
  });

  const onAbort = () => conn.close();
  deadline.addEventListener("abort", onAbort, { once: true });

  let models: ModelOption[] | undefined;
  let fallbackSession:
    { opened: Record<string, unknown>; id: string } | undefined;
  let failure: unknown;
  let done: Awaited<typeof conn.done>;
  try {
    if (deadline.aborted) throw new ProtocolClosed("caller");
    await conn.initialize();
    const { sessionId: id, opened } = await conn.openSession({
      cwd,
      mcpServers: [],
    });
    if (options.catalogExtensionMethod) {
      try {
        const catalog = await conn.request(options.catalogExtensionMethod, {});
        models = parseExtensionCatalogModels(catalog);
      } catch (error) {
        if (
          error instanceof ProtocolRejection &&
          error.rpcCode === methodNotFound
        )
          fallbackSession = { opened, id };
        else throw error;
      }
    } else fallbackSession = { opened, id };
  } catch (error) {
    failure = error;
  } finally {
    deadline.removeEventListener("abort", onAbort);
    conn.close();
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
      ? new ModelListFailure(
          { code: "SESSION_LIST_SHAPE" },
          "ACP session model list returned an unexpected shape"
        )
      : undefined);
  const listed = models ?? sessionModels;

  /** 이쪽이 끈 끝의 신호·종료 코드는 운영체제가 정하므로 보지 않는다(POSIX는 신호, Windows는 종료 코드 1). */
  const ending = ((): Error | undefined => {
    if (!done.ended)
      return new ModelListFailure(
        { code: "CLEANUP_FAILED", causes: done.causes },
        `${options.logName} model probe cleanup failed (${done.causes.join(", ") || "cleanup_unconfirmed"})`
      );
    if (done.broken || done.causes.length > 0)
      return new Error(
        `${options.logName} model probe failed (${done.causes.join(", ") || "broken"})`
      );
    if (done.code === 0 || done.stoppedAfterInputClosed) return undefined;
    return new ModelListFailure(
      { code: "PROCESS_ENDED", exitCode: done.code, signal: done.signal },
      done.code === null
        ? `${options.logName} model probe ended by ${done.signal ?? "an unknown signal"}`
        : `${options.logName} model probe exited with code ${done.code}`
    );
  })();
  /** 연결이 닫히기 전에 난 요청 실패가 가장 먼저이고, 그다음이 취소와 시한이다. 원시 peer 문구는 담지 않는다. */
  const first = ((): Error | undefined => {
    if (requestFailure instanceof ProtocolRejection)
      return new ModelListFailure(
        { code: "REJECTED", rpcCode: requestFailure.rpcCode },
        `${options.logName} model probe rejected (code ${requestFailure.rpcCode ?? "unknown"})`
      );
    if (
      requestFailure !== undefined &&
      !(requestFailure instanceof ProtocolClosed)
    )
      return requestFailure instanceof Error
        ? requestFailure
        : new Error(`${options.logName} model probe failed`);
    if (signal.aborted)
      return new ModelListFailure(
        { code: "ABORTED" },
        `${options.logName} model probe aborted`
      );
    if (deadline.aborted)
      return new ModelListFailure(
        { code: "TIMED_OUT" },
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
