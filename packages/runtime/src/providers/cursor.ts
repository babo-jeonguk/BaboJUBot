import os from "node:os";
import { stripVTControlCharacters } from "node:util";
import type {
  ProviderConnection,
  ProviderReadinessCheck,
} from "@babojubot/contracts";
import {
  commandFor,
  probeEnding,
  probeTimeoutMs,
  runProbe,
} from "./process.ts";
import {
  hostProviderEnvironment,
  isPositiveLoginLine,
  parseJsonValue,
  probeErrorFields,
  probeWithFormatFallback,
} from "./host-cli.ts";
import { record } from "./record.ts";
import { probeAcpModels, runAcpSession } from "./acp-session.ts";

/**
 * Cursor ACP의 매개변수화 모델 선택기 협상 메타데이터.
 * 이를 보내야 Cursor ACP가 `default[]`·`gpt-5.4[...]` 대신 `default`·`composer-2.5` 같은 일반 ACP 모델 ID를 반환한다.
 */
const cursorClientCapabilityMeta = {
  parameterizedModelPicker: true,
};

/**
 * 한 스트림(`stdout` 또는 `stderr`) 전체의 준비 상태 분류.
 * - `empty`: 아무것도 내지 않음
 * - `ready`·`signed_out`: 스트림 전체가 확인된 상태 응답 하나(JSON 객체 하나 또는 상태 줄 하나)
 * - `unknown`: 그 밖의 모든 출력(여러 줄, 섞인 줄, 모르는 JSON·문구)
 */
type CursorStreamVerdict = "empty" | "ready" | "signed_out" | "unknown";

/**
 * Cursor `agent status`의 로그아웃·인증 필요 줄 전체 모양만 인정한다.
 * 종료 코드가 0이 아닐 때만 HTTP 401·인증 실패 오류 줄을 더 인정한다.
 */
function isCursorSignedOutLine(
  line: string,
  options: { exitZero: boolean }
): boolean {
  const withoutPrefix = line.replace(/^(?:error|warning)\s*:\s*/i, "").trim();
  if (
    /^(?:you are\s+)?(?:not logged in|not signed in|not authenticated|logged out|signed out|authentication required|log ?in required|sign ?in required|please (?:log ?in|sign ?in))\.?$/i.test(
      withoutPrefix
    )
  )
    return true;
  if (options.exitZero) return false;
  return /^(?:(?:http\s+)?401(?:\s+unauthori[sz]ed)?|unauthori[sz]ed|unauthenticated|(?:authentication|auth|log ?in|sign ?in)\s+(?:failed|error|required|expired|invalid))\.?$/i.test(
    withoutPrefix
  );
}

/**
 * `agent status --format json`의 JSON 객체 하나를 판정한다(fail-closed).
 * 인증 필드(`isAuthenticated`, `status`)는 아는 타입·값이고 서로 맞아야 한다.
 * 문구 필드(`message`, `error`)는 있으면 한 줄 문자열이어야 하고, 인증 성공에는 `error`나 로그아웃 문구가 없어야 한다.
 * 인증 필드가 없으면 `error`나 `message`가 로그아웃 줄 하나일 때만 `signed_out`이다.
 */
function classifyStatusJson(
  parsed: Record<string, unknown>,
  options: { exitZero: boolean }
): CursorStreamVerdict {
  let boolAuth: boolean | undefined;
  if (parsed.isAuthenticated !== undefined) {
    if (typeof parsed.isAuthenticated !== "boolean") return "unknown";
    boolAuth = parsed.isAuthenticated;
  }
  let statusAuth: boolean | undefined;
  if (parsed.status !== undefined) {
    if (parsed.status === "authenticated") statusAuth = true;
    else if (parsed.status === "unauthenticated") statusAuth = false;
    else return "unknown";
  }
  if (
    boolAuth !== undefined &&
    statusAuth !== undefined &&
    boolAuth !== statusAuth
  )
    return "unknown";
  const authenticated = boolAuth ?? statusAuth;

  let saysSignedOut = false;
  for (const field of [parsed.message, parsed.error]) {
    if (field === undefined || field === null) continue;
    if (typeof field !== "string") return "unknown";
    const line = stripVTControlCharacters(field).trim();
    if (line.includes("\n")) return "unknown";
    if (isCursorSignedOutLine(line, options)) saysSignedOut = true;
  }
  const hasError = parsed.error !== undefined && parsed.error !== null;

  if (authenticated === true)
    return saysSignedOut || hasError ? "unknown" : "ready";
  if (authenticated === false) return "signed_out";
  return saysSignedOut ? "signed_out" : "unknown";
}

/**
 * 한 스트림 전체를 상태 응답 하나로 분류한다. 전체가 JSON이면 그 값으로만 보고(평문 판정으로 넘기지 않음),
 * 아니면 한 줄일 때만 상태 줄로 본다. 여러 줄·섞인 출력은 `unknown`이다.
 */
function classifyCursorStream(
  raw: string,
  options: { allowJson: boolean; exitZero: boolean }
): CursorStreamVerdict {
  const clean = stripVTControlCharacters(raw).trim();
  if (!clean) return "empty";
  const json = parseJsonValue(clean);
  if (json.ok) {
    if (
      !options.allowJson ||
      json.value === null ||
      typeof json.value !== "object" ||
      Array.isArray(json.value)
    )
      return "unknown";
    return classifyStatusJson(record(json.value), options);
  }
  if (clean.includes("\n")) return "unknown";
  if (isCursorSignedOutLine(clean, options)) return "signed_out";
  if (isPositiveLoginLine(clean)) return "ready";
  return "unknown";
}

/**
 * 종료 코드로 끝난 `agent status` 한 번의 두 스트림을 함께 판정한다.
 * - `ready`: 종료 코드 0, stdout이 로그인 응답 하나, stderr는 비어 있음
 * - `product_login_missing`: 두 스트림이 비었거나 로그아웃 응답이고, 하나 이상이 로그아웃 응답
 * - 그 밖(충돌·섞임·모르는 출력·비정상 종료의 로그인 응답·stderr의 로그인 응답): 경고 후 `check_failed`
 */
function decideCursorReadiness(
  stdout: string,
  stderr: string,
  options: { allowJson: boolean; exitCode: number; connectionId: string }
): ProviderReadinessCheck {
  const exitZero = options.exitCode === 0;
  const verdicts = [stdout, stderr].map((text) =>
    classifyCursorStream(text, { allowJson: options.allowJson, exitZero })
  );
  if (
    verdicts.every(
      (verdict) => verdict === "empty" || verdict === "signed_out"
    ) &&
    verdicts.includes("signed_out")
  )
    return { status: "not_ready", reason: "product_login_missing" };
  if (exitZero && verdicts[0] === "ready" && verdicts[1] === "empty")
    return { status: "ready", reason: null };
  console.warn(
    exitZero
      ? `[provider] the ${options.connectionId} readiness check returned an unexpected response`
      : `[provider] the ${options.connectionId} readiness check failed (exit ${options.exitCode})`
  );
  return { status: "not_ready", reason: "check_failed" };
}

/**
 * Cursor Agent CLI의 ACP(`agent acp`). 로그인은 이 컴퓨터의 `agent login`(`~/.cursor`)이다.
 * 제품 폴더로 HOME을 바꾸면 그 로그인이 보이지 않으므로 사용자 HOME을 그대로 쓴다.
 * 실제 프로그램을 띄우는 연결(`isolatable: true`)이지만 인증 중계가 아직 없으므로,
 * 격리 실행 스위치가 꺼져 있을 때만 이 컴퓨터에서 돌고 격리 실행 스위치를 켜면 fail-closed로 거부한다.
 * 조직 도구 토큰은 ACP 세션 인자로만 넘기고 `~/.cursor`와 작업 폴더에는 쓰지 않는다.
 */
export function createCursorProvider(options: {
  dataDir: string;
  command?: readonly [string, ...string[]];
  id?: string;
  label?: string;
}): ProviderConnection {
  const connectionId = options.id ?? "cursor";
  const command = options.command ?? commandFor(connectionId, "agent");
  const env = () => hostProviderEnvironment(connectionId);
  const probe = (args: string[], signal: AbortSignal) =>
    runProbe(command, args, {
      cwd: os.tmpdir(),
      env: env(),
      signal,
      timeout: probeTimeoutMs,
      maxBuffer: 1024 * 1024,
    });

  const adapter: ProviderConnection["adapter"] = {
    capabilities: {
      steer: false,
      resume: true,
      // 매 실행의 첫 입력에 지침을 다시 붙인다. 세션을 이어 가도 같다.
      reinjectInstructionsOnResume: true,
      usageTokens: false,
      usageCost: false,
      precompact: false,
    },
    loginCommand: `pnpm provider:login ${connectionId}`,
    async checkReadiness(signal) {
      try {
        const result = await probeWithFormatFallback(
          probe,
          ["status", "--format", "json"],
          ["status"],
          signal
        );
        return decideCursorReadiness(result.stdout, result.stderr, {
          allowJson: !result.usedPlain,
          exitCode: 0,
          connectionId,
        });
      } catch (error) {
        const detail = probeErrorFields(error);
        if (detail.code === "ENOENT")
          return { status: "not_ready", reason: "program_missing" };
        // 취소·시한·신호·끝 확인 실패로 끊긴 실행의 출력은 끝까지 낸 응답이 아니다. 그 끝난 이유를 상태보다 앞세운다.
        if (typeof detail.code !== "number") {
          console.warn(
            `[provider] the ${connectionId} readiness check failed (${probeEnding(error)})`
          );
          return { status: "not_ready", reason: "check_failed" };
        }
        return decideCursorReadiness(detail.stdout, detail.stderr, {
          allowJson: true,
          exitCode: detail.code,
          connectionId,
        });
      }
    },
    execute(request, control) {
      // 예전 CLI 카탈로그 id(`auto`)로 저장된 값은 매개변수화 ACP의 Auto id(`default`)로 호환 매핑한다.
      const model = request.model === "auto" ? "default" : request.model;
      return runAcpSession(
        {
          logName: "Cursor",
          dataDir: options.dataDir,
          connectionId,
          command,
          args: ["acp"],
          env: env(),
          clientCapabilityMeta: cursorClientCapabilityMeta,
        },
        model === request.model ? request : { ...request, model },
        control
      );
    },
  };
  return {
    id: connectionId,
    label: options.label ?? "Cursor Agent",
    isolatable: true,
    login: { command, args: ["login"], env: env() },
    adapter,
    models: [],
    async listModels(signal) {
      const models = await probeAcpModels(
        {
          logName: "Cursor",
          dataDir: options.dataDir,
          connectionId,
          command,
          args: ["acp"],
          env: env(),
          clientCapabilityMeta: cursorClientCapabilityMeta,
          catalogExtensionMethod: "cursor/list_available_models",
        },
        signal
      );
      if (models.length === 0) throw new Error("Cursor returned no models");
      return models;
    },
  };
}
