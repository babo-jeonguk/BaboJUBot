import { present, TestEvidenceFailure } from "@babojubot/contracts/testing";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  CredentialRelayEndpoint,
  OrgToolName,
  RuntimeAdapter,
} from "@babojubot/contracts";
import { z } from "zod";
import type { CredentialRelay } from "./providers/credential-relay.ts";
import {
  createScriptedRuntime,
  type FakeProviderSettings,
  type Script,
  type ScriptStep,
} from "./scripted.ts";

/** 시험 프로그램이 한 줄에 하나씩 적은 JSON 기록을 모양을 확인하며 읽는다. 아직 적은 것이 없으면 빈 목록이다. */
export const jsonLines = <T>(text: string, each: z.ZodType<T>): T[] =>
  text
    .split("\n")
    .filter(Boolean)
    .map((line) => each.parse(JSON.parse(line)));

/** 시험 프로그램이 받은 환경 변수. */
export const environmentSchema = z.record(z.string(), z.string());

/** 가짜 docker가 받은 호출들의 인수(받은 차례대로). */
export const dockerArgsIn = (text: string): string[][] =>
  jsonLines(text, z.object({ args: z.array(z.string()) })).map(
    ({ args }) => args
  );

/** 가짜 docker가 받은 `run` 호출마다 붙인 자리(`--mount`). */
export const runMountsIn = (text: string): string[][] =>
  dockerArgsIn(text)
    .filter((args) => args.includes("run"))
    .map((args) =>
      args.flatMap((arg, i) =>
        arg === "--mount"
          ? [present(args[i + 1], "the place after --mount")]
          : []
      )
    );

type GrantingRelay = CredentialRelayEndpoint & Pick<CredentialRelay, "grant">;

/** 연결은 중계의 받는 쪽만 알린다. 권한을 직접 내어 보는 시험이 이어 갈, 내주는 쪽도 있는 중계. */
export function grantingRelay(
  endpoint: CredentialRelayEndpoint | undefined,
  what: string
): GrantingRelay {
  const grants = (given: CredentialRelayEndpoint): given is GrantingRelay =>
    "grant" in given && typeof given.grant === "function";
  const relay = present(endpoint, what);
  if (grants(relay)) return relay;
  throw new TestEvidenceFailure({
    code: "UNEXPECTED_KIND",
    what,
    expected: "a relay that grants",
    actual: Object.keys(relay).join(),
  });
}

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

/** 가짜 서버의 처리기가 요청 하나에 답하지 못했다. */
export class FakeServerFailure extends Error {
  override readonly name = "FakeServerFailure";
  readonly code = "FAKE_SERVER_HANDLER_FAILED";
  readonly method: string | undefined;
  readonly url: string | undefined;
  constructor({ method, url }: IncomingMessage, options: { cause: Error }) {
    super(`가짜 HTTP 서버가 ${method} ${url}을 처리하지 못했다`, options);
    this.method = method;
    this.url = url;
  }
}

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
          throw new FakeServerFailure(req, { cause: failure });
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
