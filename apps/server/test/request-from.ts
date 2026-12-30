import http from "node:http";
import { text } from "node:stream/consumers";
import { present } from "@babojubot/contracts/testing";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** `Host`를 정해 보낸 요청이 답을 다 읽기까지. */
    REQUEST_FROM_ANSWERED: Record<string, never>;
  }
}

/** 브라우저가 밝히는 받는 곳(`Host`)과 보낸 화면(`Origin`). 배열이면 header를 그 수만큼 보낸다. */
export type Source = { host: string | string[]; origin?: string | string[] };

/** 이 서버(`baseUrl`)의 화면이나 이 컴퓨터의 프로그램이 보내지 않은 요청들. */
export function sourcesElsewhere(
  baseUrl: string
): { from: string; source: Source }[] {
  const { host, port, origin } = new URL(baseUrl);
  const foreign = `outside.example:${port}`;
  return [
    {
      from: "a foreign name and its own page",
      source: { host: foreign, origin: `http://${foreign}` },
    },
    { from: "a foreign name", source: { host: foreign } },
    {
      from: "a page of another site",
      source: { host, origin: "https://outside.example" },
    },
    {
      from: "a page of another port",
      source: { host, origin: "http://127.0.0.1:1" },
    },
    { from: "an opaque page", source: { host, origin: "null" } },
    { from: "an empty origin", source: { host, origin: "" } },
    {
      from: "two origins",
      source: { host, origin: [origin, "https://outside.example"] },
    },
    { from: "two hosts", source: { host: [host, foreign] } },
  ];
}

/** `Host`와 `Origin`을 정해 보낸 요청의 답. fetch는 `Host`를 바꾸지 못한다. */
export const requestFrom = (
  owner: Pick<TieredOwner, "step">,
  { host, origin }: Source,
  url: string,
  {
    method = "GET",
    body,
    headers = {},
  }: { method?: string; body?: unknown; headers?: Record<string, string> } = {}
): Promise<{ status: number; text: string }> =>
  owner.step(
    "REQUEST_FROM_ANSWERED",
    async (signal) => {
      const request = http.request(url, { method, headers, signal });
      request.setHeader("host", host);
      if (origin !== undefined) request.setHeader("origin", origin);
      if (body !== undefined)
        request.setHeader("content-type", "application/json");
      // 열린 업그레이드에는 `response`가 없다.
      const answered = new Promise<{
        response: http.IncomingMessage;
        body: string;
      }>((resolve, reject) => {
        request.once("error", reject);
        request.once("upgrade", (response, socket) => {
          socket.destroy();
          resolve({ response, body: "" });
        });
        request.once("response", (response) => {
          text(response).then(
            (read) => resolve({ response, body: read }),
            reject
          );
        });
      });
      request.end(
        body === undefined || typeof body === "string"
          ? body
          : JSON.stringify(body)
      );
      const answer = await answered;
      return {
        status: present(answer.response.statusCode, "the status of the answer"),
        text: answer.body,
      };
    },
    { cancel: { endMs: stageTierMs.step } }
  );
