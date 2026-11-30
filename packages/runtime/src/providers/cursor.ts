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
  classifyPlainLogin,
  hostProviderEnvironment,
  isExplicitlySignedOut,
  isPositiveLoginLine,
  parseJsonObject,
  probeErrorFields,
  probeWithFormatFallback,
} from "./host-cli.ts";
import { probeAcpModels, runAcpSession } from "./acp-session.ts";

/**
 * Cursor ACP의 매개변수화 모델 선택기 협상 메타데이터.
 * 이를 보내야 Cursor ACP가 `default[]`·`gpt-5.4[...]` 대신 `default`·`composer-2.5` 같은 일반 ACP 모델 ID를 반환한다.
 */
const cursorClientCapabilityMeta = {
  parameterizedModelPicker: true,
};

/**
 * 비정상 종료의 평문 출력이 명확한 인증 거부·로그인 누락을 뜻하는지 줄 단위로 판정한다.
 * `"Authentication cache refreshed"` 같은 정상 보조 문구는 로그인 누락으로 접지 않는다.
 */
function isCursorAuthFailure(text: string): boolean {
  const clean = stripVTControlCharacters(text);
  for (const line of clean.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || isPositiveLoginLine(trimmed)) continue;
    if (
      isExplicitlySignedOut(trimmed) ||
      /\b(?:401|unauthori[sz]ed|unauthenticated)\b/i.test(trimmed) ||
      /\b(?:authenticat(?:ion|ing)|auth|log ?in|sign ?in)\s+(?:failed|error|required|expired|invalid|missing)\b/i.test(
        trimmed
      )
    )
      return true;
  }
  return false;
}

/**
 * `agent status --format json`의 전체 JSON 객체를 3상태로 판정한다(fail-closed).
 * 알려진 인증 필드(`isAuthenticated`, `status`)의 타입이 틀리거나 서로 충돌하거나,
 * 인증 성공 값과 명시적 로그아웃 문구가 함께 있으면 `"unknown"`(`check_failed`)으로 닫는다.
 */
function classifyStatusJson(
  parsed: Record<string, unknown>,
  options: { allowAuthFailure: boolean }
): "ready" | "signed_out" | "unknown" {
  let boolAuth: boolean | undefined;
  if (
    Object.hasOwn(parsed, "isAuthenticated") &&
    parsed.isAuthenticated !== undefined
  ) {
    if (typeof parsed.isAuthenticated !== "boolean") return "unknown";
    boolAuth = parsed.isAuthenticated;
  }
  let statusAuth: boolean | undefined;
  if (Object.hasOwn(parsed, "status") && parsed.status !== undefined) {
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
  const resolved = boolAuth ?? statusAuth;

  let textSignedOut = false;
  for (const field of [parsed.message, parsed.error]) {
    if (typeof field !== "string") continue;
    if (
      isExplicitlySignedOut(field) ||
      (options.allowAuthFailure && isCursorAuthFailure(field))
    ) {
      textSignedOut = true;
      break;
    }
  }

  if (resolved === true) return textSignedOut ? "unknown" : "ready";
  if (resolved === false) return "signed_out";
  return textSignedOut ? "signed_out" : "unknown";
}

function classifyProbeFailure(
  error: unknown,
  connectionId: string
): ProviderReadinessCheck {
  const detail = probeErrorFields(error);
  if (detail.code === "ENOENT")
    return { status: "not_ready", reason: "program_missing" };
  const parsedStdout = parseJsonObject(detail.stdout);
  const parsedStderr = parseJsonObject(detail.stderr);
  if (
    (parsedStdout &&
      classifyStatusJson(parsedStdout, { allowAuthFailure: true }) ===
        "signed_out") ||
    (parsedStderr &&
      classifyStatusJson(parsedStderr, { allowAuthFailure: true }) ===
        "signed_out")
  )
    return { status: "not_ready", reason: "product_login_missing" };
  const plainText = [
    parsedStdout ? "" : detail.stdout,
    parsedStderr ? "" : detail.stderr,
  ].join("\n");
  if (isCursorAuthFailure(plainText))
    return { status: "not_ready", reason: "product_login_missing" };
  console.warn(
    `[provider] the ${connectionId} readiness check failed (${probeEnding(error)})`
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
        const parsedStderr = !result.usedPlain
          ? parseJsonObject(result.stderr)
          : undefined;
        const stderrSignedOut =
          (parsedStderr !== undefined &&
            classifyStatusJson(parsedStderr, { allowAuthFailure: false }) ===
              "signed_out") ||
          (parsedStderr === undefined && isExplicitlySignedOut(result.stderr));

        if (!result.usedPlain) {
          const parsedStdout = parseJsonObject(result.stdout);
          if (parsedStdout) {
            const verdict = classifyStatusJson(parsedStdout, {
              allowAuthFailure: false,
            });
            if (verdict === "ready") {
              if (stderrSignedOut) {
                console.warn(
                  `[provider] the ${connectionId} readiness check returned conflicting stdout and stderr status`
                );
                return { status: "not_ready", reason: "check_failed" };
              }
              return { status: "ready", reason: null };
            }
            if (verdict === "signed_out")
              return { status: "not_ready", reason: "product_login_missing" };
            console.warn(
              `[provider] the ${connectionId} readiness check returned an unexpected JSON shape`
            );
            return { status: "not_ready", reason: "check_failed" };
          }
          if (stderrSignedOut)
            return { status: "not_ready", reason: "product_login_missing" };
        }
        return classifyPlainLogin(result.stdout, result.stderr, connectionId);
      } catch (error) {
        return classifyProbeFailure(error, connectionId);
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
