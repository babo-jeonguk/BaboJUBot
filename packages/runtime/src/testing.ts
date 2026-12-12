import type { IncomingMessage, ServerResponse } from "node:http";
import type { OrgToolName, RuntimeAdapter } from "@babojubot/contracts";
import { cleanupAnswerMs } from "@babojubot/process/test-support";
import { recordedEndLimitMs } from "./providers/recovery.ts";
import {
  createScriptedRuntime,
  type FakeProviderSettings,
  type Script,
  type ScriptStep,
} from "./scripted.ts";

/** 검사가 `execute`를 직접 쓰는 adapter에 붙인다. 가짜 프로바이더의 실행을 쓰지 않으므로 끼워 넣기는 늘 거절된다. */
export function fakeDeclarations(
  settings?: FakeProviderSettings
): Omit<RuntimeAdapter, "execute"> {
  const { execute: _execute, ...declarations } = createScriptedRuntime({
    settings,
  });
  return declarations;
}

/** 쓰기가 commit된 직후에 서버가 멈추는 시점을 재현한다. 단계의 `when`이 거짓이어도 멈춘다. */
export function holdAfter(
  script: Script,
  stops: (step: ScriptStep) => boolean,
  until: (signal: AbortSignal) => Promise<void>
): Script {
  const insert = (steps: ScriptStep[]): ScriptStep[] =>
    steps.flatMap((step): ScriptStep[] => {
      switch (step.do) {
        case "then":
          return [{ do: "then", steps: (state) => insert(step.steps(state)) }];
        case "read_context":
        case "emit":
        case "send_message":
        case "read_message":
        case "call":
        case "hold":
        case "until_steered":
        case "note":
        case "fail":
          return stops(step) ? [step, { do: "hold", until }] : [step];
      }
    });
  return { ...script, steps: insert(script.steps) };
}

export const writes =
  (tool: OrgToolName | "send_message") => (step: ScriptStep) =>
    step.do === "send_message"
      ? tool === "send_message"
      : step.do === "call" && step.tool === tool;

/**
 * 처리기가 실패하면 요청한 쪽에는 500이나 연결 끊기로, 러너에는 응답이 닫힌 뒤 잡히지 않은 오류로 알린다. 시험 대상이 500을 넘겨도 가짜 서버의 고장이 묻히지 않는다.
 * 요청한 쪽이 다 보내기 전에 끊어 요청 스트림이 낸 오류(`req.errored` 그 자체)는 요청한 쪽이 고른 취소라 러너에 알리지 않는다.
 */
export function answering(
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (req.errored !== null && error === req.errored) {
        res.destroy();
        return;
      }
      const failure = error instanceof Error ? error : new Error(String(error));
      let reported = false;
      // 응답이 닫힌 뒤에 던진다. 먼저 던지면 실행이 끝나며 보내던 응답이 끊길 수 있다.
      const report = () => {
        if (reported) return;
        reported = true;
        setImmediate(() => {
          throw new Error(
            `가짜 HTTP 서버가 ${req.method} ${req.url}을 처리하지 못했다`,
            { cause: failure }
          );
        });
      };
      if (res.destroyed) return report();
      res.once("close", report);
      if (res.headersSent) res.destroy();
      else
        res
          .writeHead(500, { "content-type": "text/plain" })
          .end(`fake server failed: ${failure.stack ?? failure.message}`);
    });
  };
}

/** 기록을 복구하는 정리를 기다리는 시험이 기록 수만큼 센다. */
export const recordRecoveryMs = cleanupAnswerMs + recordedEndLimitMs;
