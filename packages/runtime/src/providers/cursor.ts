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
 * 단일 스트림(`stdout` 또는 `stderr`)의 준비 상태 분류.
 * - `ready`: 알려진 인증 성공 형식(JSON 또는 정확한 평문 상태 줄)
 * - `signed_out`: 알려진 로그아웃·인증 필요 형식
 * - `invalid`: 구조화 출력이지만 형식이 어긋나거나 충돌함(평문으로 fallback하지 않음)
 * - `neutral`: 비어 있거나 인증 상태를 주장하지 않는 일반 안내·경고 줄
 */
type CursorStreamVerdict = "ready" | "signed_out" | "invalid" | "neutral";

/**
 * Cursor 평문 `agent status`에서 확인된 로그인 완료 줄 형식만 인정한다.
 * - `You are logged in.` / `You are signed in.`
 * - `Logged in as <계정토큰>` / `Signed in as <계정토큰>` / `Authenticated as <계정토큰>`
 * 다단어 일반 문장(`You are logged in if ...`, `Logged in as an example only.`)은 인정하지 않는다.
 */
function isExactCursorReadyLine(line: string): boolean {
  return (
    /^you are (?:logged|signed) in\.?$/i.test(line) ||
    /^(?:logged in|signed in|authenticated)\s+as\s+\S+\.?$/i.test(line)
  );
}

/**
 * Cursor `agent status` 출력에서 확인된 로그아웃·인증 필요 줄 형식만 인정한다.
 * 비정상 종료(`exitZero: false`)에서만 HTTP 401/인증 실패 오류 줄을 추가로 인정하며,
 * `"Authentication cache refreshed"` 같은 정상 보조 문구나 JSON 안의 숫자(`401`)는 매칭하지 않는다.
 */
function isExactCursorSignedOutLine(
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
 * `agent status --format json`의 전체 JSON 객체를 3상태로 판정한다(fail-closed).
 * 알려진 인증 필드(`isAuthenticated`, `status`)의 타입이 틀리거나 서로 충돌하거나,
 * 인증 성공 값과 명시적 로그아웃 문구가 함께 있으면 `"invalid"`로 닫는다.
 */
function classifyStatusJson(
  parsed: Record<string, unknown>,
  options: { exitZero: boolean }
): "ready" | "signed_out" | "invalid" {
  let boolAuth: boolean | undefined;
  if (
    Object.hasOwn(parsed, "isAuthenticated") &&
    parsed.isAuthenticated !== undefined
  ) {
    if (typeof parsed.isAuthenticated !== "boolean") return "invalid";
    boolAuth = parsed.isAuthenticated;
  }
  let statusAuth: boolean | undefined;
  if (Object.hasOwn(parsed, "status") && parsed.status !== undefined) {
    if (parsed.status === "authenticated") statusAuth = true;
    else if (parsed.status === "unauthenticated") statusAuth = false;
    else return "invalid";
  }
  if (
    boolAuth !== undefined &&
    statusAuth !== undefined &&
    boolAuth !== statusAuth
  )
    return "invalid";
  const resolved = boolAuth ?? statusAuth;

  let textSignedOut = false;
  for (const field of [parsed.message, parsed.error]) {
    if (typeof field !== "string") continue;
    const trimmed = stripVTControlCharacters(field).trim();
    if (isExactCursorSignedOutLine(trimmed, options)) {
      textSignedOut = true;
      break;
    }
  }

  if (resolved === true) return textSignedOut ? "invalid" : "ready";
  if (resolved === false) return "signed_out";
  return textSignedOut ? "signed_out" : "invalid";
}

/**
 * 한 스트림(`stdout` 또는 `stderr`)을 구조화 JSON 또는 평문으로 한 번에 분류한다.
 * JSON 값(배열·원시값·알 수 없는 객체 포함)이거나 `{`/`[`로 시작하는 깨진·혼합 JSON은
 * 평문 판정으로 넘기지 않고 즉시 `"invalid"`로 닫는다.
 */
function classifyCursorStream(
  raw: string,
  options: { allowJson: boolean; exitZero: boolean }
): CursorStreamVerdict {
  const clean = stripVTControlCharacters(raw).trim();
  if (!clean) return "neutral";

  const json = parseJsonValue(clean);
  if (json.ok) {
    if (
      !options.allowJson ||
      json.value === null ||
      typeof json.value !== "object" ||
      Array.isArray(json.value)
    )
      return "invalid";
    return classifyStatusJson(record(json.value), {
      exitZero: options.exitZero,
    });
  }

  const lines = clean
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.some((line) => line.startsWith("{") || line.startsWith("[")))
    return "invalid";

  let sawReady = false;
  let sawSignedOut = false;
  for (const line of lines) {
    if (isExactCursorSignedOutLine(line, { exitZero: options.exitZero })) {
      sawSignedOut = true;
    } else if (isExactCursorReadyLine(line)) {
      sawReady = true;
    }
  }
  if (sawReady && sawSignedOut) return "invalid";
  if (sawSignedOut) return "signed_out";
  if (sawReady) return "ready";
  return "neutral";
}

/**
 * 두 스트림의 분류와 종료 상태를 하나의 결정 지점에서 대칭적으로 합쳐 최종 준비 상태를 결정한다.
 * 충돌·`invalid`·비정상 종료의 `ready`·`stderr` 단독 `ready`는 모두 `check_failed`다.
 */
function decideCursorReadiness(
  stdout: CursorStreamVerdict,
  stderr: CursorStreamVerdict,
  options:
    | { exitZero: true; connectionId: string }
    | { exitZero: false; connectionId: string; ending: string }
): ProviderReadinessCheck {
  if (!options.exitZero) {
    if (
      stdout !== "ready" &&
      stderr !== "ready" &&
      stdout !== "invalid" &&
      stderr !== "invalid" &&
      (stdout === "signed_out" || stderr === "signed_out")
    )
      return { status: "not_ready", reason: "product_login_missing" };
    console.warn(
      `[provider] the ${options.connectionId} readiness check failed (${options.ending})`
    );
    return { status: "not_ready", reason: "check_failed" };
  }

  if (stdout === "invalid" || stderr === "invalid") {
    console.warn(
      `[provider] the ${options.connectionId} readiness check returned an unexpected status payload`
    );
    return { status: "not_ready", reason: "check_failed" };
  }
  if (
    (stdout === "ready" && stderr === "signed_out") ||
    (stdout === "signed_out" && stderr === "ready")
  ) {
    console.warn(
      `[provider] the ${options.connectionId} readiness check returned conflicting stdout and stderr status`
    );
    return { status: "not_ready", reason: "check_failed" };
  }
  if (stdout === "ready") return { status: "ready", reason: null };
  if (stdout === "signed_out" || stderr === "signed_out")
    return { status: "not_ready", reason: "product_login_missing" };
  console.warn(
    `[provider] the ${options.connectionId} readiness check returned an unexpected response`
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
        const allowJson = !result.usedPlain;
        return decideCursorReadiness(
          classifyCursorStream(result.stdout, { allowJson, exitZero: true }),
          classifyCursorStream(result.stderr, { allowJson, exitZero: true }),
          { exitZero: true, connectionId }
        );
      } catch (error) {
        const detail = probeErrorFields(error);
        if (detail.code === "ENOENT")
          return { status: "not_ready", reason: "program_missing" };
        return decideCursorReadiness(
          classifyCursorStream(detail.stdout, {
            allowJson: true,
            exitZero: false,
          }),
          classifyCursorStream(detail.stderr, {
            allowJson: true,
            exitZero: false,
          }),
          { exitZero: false, connectionId, ending: probeEnding(error) }
        );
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
