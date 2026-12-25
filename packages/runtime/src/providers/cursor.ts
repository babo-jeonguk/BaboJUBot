import type { Clock } from "@babojubot/process";
import os from "node:os";
import { z } from "zod";
import { orIfUnreadable } from "@babojubot/contracts";
import type {
  ProviderConnection,
  ProviderReadinessCheck,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { commandFor, probeTimeoutMs, runProbe } from "./process.ts";
import { hostProviderEnvironment } from "./host-cli.ts";
import { probeAcpModels, runAcpSession } from "./acp-session.ts";
import {
  reportReadinessFailure,
  probeExitCode,
  ProbeFailure,
  programMissing,
} from "./probe-failure.ts";
import { ModelListFailure } from "./model-list-failure.ts";

/** 이를 보내야 Cursor ACP가 `default[]`·`gpt-5.4[...]` 대신 `default`·`composer-2.5` 같은 일반 ACP 모델 ID를 돌려준다. */
const cursorClientCapabilityMeta = {
  parameterizedModelPicker: true,
};

/** 문구 필드(`message`·`error`)가 있는 답은 문구를 해석하지 않고 판정할 수 없음으로 둔다. */
const cursorStatusSchema = z.looseObject({
  isAuthenticated: z.boolean().optional(),
  status: z.enum(["authenticated", "unauthenticated"]).optional(),
  message: z.never().optional(),
  error: z.never().optional(),
});

const unreadable = Symbol("unreadable");

function readCursorStatus(stdout: string): boolean | undefined {
  const parsed = orIfUnreadable(
    (): unknown => JSON.parse(stdout.trim()),
    unreadable
  );
  const status = cursorStatusSchema.safeParse(parsed);
  if (!status.success) return undefined;
  const values = [
    status.data.isAuthenticated,
    status.data.status === undefined
      ? undefined
      : status.data.status === "authenticated",
  ].filter((value) => value !== undefined);
  return values.length > 0 && values.every((value) => value === values[0])
    ? values[0]
    : undefined;
}

function decideCursorReadiness(
  stdout: string,
  stderr: string,
  options: { exitCode: number; connectionId: string }
): ProviderReadinessCheck {
  const authenticated = stderr === "" ? readCursorStatus(stdout) : undefined;
  if (authenticated === false)
    return { status: "not_ready", reason: "product_login_missing" };
  if (authenticated === true && options.exitCode === 0)
    return { status: "ready", reason: null };
  if (options.exitCode === 0)
    diagnostic(
      "warn",
      "provider.readiness-answer-unexpected",
      "a readiness check returned an unexpected response",
      { fields: { connectionId: options.connectionId } }
    );
  else
    diagnostic(
      "warn",
      "provider.readiness-check-failed",
      "a readiness check failed",
      {
        fields: {
          connectionId: options.connectionId,
          failure: { code: "EXITED", exitCode: options.exitCode },
        },
      }
    );
  return { status: "not_ready", reason: "check_failed" };
}

export function createCursorProvider(options: {
  dataDir: string;
  command?: readonly [string, ...string[]];
  id?: string;
  label?: string;
  clock?: Clock;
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
      reinjectInstructionsOnResume: true,
      usageTokens: false,
      usageCost: false,
      precompact: false,
    },
    loginCommand: `pnpm provider:login ${connectionId}`,
    async checkReadiness(signal) {
      try {
        const { stdout, stderr } = await probe(
          ["status", "--format", "json"],
          signal
        );
        return decideCursorReadiness(stdout, stderr, {
          exitCode: 0,
          connectionId,
        });
      } catch (error) {
        if (programMissing(error))
          return { status: "not_ready", reason: "program_missing" };
        // 취소·시한·신호·끝 확인 실패로 끊겼거나 상한에서 잘린 출력은 끝까지 낸 응답이 아니다. 그 끝난 이유를 상태보다 앞세운다.
        const exitCode = probeExitCode(error);
        if (exitCode === undefined) {
          reportReadinessFailure(connectionId, error);
          return { status: "not_ready", reason: "check_failed" };
        }
        const { stdout, stderr } = ProbeFailure.printedBy(error);
        return decideCursorReadiness(stdout, stderr, {
          exitCode,
          connectionId,
        });
      }
    },
    execute(request, control) {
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
          ...(options.clock && { clock: options.clock }),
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
          ...(options.clock && { clock: options.clock }),
        },
        signal
      );
      if (models.length === 0)
        throw new ModelListFailure(
          { code: "NO_MODELS" },
          "Cursor returned no models"
        );
      return models;
    },
  };
}
