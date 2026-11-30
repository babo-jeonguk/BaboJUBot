import os from "node:os";
import { z } from "zod";
import { orIfUnreadable } from "@babojubot/contracts";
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
import { hostProviderEnvironment, probeErrorFields } from "./host-cli.ts";
import { probeAcpModels, runAcpSession } from "./acp-session.ts";

/**
 * Cursor ACP의 매개변수화 모델 선택기 협상 메타데이터.
 * 이를 보내야 Cursor ACP가 `default[]`·`gpt-5.4[...]` 대신 `default`·`composer-2.5` 같은 일반 ACP 모델 ID를 반환한다.
 */
const cursorClientCapabilityMeta = {
  parameterizedModelPicker: true,
};

/**
 * `agent status --format json`이 내는 상태 객체의 알려진 모양. 인증 값은 `isAuthenticated`(참·거짓)나
 * `status`(`authenticated`·`unauthenticated`)로 온다. 문구 필드(`message`·`error`)가 있는 답은 문구를 해석하지 않고 판정할 수 없음으로 둔다.
 */
const cursorStatusSchema = z.looseObject({
  isAuthenticated: z.boolean().optional(),
  status: z.enum(["authenticated", "unauthenticated"]).optional(),
  message: z.never().optional(),
  error: z.never().optional(),
});

/** 읽지 못한 JSON. 들어온 값과 겹치지 않는다. */
const unreadable = Symbol("unreadable");

/**
 * stdout 전체가 알려진 상태 객체 하나일 때 그 인증 값을 돌려준다. 그 밖(JSON이 아님, 다른 모양, 인증 값 없음, 두 인증 값이
 * 서로 다름)은 `undefined`다.
 */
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

/**
 * 종료 코드로 끝난 `agent status --format json` 한 번을 판정한다(fail-closed). stderr는 공백·줄바꿈도 없이 비어 있어야 한다.
 * - `ready`: 종료 코드 0이고 stdout이 인증된 상태 객체
 * - `product_login_missing`: stdout이 인증되지 않은 상태 객체(종료 코드와 상관없음)
 * - 그 밖: 경고 후 `check_failed`
 */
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
  console.warn(
    options.exitCode === 0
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
        const { stdout, stderr } = await probe(
          ["status", "--format", "json"],
          signal
        );
        return decideCursorReadiness(stdout, stderr, {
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
