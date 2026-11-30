import os from "node:os";
import { stripVTControlCharacters } from "node:util";
import type {
  ModelOption,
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
  extractJsonObject,
  hasPositiveLoginLine,
  hostProviderEnvironment,
  isAuthProblem,
  isExplicitlySignedOut,
  parseCliModels,
  probeErrorFields,
} from "./host-cli.ts";
import { runAcpSession } from "./acp-session.ts";

/** Cursor CLI가 `--format`을 몰라 거절했는지 판단한다. */
const rejectedFormatFlag = (error: unknown): boolean => {
  const detail = probeErrorFields(error);
  if (detail.code === "ENOENT") return false;
  const clean = stripVTControlCharacters(`${detail.stdout}\n${detail.stderr}`);
  return (
    /--format\b/i.test(clean) &&
    /unexpected|unknown|unrecognized|invalid/i.test(clean)
  );
};

/**
 * `agent status --format json`을 3상태로 판정한다(fail-closed).
 * `isAuthenticated`가 있으면 그 값만 보고, 없을 때만 status·문구로 가른다.
 */
function classifyStatusJson(
  parsed: Record<string, unknown>
): "ready" | "signed_out" | "unknown" {
  if (parsed.isAuthenticated === true) return "ready";
  if (parsed.isAuthenticated === false) return "signed_out";
  if (parsed.status === "authenticated") return "ready";
  if (parsed.status === "unauthenticated") return "signed_out";
  if (
    typeof parsed.message === "string" &&
    (isExplicitlySignedOut(parsed.message) || isAuthProblem(parsed.message))
  )
    return "signed_out";
  return "unknown";
}

function readinessFromOutput(
  stdout: string,
  stderr: string
): ProviderReadinessCheck | undefined {
  const parsed = extractJsonObject(stdout) ?? extractJsonObject(stderr);
  if (parsed) {
    const verdict = classifyStatusJson(parsed);
    if (verdict === "ready") return { status: "ready", reason: null };
    if (verdict === "signed_out")
      return { status: "not_ready", reason: "product_login_missing" };
    return { status: "not_ready", reason: "check_failed" };
  }
  const text = `${stdout}\n${stderr}`;
  if (isExplicitlySignedOut(text) || isAuthProblem(text))
    return { status: "not_ready", reason: "product_login_missing" };
  if (hasPositiveLoginLine(stdout)) return { status: "ready", reason: null };
  return undefined;
}

/**
 * `agent models` 출력. JSON·글머리 목록을 먼저 읽고, 없으면 `id - 설명` 줄을 읽는다.
 * 안내 문장과 로그인 오류는 모델이 아니다.
 */
export function parseCursorModelList(stdout: string): ModelOption[] {
  const parsed = parseCliModels(stdout);
  if (parsed.length > 0) return parsed;
  const seen = new Set<string>();
  const models: ModelOption[] = [];
  for (const row of stripVTControlCharacters(stdout).split("\n")) {
    const match =
      /^\s*([A-Za-z][A-Za-z0-9._:/-]*[A-Za-z0-9])(?:\s+-\s+(\S.*?))?\s*$/.exec(
        row
      );
    const id = match?.[1];
    if (!id || seen.has(id)) continue;
    if (id !== "auto" && !/[\d._:/-]/.test(id)) continue;
    seen.add(id);
    const label = match?.[2]?.trim();
    models.push({ id, label: label && label.length > 0 ? label : id });
  }
  return models;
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

  /** `--format json`을 우선 시도하고, 구버전 CLI가 `--format`을 거절하면 같은 시한 안에서 평문 `status`로 한 번 fallback한다. */
  async function probeStatus(signal: AbortSignal): Promise<{
    stdout: string;
    stderr: string;
  }> {
    const deadline = AbortSignal.any([
      signal,
      AbortSignal.timeout(probeTimeoutMs),
    ]);
    try {
      return await probe(["status", "--format", "json"], deadline);
    } catch (error) {
      if (deadline.aborted || !rejectedFormatFlag(error)) throw error;
      return await probe(["status"], deadline);
    }
  }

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
        const { stdout, stderr } = await probeStatus(signal);
        const readiness = readinessFromOutput(stdout, stderr);
        if (readiness) return readiness;
        console.warn(
          `[provider] the ${connectionId} readiness check returned an unexpected response`
        );
        return { status: "not_ready", reason: "check_failed" };
      } catch (error) {
        const detail = probeErrorFields(error);
        if (detail.code === "ENOENT")
          return { status: "not_ready", reason: "program_missing" };
        const readiness = readinessFromOutput(detail.stdout, detail.stderr);
        if (readiness) return readiness;
        console.warn(
          `[provider] the ${connectionId} readiness check failed (${probeEnding(error)})`
        );
        return { status: "not_ready", reason: "check_failed" };
      }
    },
    execute(request, control) {
      // `agent models`의 auto는 세션 설정에 없는 id다. Auto 옵션의 값은 default[]이다.
      const model = request.model === "auto" ? "default[]" : request.model;
      return runAcpSession(
        {
          logName: "Cursor",
          dataDir: options.dataDir,
          connectionId,
          command,
          args: ["acp"],
          env: env(),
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
      const { stdout } = await probe(["models"], signal);
      const auto = parseCursorModelList(stdout).find(
        (model) => model.id === "auto"
      );
      if (!auto) throw new Error("Cursor returned no models");
      return [auto];
    },
  };
}
