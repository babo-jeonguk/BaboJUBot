import type {
  APIResponse,
  Page,
  Request,
  Response,
  Route,
} from "@playwright/test";
import {
  answered as readReply,
  refused as readRefusal,
  replyOf,
} from "@babojubot/contracts/testing";
import {
  apiFailureSchema,
  combinedFailure,
  distinctParts,
} from "@babojubot/contracts";
import { realClock, type Clock } from "@babojubot/process";
import { boundedBy } from "@babojubot/process/test-cleanup";
import { insideStepMs } from "@babojubot/process/test-tiers";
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

/** 화면에서 보내려던 POST가 답을 받지 못했다. */
export class UnansweredRequest extends Error {
  override readonly name = "UnansweredRequest";
  /** `NOT_SENT`는 시한까지 그 주소로 보낸 요청이 없었고, `NO_REPLY`는 보냈지만 답이 없었다. */
  readonly code: "NOT_SENT" | "NO_REPLY";
  /** `reason`은 요청이 실패로 끝난 까닭이다. 시한까지 끝나지 않았으면 없다. */
  readonly detail: { method: "POST"; path: string; reason: string | undefined };
  constructor(path: string, sent: Request | undefined) {
    const reason = sent?.failure()?.errorText;
    super(
      sent === undefined
        ? `POST ${path}을 화면이 보내지 않았다`
        : `POST ${path}이 답을 받지 못했다: ${reason ?? "시한까지 끝나지 않음"}`
    );
    this.code = sent === undefined ? "NOT_SENT" : "NO_REPLY";
    this.detail = { method: "POST", path, reason };
  }
}

/**
 * `act`가 화면에서 그 주소로 보낸 POST의 답. 요청을 먼저 듣고 바로 그 요청의 답을 읽으므로, 같은 주소로 앞서 보낸 요청의 늦은 답을 집지
 * 않는다. 듣기 시작할 때부터 답까지 한 기한이고, 답이 없으면 `UnansweredRequest`로, `act`가 실패하면 그 실패로 끝난다. 어느 길이든
 * 듣기를 떼고 `act`의 끝까지 기다린다.
 */
export async function replyToPost(
  page: Page,
  path: string,
  act: () => Promise<unknown>,
  clock: Clock = realClock
): Promise<Response> {
  let sent: Request | undefined;
  const unanswered = () => new UnansweredRequest(path, sent);
  const reply = async (stopped: AbortSignal) => {
    const answered = Promise.withResolvers<Response>();
    const onRequest = (request: Request) => {
      if (
        sent === undefined &&
        request.method() === "POST" &&
        new URL(request.url()).pathname === path
      )
        sent = request;
    };
    const onResponse = (response: Response) => {
      if (response.request() === sent) answered.resolve(response);
    };
    const onFailed = (request: Request) => {
      if (request === sent) answered.reject(unanswered());
    };
    const onStop = () => answered.reject(stopped.reason);
    page.on("request", onRequest);
    page.on("response", onResponse);
    page.on("requestfailed", onFailed);
    stopped.addEventListener("abort", onStop);
    try {
      return await answered.promise;
    } finally {
      page.off("request", onRequest);
      page.off("response", onResponse);
      page.off("requestfailed", onFailed);
      stopped.removeEventListener("abort", onStop);
    }
  };
  const failed = new AbortController();
  const acting = async () => {
    try {
      await act();
    } catch (failure) {
      failed.abort(failure);
      throw failure;
    }
  };
  const [answer, acted] = await Promise.allSettled([
    boundedBy((limit) => reply(AbortSignal.any([limit, failed.signal])), {
      ms: insideStepMs,
      timers: clock,
      expired: unanswered,
    }),
    acting(),
  ]);
  if (answer.status === "fulfilled" && acted.status === "fulfilled")
    return answer.value;
  throw combinedFailure(
    distinctParts(
      [answer, acted].flatMap((each) =>
        each.status === "rejected" ? [each.reason as unknown] : []
      )
    ),
    `POST ${path}의 답을 받지 못했다`
  );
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
