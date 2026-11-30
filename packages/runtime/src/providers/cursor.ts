import os from "node:os";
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
  extractJsonObject,
  hostProviderEnvironment,
  isAuthProblem,
  isExplicitlySignedOut,
  probeErrorFields,
  probeWithFormatFallback,
  stripJsonObjects,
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
 * `agent status --format json`을 3상태로 판정한다(fail-closed).
 * `isAuthenticated`가 있으면 그 값만 보고, 없을 때만 status·문구로 가른다.
 * 종료 코드 0에서는 `isExplicitlySignedOut`만 적용하고(`allowAuthHeuristic: false`),
 * 비정상 종료에서만 넓은 인증 오류 휴리스틱(`isAuthProblem`)을 허용한다.
 */
function classifyStatusJson(
  parsed: Record<string, unknown>,
  options: { allowAuthHeuristic: boolean }
): "ready" | "signed_out" | "unknown" {
  if (parsed.isAuthenticated === true) return "ready";
  if (parsed.isAuthenticated === false) return "signed_out";
  if (parsed.status === "authenticated") return "ready";
  if (parsed.status === "unauthenticated") return "signed_out";
  for (const field of [parsed.message, parsed.error]) {
    if (typeof field !== "string") continue;
    if (isExplicitlySignedOut(field)) return "signed_out";
    if (options.allowAuthHeuristic && isAuthProblem(field)) return "signed_out";
  }
  return "unknown";
}

function classifyProbeFailure(
  error: unknown,
  connectionId: string
): ProviderReadinessCheck {
  const detail = probeErrorFields(error);
  if (detail.code === "ENOENT")
    return { status: "not_ready", reason: "program_missing" };
  const parsedStdout = extractJsonObject(detail.stdout);
  const parsedStderr = extractJsonObject(detail.stderr);
  if (
    (parsedStdout &&
      classifyStatusJson(parsedStdout, { allowAuthHeuristic: true }) ===
        "signed_out") ||
    (parsedStderr &&
      classifyStatusJson(parsedStderr, { allowAuthHeuristic: true }) ===
        "signed_out")
  )
    return { status: "not_ready", reason: "product_login_missing" };
  // JSON 키(`isAuthenticated`)의 오탐을 막기 위해 JSON 객체 구간만 제거하고 같은 스트림의 평문 오류 줄은 검사한다.
  const plainText = `${stripJsonObjects(detail.stdout)}\n${stripJsonObjects(detail.stderr)}`;
  if (isAuthProblem(plainText))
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
        if (!result.usedPlain) {
          const parsedStdout = extractJsonObject(result.stdout);
          if (parsedStdout) {
            const verdict = classifyStatusJson(parsedStdout, {
              allowAuthHeuristic: false,
            });
            if (verdict === "ready") return { status: "ready", reason: null };
            if (verdict === "signed_out")
              return { status: "not_ready", reason: "product_login_missing" };
            console.warn(
              `[provider] the ${connectionId} readiness check returned an unexpected JSON shape`
            );
            return { status: "not_ready", reason: "check_failed" };
          }
          const parsedStderr = extractJsonObject(result.stderr);
          if (
            parsedStderr &&
            classifyStatusJson(parsedStderr, { allowAuthHeuristic: false }) ===
              "signed_out"
          )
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
