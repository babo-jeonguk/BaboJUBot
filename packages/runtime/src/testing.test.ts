import type { CredentialRelayEndpoint } from "@babojubot/contracts";
import { TestEvidenceFailure } from "@babojubot/contracts/testing";
import { z } from "zod";
import { spawn } from "node:child_process";
import net from "node:net";
import {
  lineMatching,
  OutputLines,
  stageTierMs,
} from "@babojubot/process/test-support";
import {
  failureOf,
  ownedSocket,
  testFolders,
} from "@babojubot/process/testing";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { expect, it, vi } from "vitest";
import { grantedToken } from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 가짜 HTTP 서버가 준비 줄을 알리기까지. */
    TESTING_SERVER_READY: Record<string, never>;
    /** 가짜 HTTP 서버가 다음 줄을 알리기까지. */
    TESTING_SERVER_LINE: Record<string, never>;
    /** 가짜 HTTP 서버가 종료하고 출력이 닫히기까지. */
    TESTING_SERVER_END: Record<string, never>;
    /** 실제 HTTP 요청·본문. */
    TESTING_REQUEST: Record<string, never>;
    /** 응답 본문 읽기. */
    TESTING_RESPONSE_BODY: Record<string, never>;
  }
}

// 자식의 import에는 파일 주소를 넘긴다. Windows 경로(`C:\\…`)는 ESM import가 받지 않는다.
const testing = new URL("./testing.ts", import.meta.url).href;

// 러너가 잡히지 않은 오류로 받는 처리기 실패를 보려고 가짜 HTTP 서버를 자식 프로그램으로 띄운다.
// 자식은 처리기에 닿은 단계를 한 줄씩 알린다(도착 신호).
const script = `
  import http from "node:http";
  import { once } from "node:events";
  const { answering } = await import(${JSON.stringify(testing)});
  process.on("uncaughtExceptionMonitor", (error) => {
    const cause = error.cause;
    process.stderr.write("@failure " + JSON.stringify({
      class: error.constructor.name,
      code: error.code,
      method: error.method,
      url: error.url,
      causeClass: cause instanceof Error ? cause.constructor.name : typeof cause,
      causeMessage: cause instanceof Error ? cause.message : String(cause),
    }) + "\\n");
  });
  const server = http.createServer(
    answering(async (req, res) => {
      if (req.url === "/fail") throw new Error("handler broke");
      if (req.url === "/fail-after-leave") {
        const left = once(res, "close");
        console.log("arrived");
        await left;
        throw new Error("handler broke after the client left");
      }
      if (req.url === "/read-body") {
        req.once("close", () => console.log("request closed"));
        console.log("reading");
        for await (const _ of req);
        res.end("read");
        return;
      }
      if (req.url === "/exit") {
        res.end("bye", () => process.exit(0));
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    })
  );
  server.listen(0, "127.0.0.1", () => console.log(server.address().port + "\\nlistening"));
`;

const programs = testFolders({ tier: "process" });

const monitorEvents = (stderr: string) =>
  stderr
    .split("\n")
    .filter((line) => line.startsWith("@failure "))
    .map((line) => JSON.parse(line.slice("@failure ".length)) as unknown);
const processingFailurePrefix = "FakeServerFailure: 가짜 HTTP 서버가";
const exitCode = z.number().nullable();
const processingFailureLines = (stderr: string) =>
  stderr.split("\n").filter((line) => line.startsWith(processingFailurePrefix));

/**
 * `line(text)`는 자식이 끝난 뒤에도 출력이 끝날 때까지 읽는다(`OutputLines`).
 * 출력(`stderr()`)은 `ended()`가 끝과 출력 닫힘을 함께 본 뒤에 단언한다.
 */
async function startFake() {
  const child = programs.ownChild(() =>
    spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
    })
  );
  // 끝(exit)과 출력의 끝을 함께 본 뒤에 오는 신호. IPC 채널이 없는 자식의 `close`는 끝나고 stdout·stderr가 모두 닫힌 뒤에 온다
  // (Node child_process 'close'). `exit` 때는 stderr의 마지막 조각이 아직 닿지 않았을 수 있다.
  const endedObservation = programs.observe(child, "close");
  const outLines = new OutputLines(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  await programs.wait(
    programs.observe(outLines, "line", {
      until: lineMatching("listening"),
    }),
    "TESTING_SERVER_READY",
    {
      cap: stageTierMs.boot,
      unless: programs.observe(outLines, "end"),
    }
  );
  const line = (text: string) =>
    programs
      .wait(
        programs.observe(outLines, "line", {
          until: lineMatching(text),
        }),
        "TESTING_SERVER_LINE",
        { unless: programs.observe(outLines, "end") }
      )
      .then(() => text);
  return {
    port: Number(stdout.split("\n")[0]),
    ended: async () => {
      const [code] = await programs.wait(
        endedObservation,
        "TESTING_SERVER_END"
      );
      return exitCode.parse(code);
    },
    line,
    stderr: () => stderr,
  };
}

async function rawRequest(port: number, text: string) {
  const connection = ownedSocket(
    programs,
    () => net.connect(port, "127.0.0.1"),
    "the raw request socket"
  );
  await connection.connected();
  await connection.send(text);
  return connection.socket;
}

it("answers a failed fake-server handler with a 500 and reports the failure as an uncaught error", async () => {
  const fake = await startFake();
  const response = await programs.step(
    "TESTING_REQUEST",
    (signal) => fetch(`http://127.0.0.1:${fake.port}/fail`, { signal }),
    { cancel: { endMs: stageTierMs.step } }
  );
  const body = await programs.step("TESTING_RESPONSE_BODY", () =>
    response.text()
  );
  expect({
    status: response.status,
    statusText: response.statusText,
    contentType: response.headers.get("content-type"),
    firstLine: body.split("\n")[0],
    restIsStack: body
      .split("\n")
      .slice(1)
      .every((line) => line.startsWith("    at ")),
  }).toEqual({
    status: 500,
    statusText: "Internal Server Error",
    contentType: "text/plain",
    firstLine: "fake server failed: Error: handler broke",
    restIsStack: true,
  });
  expect(await fake.ended()).toBe(1);
  expect(monitorEvents(fake.stderr())).toEqual([
    {
      class: "FakeServerFailure",
      code: "FAKE_SERVER_HANDLER_FAILED",
      method: "GET",
      url: "/fail",
      causeClass: "Error",
      causeMessage: "handler broke",
    },
  ]);
});

it("still reports a handler failure that comes after the client left before the reply", async () => {
  const fake = await startFake();
  const arrived = awaitedLater(fake.line("arrived"));
  const socket = await rawRequest(
    fake.port,
    "GET /fail-after-leave HTTP/1.1\r\nHost: x\r\n\r\n"
  );
  await arrived;
  await programs.step("TESTING_REQUEST", async () => {
    socket.destroy();
  });
  expect(await fake.ended()).toBe(1);
  expect(monitorEvents(fake.stderr())).toEqual([
    {
      class: "FakeServerFailure",
      code: "FAKE_SERVER_HANDLER_FAILED",
      method: "GET",
      url: "/fail-after-leave",
      causeClass: "Error",
      causeMessage: "handler broke after the client left",
    },
  ]);
});

it("does not report the client's own cancellation while the handler reads the request", async () => {
  const fake = await startFake();
  const reading = awaitedLater(fake.line("reading"));
  const socket = await rawRequest(
    fake.port,
    "POST /read-body HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\npartial"
  );
  await reading;
  const requestClosed = awaitedLater(fake.line("request closed"));
  await programs.step("TESTING_REQUEST", async () => {
    socket.destroy();
  });
  // 서버가 끊긴 요청을 처리한 뒤에 끝내라고 한다. 그 사이 실패를 알렸다면 자식은 그 오류로 먼저 끝난다.
  await requestClosed;
  const bye = await programs.step(
    "TESTING_REQUEST",
    (signal) => fetch(`http://127.0.0.1:${fake.port}/exit`, { signal }),
    { cancel: { endMs: stageTierMs.step } }
  );
  const body = await programs.step("TESTING_RESPONSE_BODY", () => bye.text());
  expect(body).toBe("bye");
  expect(await fake.ended()).toBe(0);
  expect(monitorEvents(fake.stderr())).toEqual([]);
  expect(processingFailureLines(fake.stderr())).toEqual([]);
});

it("gives the token a relay granted, and names a relay that only receives or an answer without a token", () => {
  const receiving: CredentialRelayEndpoint = {
    verified: true,
    failed: () => false,
    recover: async () => {},
    onFailure: () => () => {},
    handle: () => {},
  };
  const granting = (grant: unknown) => ({ ...receiving, grant });
  const scope = { signal: new AbortController().signal };
  const giving = vi.fn(() => ({ token: "synthetic" }));
  expect(grantedToken(granting(giving), scope, "the relay")).toBe("synthetic");
  expect(giving.mock.calls).toEqual([[scope]]);
  for (const relay of [receiving, granting("synthetic")])
    expect(() => grantedToken(relay, scope, "the relay")).toThrow(
      failureOf(TestEvidenceFailure, {
        detail: {
          code: "UNEXPECTED_KIND",
          what: "the relay",
          expected: "a relay that grants",
          actual: Object.keys(relay).join(),
        },
      })
    );
  for (const [answer, at] of [
    [undefined, []],
    ["synthetic", []],
    [{}, ["token"]],
    [{ token: 1 }, ["token"]],
  ] as const)
    expect(() =>
      grantedToken(
        granting(() => answer),
        scope,
        "the relay"
      )
    ).toThrow(
      failureOf(z.ZodError, {
        issues: [expect.objectContaining({ code: "invalid_type", path: at })],
      })
    );
});
