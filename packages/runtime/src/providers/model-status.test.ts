import http from "node:http";
import { testFolders } from "@babojubot/process/testing";
import { acquireListener } from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";
import { expect, it } from "vitest";
import { modelStatus } from "../../test-fixtures/model-status.ts";
import { closedOrigin } from "./test-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 가짜 프로그램의 모델 호출 하나가 끝나기까지. */
    MODEL_STATUS_CALL: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });

async function answering(answer: http.RequestListener) {
  const server = await acquireListener(
    owner,
    () => http.createServer(answer),
    { port: 0, host: "127.0.0.1" },
    "the model server"
  );
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("the model server has no port");
  return `http://127.0.0.1:${address.port}/`;
}
const ending = { cancel: { endMs: stageTierMs.step } };
const statusOf = (url: string) =>
  owner.step(
    "MODEL_STATUS_CALL",
    (signal) => modelStatus(fetch(url, { signal })),
    ending
  );

it("tells the answered status from an answer cut off in the middle", async () => {
  const whole = await answering((_request, response) => {
    response.writeHead(429).end("{}");
  });
  const cut = await answering((_request, response) => {
    response.writeHead(200, { "content-length": "32" });
    response.write("{", (error) => response.destroy(error ?? undefined));
  });
  expect([await statusOf(whole), await statusOf(cut)]).toEqual([429, 0]);
});

it("tells a refused connection, whatever the system calls it, as no answer", async () => {
  expect(await statusOf(closedOrigin)).toBe(0);
  // Windows가 포트 0으로의 연결에 주는 답.
  const unavailable = Object.assign(new Error("connect EADDRNOTAVAIL"), {
    code: "EADDRNOTAVAIL",
  });
  expect(
    await modelStatus(
      Promise.reject(new TypeError("fetch failed", { cause: unavailable }))
    )
  ).toBe(0);
});

it("throws a failure that is not a lost connection", async () => {
  await owner.step(
    "MODEL_STATUS_CALL",
    (signal) =>
      expect(modelStatus(fetch("not a url", { signal }))).rejects.toMatchObject(
        { cause: { code: "ERR_INVALID_URL" } }
      ),
    ending
  );
});
