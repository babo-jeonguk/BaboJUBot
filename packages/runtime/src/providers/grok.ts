import os from "node:os";
import type { ProviderConnection } from "@babojubot/contracts";
import type { Clock } from "@babojubot/process";
import {
  commandFor,
  probeEnding,
  probeTimeoutMs,
  runProbe,
} from "./process.ts";
import {
  hasPositiveLoginLine,
  hostProviderEnvironment,
  isAuthProblem,
  isExplicitlySignedOut,
  parseCliModels,
  probeErrorFields,
} from "./host-cli.ts";
import { runAcpSession } from "./acp-session.ts";
import { ModelListFailure } from "./model-list-failure.ts";

export function createGrokProvider(options: {
  dataDir: string;
  command?: readonly [string, ...string[]];
  id?: string;
  label?: string;
  clock?: Clock;
}): ProviderConnection {
  const connectionId = options.id ?? "grok";
  const command = options.command ?? commandFor(connectionId, "grok");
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
      reinjectInstructionsOnResume: true,
      usageTokens: false,
      usageCost: false,
      precompact: false,
    },
    loginCommand: `pnpm provider:login ${connectionId}`,
    async checkReadiness(signal) {
      try {
        const { stdout, stderr } = await probe(["models"], signal);
        if (isExplicitlySignedOut(`${stdout}\n${stderr}`))
          return { status: "not_ready", reason: "product_login_missing" };
        if (parseCliModels(stdout).length > 0 || hasPositiveLoginLine(stdout))
          return { status: "ready", reason: null };
        console.warn(
          `[provider] the ${connectionId} readiness check returned an unexpected response`
        );
        return { status: "not_ready", reason: "check_failed" };
      } catch (error) {
        const detail = probeErrorFields(error);
        if (detail.code === "ENOENT")
          return { status: "not_ready", reason: "program_missing" };
        const text = `${detail.stdout}\n${detail.stderr}`;
        if (isAuthProblem(text))
          return { status: "not_ready", reason: "product_login_missing" };
        console.warn(
          `[provider] the ${connectionId} readiness check failed (${probeEnding(error)})`
        );
        return { status: "not_ready", reason: "check_failed" };
      }
    },
    execute(request, control) {
      return runAcpSession(
        {
          logName: "Grok",
          dataDir: options.dataDir,
          connectionId,
          command,
          // `--no-leader`는 공유 리더 데몬에 붙지 않고 독립 프로세스로 띄워 감독 실행기가 트리 수명을 소유하게 한다.
          args: ["agent", "--no-leader", "stdio"],
          env: env(),
          ...(options.clock && { clock: options.clock }),
        },
        request,
        control
      );
    },
  };
  return {
    id: connectionId,
    label: options.label ?? "Grok Build",
    isolatable: true,
    login: { command, args: ["login"], env: env() },
    adapter,
    models: [],
    async listModels(signal) {
      const { stdout } = await probe(["models"], signal);
      const parsed = parseCliModels(stdout);
      if (parsed.length === 0)
        throw new ModelListFailure(
          { code: "NO_MODELS" },
          "Grok returned no models"
        );
      return parsed;
    },
  };
}
