import os from "node:os";
import { stripVTControlCharacters } from "node:util";
import type {
  ProviderConnection,
  ProviderReadinessCheck,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { realClock, type Clock } from "@babojubot/process";
import { record } from "./record.ts";
import { commandFor, probeTimeoutMs, runProbe } from "./process.ts";
import {
  extractJsonObject,
  hasPositiveLoginLine,
  hostProviderEnvironment,
  isAuthProblem,
  isExplicitlySignedOut,
  parseCliModels,
} from "./host-cli.ts";
import { runAcpSession } from "./acp-session.ts";
import { remainingOf } from "./json-rpc-connection.ts";
import {
  reportReadinessFailure,
  ProbeFailure,
  programMissing,
} from "./probe-failure.ts";
import { ModelListFailure } from "./model-list-failure.ts";

const rejectedFormatFlag = (error: unknown): boolean => {
  const { stdout, stderr } = ProbeFailure.printedBy(error);
  const clean = stripVTControlCharacters(`${stdout}\n${stderr}`);
  return (
    /--format\b/i.test(clean) &&
    /unexpected|unknown|unrecognized|invalid/i.test(clean)
  );
};

function hasNonEmptyValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (value !== null && typeof value === "object")
    return Object.keys(record(value)).length > 0;
  return false;
}

function classifyWhoamiJson(
  parsed: Record<string, unknown>
): "ready" | "signed_out" | "unknown" {
  if (
    ("account" in parsed && parsed.account === null) ||
    parsed.logged_in === false ||
    parsed.loggedIn === false ||
    parsed.authenticated === false ||
    (typeof parsed.error === "string" && isAuthProblem(parsed.error))
  )
    return "signed_out";
  if ("error" in parsed && parsed.error !== null && parsed.error !== undefined)
    return "unknown";
  if (
    hasNonEmptyValue(parsed.account) ||
    parsed.logged_in === true ||
    parsed.loggedIn === true ||
    parsed.authenticated === true ||
    hasNonEmptyValue(parsed.user) ||
    hasNonEmptyValue(parsed.username) ||
    hasNonEmptyValue(parsed.email) ||
    hasNonEmptyValue(parsed.profile)
  )
    return "ready";
  return "unknown";
}

function classifyPlainWhoami(
  stdout: string,
  stderr: string,
  connectionId: string
): ProviderReadinessCheck {
  if (isExplicitlySignedOut(`${stdout}\n${stderr}`))
    return { status: "not_ready", reason: "product_login_missing" };
  if (hasPositiveLoginLine(stdout)) return { status: "ready", reason: null };
  diagnostic(
    "warn",
    "provider.readiness-answer-unexpected",
    "a readiness check returned an unexpected response",
    { fields: { connectionId } }
  );
  return { status: "not_ready", reason: "check_failed" };
}

function classifyProbeFailure(
  error: unknown,
  connectionId: string
): ProviderReadinessCheck {
  if (programMissing(error))
    return { status: "not_ready", reason: "program_missing" };
  const { stdout, stderr } = ProbeFailure.printedBy(error);
  const parsed = extractJsonObject(stdout) ?? extractJsonObject(stderr);
  if (parsed) {
    switch (classifyWhoamiJson(parsed)) {
      case "signed_out":
        return { status: "not_ready", reason: "product_login_missing" };
      case "ready":
      case "unknown":
        break;
    }
  }
  const text = `${stdout}\n${stderr}`;
  if (isAuthProblem(text))
    return { status: "not_ready", reason: "product_login_missing" };
  reportReadinessFailure(connectionId, error);
  return { status: "not_ready", reason: "check_failed" };
}

export function createKiroProvider(options: {
  dataDir: string;
  command?: readonly [string, ...string[]];
  id?: string;
  label?: string;
  clock?: Clock;
}): ProviderConnection {
  const connectionId = options.id ?? "kiro";
  const command = options.command ?? commandFor(connectionId, "kiro-cli");
  const clock = options.clock ?? realClock;
  const env = () => hostProviderEnvironment(connectionId);
  const probe = (args: string[], signal: AbortSignal, timeout: number) =>
    runProbe(command, args, {
      cwd: os.tmpdir(),
      env: env(),
      signal,
      timeout,
      maxBuffer: 1024 * 1024,
      clock,
    });

  async function probeWithFormatFallback(
    jsonArgs: string[],
    plainArgs: string[],
    signal: AbortSignal
  ): Promise<{ stdout: string; stderr: string; usedPlain: boolean }> {
    const left = remainingOf(clock, probeTimeoutMs);
    try {
      const output = await probe(jsonArgs, signal, left().timeoutMs);
      return { ...output, usedPlain: false };
    } catch (error) {
      const { timeoutMs } = left();
      if (signal.aborted || timeoutMs <= 0 || !rejectedFormatFlag(error))
        throw error;
      const output = await probe(plainArgs, signal, timeoutMs);
      return { ...output, usedPlain: true };
    }
  }

  const adapter: ProviderConnection["adapter"] = {
    capabilities: {
      steer: false,
      resume: true,
      reinjectInstructionsOnResume: true,
      usageTokens: false,
      usageCost: false,
      precompact: false,
    },
    loginCommand: `pnpm provider:login ${connectionId}`,
    async checkReadiness(signal) {
      try {
        const result = await probeWithFormatFallback(
          ["whoami", "--format", "json"],
          ["whoami"],
          signal
        );
        if (!result.usedPlain) {
          const parsed = extractJsonObject(result.stdout);
          if (parsed) {
            const verdict = classifyWhoamiJson(parsed);
            switch (verdict) {
              case "ready":
                return { status: "ready", reason: null };
              case "signed_out":
                return { status: "not_ready", reason: "product_login_missing" };
              case "unknown":
                diagnostic(
                  "warn",
                  "provider.readiness-answer-shape-unknown",
                  "a readiness check returned an unexpected JSON shape",
                  { fields: { connectionId } }
                );
                return { status: "not_ready", reason: "check_failed" };
            }
          }
        }
        return classifyPlainWhoami(result.stdout, result.stderr, connectionId);
      } catch (error) {
        return classifyProbeFailure(error, connectionId);
      }
    },
    execute(request, control) {
      return runAcpSession(
        {
          logName: "Kiro",
          dataDir: options.dataDir,
          connectionId,
          command,
          // `--agent-engine`과 `--auth-method`는 Kiro CLI 기본값(v3·cli)을 그대로 따라 특정 버전에 묶지 않는다.
          args: ["acp"],
          env: env(),
          clock,
        },
        request,
        control
      );
    },
  };
  return {
    id: connectionId,
    label: options.label ?? "Kiro CLI",
    isolatable: true,
    login: { command, args: ["login"], env: env() },
    adapter,
    models: [],
    async listModels(signal) {
      const { stdout } = await probeWithFormatFallback(
        ["chat", "--list-models", "--format", "json"],
        ["chat", "--list-models"],
        signal
      );
      const parsed = parseCliModels(stdout);
      if (parsed.length === 0)
        throw new ModelListFailure(
          { code: "NO_MODELS" },
          "Kiro returned no models"
        );
      return parsed;
    },
  };
}
