import http from "node:http";
import type { z } from "zod";
import { listeningAddress } from "@babojubot/process";
import { answering } from "@babojubot/runtime/testing";
import {
  acquireListener,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import {
  modelRequestBodySchema,
  textPartSchema,
  wakeContextSchema,
} from "./model-request.ts";

/**
 * 실제 OpenCode가 부르는 OpenAI 호환 가짜 모델. 받은 요청 본문을 모두 남기고, 계정·실제 모델 없이 답한다.
 * 대상 upstream이 거부한 것과 같은 도구 정의(`\0` 표기의 pattern)는 HTTP 400으로 거부한다. 그 밖의 거부는 마지막 사용자 메시지의 표지로 고른다.
 * 거부 응답에는 합성 비밀값과 받은 입력을 되돌려 실어, 제품이 원문을 공개하지 않는지 확인할 수 있게 한다.
 */
export const modelSecret = "sk-local-model-secret-147";
export const rejectMarker = "#147-reject";
export const authMarker = "#147-auth";
export type ModelRequest = {
  raw: string;
  body: z.infer<typeof modelRequestBodySchema>;
};
/** 제품이 마지막 사용자 메시지에 보낸 실행 맥락 JSON. JSON이 아니면 없다. */
function wakeContext(request: ModelRequest) {
  const content = request.body.messages
    ?.filter((m) => m.role === "user")
    .at(-1)?.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((part) => textPartSchema.parse(part).text ?? "").join("")
        : "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  return wakeContextSchema.parse(parsed);
}
/** 그 요청이 처리하는 깨우기의 본문. 맥락의 대화에는 앞선 메시지도 있으므로 표지는 이번 깨우기에서만 찾는다. */
export function wakeText(request: ModelRequest) {
  return (wakeContext(request)?.wakeReasons ?? [])
    .map((wake) => (typeof wake.body === "string" ? wake.body : ""))
    .join("\n");
}
/** 그 요청을 보낸 실행 시도의 조직과 에이전트. */
export const senderOf = (request: ModelRequest) =>
  wakeContext(request)?.identity;
/** 거부된 `\0` 표기. JSON 본문에서는 역슬래시가 두 번 나온다. */
export const refusedPattern = String.raw`"^[^\\0]*$"`;

/** 가짜 모델이 한 응답에 내는 도구 호출 하나. `name`은 모델이 받은 도구 정의의 이름(예: `organization_send_message`)이다. */
export type ModelToolCall = { id: string; name: string; arguments: unknown };

export async function startLocalModel(
  owner: Pick<TieredOwner, "acquire" | "within">
) {
  const requests: ModelRequest[] = [];
  /**
   * 마지막 메시지가 사용자 메시지인 요청에 도구 호출로 답할지 정한다. 없으면 늘 글로 답한다.
   * 돌려준 호출은 한 응답에 함께 내고(병렬 호출), 그 결과가 돌아온 다음 요청에는 글로 끝낸다.
   */
  let toolCalls:
    ((request: ModelRequest) => ModelToolCall[] | undefined) | undefined;
  /** 요청에 답하기 전에 기다릴 것을 정한다. 없으면 바로 답한다. */
  let hold: ((request: ModelRequest) => Promise<void> | undefined) | undefined;
  const server = http.createServer(
    answering(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      const body = modelRequestBodySchema.parse(JSON.parse(raw));
      const request = { raw, body };
      requests.push(request);
      await hold?.(request);
      const last = wakeText(request);
      const refuse = (status: number, code: string) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: `${code} ${modelSecret} ${last}`,
              type:
                status === 401
                  ? "authentication_error"
                  : "invalid_request_error",
              code,
            },
          })
        );
      };
      if (raw.includes(refusedPattern) || last.includes(rejectMarker))
        return refuse(400, "upstream_rejected_request");
      if (last.includes(authMarker)) return refuse(401, "invalid_api_key");
      const usage = {
        prompt_tokens: 10,
        completion_tokens: 1,
        total_tokens: 11,
      };
      const base = {
        id: "chatcmpl-local",
        created: 0,
        model: "test",
      };
      if (!body.stream) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ...base,
            object: "chat.completion",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "완료" },
                finish_reason: "stop",
              },
            ],
            usage,
          })
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (data: unknown) =>
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      const planned =
        body.messages?.at(-1)?.role === "user"
          ? toolCalls?.(request)
          : undefined;
      if (planned?.length) {
        send({
          ...base,
          object: "chat.completion.chunk",
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: planned.map((call, index) => ({
                  index,
                  id: call.id,
                  type: "function",
                  function: {
                    name: call.name,
                    arguments: JSON.stringify(call.arguments),
                  },
                })),
              },
              finish_reason: null,
            },
          ],
        });
        send({
          ...base,
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          usage,
        });
        res.end("data: [DONE]\n\n");
        return;
      }
      send({
        ...base,
        object: "chat.completion.chunk",
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: "완료" },
            finish_reason: null,
          },
        ],
      });
      send({
        ...base,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage,
      });
      res.end("data: [DONE]\n\n");
    })
  );
  await acquireListener(
    owner,
    () => server,
    { port: 0, host: "127.0.0.1" },
    "the local model server"
  );
  const { port } = listeningAddress(server);
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    respondWithTools(
      plan: ((request: ModelRequest) => ModelToolCall[] | undefined) | undefined
    ) {
      toolCalls = plan;
    },
    holdRequests(
      plan: ((request: ModelRequest) => Promise<void> | undefined) | undefined
    ) {
      hold = plan;
    },
  };
}
