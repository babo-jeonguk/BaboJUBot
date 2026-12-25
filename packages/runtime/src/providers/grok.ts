import os from "node:os";
import type { ProviderConnection } from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import type { Clock } from "@babojubot/process";
import { commandFor, probeTimeoutMs, runProbe } from "./process.ts";
import {
  hasPositiveLoginLine,
  hostProviderEnvironment,
  isAuthProblem,
  isExplicitlySignedOut,
  parseCliModels,
} from "./host-cli.ts";
import { runAcpSession } from "./acp-session.ts";
import {
  reportReadinessFailure,
  ProbeFailure,
  programMissing,
} from "./probe-failure.ts";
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
        diagnostic(
          "warn",
          "provider.readiness-answer-unexpected",
          "a readiness check returned an unexpected response",
          { fields: { connectionId } }
        );
        return { status: "not_ready", reason: "check_failed" };
      } catch (error) {
        if (programMissing(error))
          return { status: "not_ready", reason: "program_missing" };
        const { stdout, stderr } = ProbeFailure.printedBy(error);
        const text = `${stdout}\n${stderr}`;
        if (isAuthProblem(text))
          return { status: "not_ready", reason: "product_login_missing" };
        reportReadinessFailure(connectionId, error);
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
