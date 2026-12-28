import type { APIResponse, Request, Response, Route } from "@playwright/test";
import {
  answered as readReply,
  refused as readRefusal,
  replyOf,
} from "@babojubot/contracts/testing";
import { apiFailureSchema } from "@babojubot/contracts";
import type { z } from "zod";

/** 시험의 요청과 화면이 보낸 요청의 답이 함께 가진 것. */
export type ReplyResponse = Pick<APIResponse, "status" | "text">;

const read = async (response: ReplyResponse) =>
  replyOf(response.status(), await response.text());

/** 답의 상태를 확인하고 본문을 계약으로 읽는다. */
export async function answered<S extends z.ZodType>(
  response: ReplyResponse | Promise<ReplyResponse>,
  status: number,
  schema: S
): Promise<z.output<S>> {
  return readReply(await read(await response), status, schema);
}

/** 서버가 그 상태와 실패 code로 요청을 받지 않았다. */
export async function refused(
  response: ReplyResponse | Promise<ReplyResponse>,
  status: number,
  code: string
): Promise<void> {
  readRefusal(await read(await response), status, code);
}

/** 화면이 보낸 요청이 답을 받지 못하고 끝났다. */
export class UnansweredRequest extends Error {
  override readonly name = "UnansweredRequest";
  readonly code = "NO_REPLY";
  readonly detail: { method: string; path: string; reason: string | undefined };
  constructor(request: Request) {
    const method = request.method();
    const path = new URL(request.url()).pathname;
    const reason = request.failure()?.errorText;
    super(`${method} ${path}이 답 없이 끝났다: ${reason ?? "까닭을 모름"}`);
    this.detail = { method, path, reason };
  }
}

/** 화면이 보낸 바로 그 요청의 답. 같은 주소의 다른 요청이 받은 답을 집지 않는다. */
export async function replyTo(request: Request): Promise<Response> {
  const response = await request.response();
  if (response === null) throw new UnansweredRequest(request);
  return response;
}

/** 화면에 계약에 맞는 답을 대신 준다. `response`를 주면 그 답의 상태와 header를 지킨다. */
export async function fulfillJson<S extends z.ZodType>(
  route: Route,
  schema: S,
  value: z.input<NoInfer<S>>,
  options: { status?: number; response?: APIResponse } = {}
): Promise<void> {
  readReply({ status: 200, body: value }, 200, schema);
  await route.fulfill({ ...options, json: value });
}

/** 화면에 서버의 실패 답을 대신 준다. */
export const fulfillFailure = (route: Route, status: number, code: string) =>
  fulfillJson(route, apiFailureSchema, { error: { code } }, { status });
