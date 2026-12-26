// Synthetic HTTP/SSE peer for the OpenCode 2.x public protocol. No model calls.
import http from "node:http";
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { hasErrorCode, orIfMissing } from "@babojubot/contracts/failure";
import { afterOutput } from "../../../scripts/exit-after-output.ts";
import { modelStatus } from "./model-status.ts";
import {
  answerLate,
  enterFixturePoint,
  isPointAddress,
  takePoints,
} from "./fixture-point.ts";
if (process.argv.includes("--version")) {
  console.log("opencode v9.9.9");
  process.exit(await afterOutput(0));
}
// --exit-before-ready면 서버 주소를 알리기 전에 실패 코드로 끝난다(서버 시작 실패).
if (process.argv.includes("--exit-before-ready"))
  process.exit(await afterOutput(1));
/**
 * 옵션 뒤의 값. 옵션이 없으면 null이고, 값 없이 끝나면 실행을 멈춘다.
 * @param {string} name
 */
function optionValue(name) {
  const at = process.argv.indexOf(name);
  if (at < 0) return null;
  const value = process.argv[at + 1];
  if (value === undefined) throw new Error(`synthetic: ${name} needs a value`);
  return value;
}
function dataHome() {
  const folder = process.env.XDG_DATA_HOME;
  if (!folder) throw new Error("synthetic: XDG_DATA_HOME is not set");
  return folder;
}
/**
 * @param {unknown} error
 * @returns {Promise<never>}
 */
async function fixtureFault(error) {
  process.stderr.write(String(error) + "\n");
  return process.exit(await afterOutput(70));
}
/** @param {string} file */
async function pointAddress(file) {
  const value = JSON.parse(await readFile(file, "utf8"));
  if (!isPointAddress(value))
    throw new Error("synthetic: the fixture point address is malformed");
  return value;
}
/** @param {string} file */
async function startupPoint(file) {
  try {
    return await pointAddress(file);
  } catch (error) {
    return fixtureFault(error);
  }
}
/** @param {string} file */
async function optionalPointAddress(file) {
  return orIfMissing(
    () => pointAddress(file),
    hasErrorCode("ENOENT"),
    undefined
  );
}
// --recording이면 응답과 이벤트는 실제 출력의 정제본(opencode-recorded.json)을 쓰고, 동작만 이 파일이 연기한다.
const recordingFile = optionValue("--recording");
const recording =
  recordingFile === null
    ? null
    : JSON.parse(await readFile(recordingFile, "utf8"));
// --usage면 그 파일의 세션 누계({ before, after }: { tokens, cost })를 실행 전·후 값으로 쓴다.
const usageFile = optionValue("--usage");
const usage =
  usageFile === null ? null : JSON.parse(await readFile(usageFile, "utf8"));
// --fail면 본 실행 요청에 그 파일의 `error`로 2.2.6 `session.execution.failed`(data.error: type·message·선택 status·response.body)를 낸다.
// 합성 재생이며 실제 SSE 녹화가 아니다. `foreign`이면 먼저 다른 세션의 실패를 낸다. 본 실행 요청마다 `<파일>.prompts`에 한 줄 남긴다.
const failFile = optionValue("--fail");
// --plugins-activating이면 처음 `busy`번의 모델 목록 요청에 503(본문 `body`, 없으면 2.2.6의 plugin 활성화 대기 답)으로 답하고 요청마다 `<파일>.asked`에 남긴다.
// 그 뒤 첫 요청의 답은 `then`이다: 없으면 목록, `"hold"`면 연결을 쥐고, `"endless-503"`이면 503 머리와 본문 일부만 보낸다.
// 둘 다 그 뒤 `notify` 주소로 POST를 한 번 보낸다. 합성 재생이며 녹화가 아니다.
const activatingFile = optionValue("--plugins-activating");
const activating = activatingFile
  ? JSON.parse(await readFile(activatingFile, "utf8"))
  : null;
let busyAnswers = activating?.busy ?? 0;
// OpenCode 2.2.6이 Location의 plugin 활성화를 5초 기다리고도 끝나지 않았을 때 Location 경로에 내는 503 본문
// (server/src/location.ts `awaitPlugins`).
const pluginsActivatingAnswer = {
  _tag: "ServiceUnavailableError",
  message: "Location plugins did not finish activating",
  service: "plugin",
};
// 2.x의 `GET /api/plugin`(plugin.list). 실제 OpenCode는 첫 plugin 활성화 회차가 모든 로컬 plugin을 불러온 뒤에만 이 목록을 채운다
// (v2.4.2 core/src/plugin.ts `inventory`). 활성화가 끝난 서버의 모양으로 내장 plugin 하나를 보인다.
const activePlugins = {
  data: [
    {
      id: "opencode.config.provider",
      source: { type: "builtin" },
      state: { status: "active" },
      features: { server: true },
    },
  ],
};
// --catalog면 그 파일의 장면으로 v2.4의 활성화 순서를 연기한다: v2.4는 plugin 활성화를 기다리지 않고 그 순간의 목록을 200으로 준다.
// `activating`(`"plugin" | "model"`)은 그 경로의 첫 요청에 503 "plugin 활성화 중"(`pluginsActivatingAnswer`)으로 답한다.
// 요청마다 `<파일>.asked`에 `GET plugin` 꼴로, 세션에 정한 모델을 `<파일>.model`에 남긴다. 합성 재생이며 녹화가 아니다.
const catalogFile = optionValue("--catalog");
const catalog = catalogFile
  ? JSON.parse(await readFile(catalogFile, "utf8"))
  : null;
let emptyPlugins = catalog?.plugins ?? 0,
  modelAnswers = 0;
const asked = { plugin: 0, model: 0 };
function answerWith(res, body) {
  res.setHeader("content-type", "application/json");
  const raw = body !== null && typeof body === "object" ? body.raw : undefined;
  res.end(typeof raw === "string" ? raw : JSON.stringify(body));
}
/**
 * 장면의 `then`(`{ on: "plugin" | "model", answer: "hold" | "endless", notify }`)은 그 경로의 둘째 요청(다시 묻기)의 답이다.
 * `hold`면 답하지 않고 연결을 쥐고, `endless`면 200 머리와 본문 일부만 보내고 끝내지 않는다. 그 뒤 `notify`로 POST를 한 번 보낸다.
 */
async function heldAnswer(route, res) {
  const then = catalog.then;
  if (then?.on !== route || asked[route] !== 2) return false;
  if (then.answer === "endless") {
    res.writeHead(200, { "content-type": "application/json" });
    await new Promise((resolve) => res.write('{"data":[', resolve));
  } else if (then.answer !== "hold")
    throw new Error(`synthetic: unknown answer ${then.answer}`);
  await fetch(then.notify, { method: "POST" });
  return true;
}
/**
 * 장면의 목록 요청을 `<파일>.asked`에 남긴다(메서드 포함, 거절한 요청도).
 * @param {string} method
 * @param {string} route
 */
const recordAsked = (method, route) =>
  writeFile(catalogFile + ".asked", `${method} ${route}\n`, { flag: "a" });
/**
 * 다음 답이 다르면(`changes`) 실제처럼 이벤트 `<route>.updated`를 낸다(`quiet`면 안 내고, `streamEnds`면 흐름을 끝낸다). `told`면 첫 답 뒤 POST한다.
 * @param {"plugin" | "model"} route
 * @param {boolean} changes
 */
async function afterAnswer(route, changes) {
  if (changes && catalog.streamEnds) for (const res of subscribers) res.end();
  else if (changes && !catalog.quiet)
    write({ type: `${route}.updated`, data: {} });
  if (catalog.told?.on === route && asked[route] === 1)
    await fetch(catalog.told.notify, { method: "POST" });
}
// 처음 `plugins`번의 plugin 요청은 빈 목록(활성화 중), 그 뒤는 `pluginBody`(없으면 활성화가 끝난 목록)다. 그동안 model 요청은 `before`(없으면 `{ data: [] }`)를 받는다.
// 활성화 뒤 model 요청은 `after`를 차례로 받고 마지막을 되풀이한다. 본문이 `{ "raw": 문자열 }`이면 그 글자를 그대로 보낸다.
async function catalogAnswer(method, route, res) {
  asked[route] += 1;
  await recordAsked(method, route);
  if (catalog.activating === route && asked[route] === 1) {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify(pluginsActivatingAnswer));
    return;
  }
  if (await heldAnswer(route, res)) return;
  if (route === "plugin") {
    if (emptyPlugins > 0) {
      emptyPlugins -= 1;
      answerWith(res, { data: [] });
      await afterAnswer(route, true);
      return;
    }
    answerWith(res, catalog.pluginBody ?? activePlugins);
    return;
  }
  if (emptyPlugins > 0) {
    answerWith(res, catalog.before ?? { data: [] });
    return;
  }
  const after = catalog.after ?? [];
  if (after.length === 0)
    throw new Error(
      "synthetic: the catalog scene has no answer after activation"
    );
  answerWith(res, after[Math.min(modelAnswers, after.length - 1)]);
  modelAnswers += 1;
  await afterAnswer(route, modelAnswers < after.length);
}
// --stream-ends면 본 실행 요청을 받은 뒤 종료 이벤트 없이 이벤트 흐름을 끝낸다(서버는 그대로 산다).
// --exit-after-prompt면 본 실행 요청에 답한 뒤 종료 이벤트 없이 서버가 끝난다.
const streamEnds = process.argv.includes("--stream-ends");
// --hold-session <주소>면 세션 만들기 요청에 답하지 않고 연결을 쥔 채 그 주소로 POST를 한 번 보낸다(시험이 요청이 닿았음을 안다).
// --drop-session before면 세션 만들기 요청에 답하지 않고 연결을 끊고, middle이면 200 머리와 본문 일부를 보낸 뒤 끊는다.
const holdSession = optionValue("--hold-session");
const dropSession = optionValue("--drop-session");
// --refuse-interrupt면 중단 요청에 500으로 답하고 실행을 멈추지 않는다.
const refuseInterrupt = process.argv.includes("--refuse-interrupt");
const exitAfterPrompt = process.argv.includes("--exit-after-prompt");
// --session-answer <모양>이면 세션 만들기 요청에, --reread-answer <모양>이면 실행 뒤 그 세션을 다시 읽는 요청에 그 모양으로 답한다:
// `no-data`(data 없음), `null`(data가 null), `list`(data가 세션 목록), `another`(다른 세션), `no-id`(id 없는 세션).
const sessionAnswer = optionValue("--session-answer");
const rereadAnswer = optionValue("--reread-answer");
/**
 * `kind` 모양의 세션 답.
 * @param {string} kind
 * @param {Record<string, unknown>} value
 */
function shapedSession(kind, value) {
  if (kind === "no-data") return {};
  if (kind === "null") return { data: null };
  if (kind === "list") return { data: [value] };
  if (kind === "another") return { data: { ...value, id: "ses_another" } };
  if (kind === "no-id") return { data: { ...value, id: undefined } };
  throw new Error(`synthetic: unknown session answer ${kind}`);
}
const failing = failFile ? JSON.parse(await readFile(failFile, "utf8")) : null;
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}"),
  subscribers = new Set();
const zero = { input: 0, output: 0, cache: { read: 0, write: 0 } };
let session, context, instructions, model;
// --relay면 본 실행 요청마다 고른 모델의 제공자 설정(baseURL·키)으로 모델을 한 번 부른다. 실제 OpenCode처럼 Go의 OpenAI 계열은
// `Authorization: Bearer`, Anthropic 계열은 `x-api-key`, Google 계열은 `x-goog-api-key`로 키를 싣고, Zen 무료 모델은 공개 키
// `Bearer public`에 설정의 header를 더한다.
const relayMode = process.argv.includes("--relay");
async function callModel() {
  const go = config.providers?.["opencode-go"],
    zen = config.providers?.opencode;
  let url, headers;
  if (model?.providerID === "opencode") {
    url = `${zen.settings.baseURL}/responses`;
    headers = { authorization: "Bearer public", ...zen.headers };
  } else if (model?.id.startsWith("qwen")) {
    url = `${go.settings.baseURL}/messages`;
    headers = { "x-api-key": go.settings.apiKey };
  } else if (model?.id.startsWith("gemini")) {
    url = `${go.settings.baseURL}/models/${model.id}:streamGenerateContent?alt=sse`;
    headers = { "x-goog-api-key": go.settings.apiKey };
  } else {
    url = `${go.settings.baseURL}/chat/completions`;
    headers = { authorization: `Bearer ${go.settings.apiKey}` };
  }
  return modelStatus(
    fetch(url, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ model: model?.id }),
    })
  );
}
// 표준은 줄 끝으로 CRLF도 허용한다.
const eventEnd = process.argv.includes("--sse-crlf") ? "\r\n\r\n" : "\n\n";
const write = (event) => {
  for (const res of subscribers)
    res.write("data: " + JSON.stringify(event) + eventEnd);
};
const bound = (event) =>
  JSON.parse(JSON.stringify(event).replaceAll("<session>", session.id));
const emit = (type) => {
  const recorded =
    recording?.started.type === type
      ? recording.started
      : recording?.succeeded.type === type
        ? recording.succeeded
        : null;
  write(recorded ? bound(recorded) : { type, data: { sessionID: session.id } });
  if (type === "session.execution.started")
    for (const event of recording?.turn ?? []) write(bound(event));
};
async function finish(body) {
  if (context.context.conversations.length) {
    const mcp = config.mcp.servers.organization;
    const res = await fetch(mcp.url.replace(/\/mcp$/, "/messages"), {
      method: "POST",
      headers: { ...mcp.headers, "content-type": "application/json" },
      body: JSON.stringify({
        body,
        conversationId: context.context.conversations[0].id,
      }),
    });
    if (!res.ok) throw new Error("synthetic tool rejected");
  }
  session.tokens = usage
    ? usage.after.tokens
    : { input: 12, output: 3, cache: { read: 5, write: 0 } };
  if (usage) session.cost = usage.after.cost;
  emit("session.execution.succeeded");
}
// 이 연결이 부르는 2.x 공개 프로토콜의 요청만 둔다. 다른 메서드는 405(목록 경로면 기록), 표에 없는 경로는 404라 제품이 엉뚱한 메서드로 물으면 실패를 받는다.
const routes = [
  { path: /^\/api\/plugin$/, methods: ["GET"], name: "plugin" },
  { path: /^\/api\/model$/, methods: ["GET"], name: "model" },
  { path: /^\/api\/event$/, methods: ["GET"] },
  { path: /^\/api\/credential$/, methods: ["GET", "POST"] },
  { path: /^\/api\/session$/, methods: ["POST"] },
  { path: /^\/api\/session\/[^/]+$/, methods: ["GET"] },
  {
    path: /^\/api\/session\/[^/]+\/(?:model|prompt|interrupt)$/,
    methods: ["POST"],
  },
  {
    path: /^\/api\/experimental\/session\/[^/]+\/instructions\/entries\/babojubot$/,
    methods: ["PUT"],
  },
];
const server = http.createServer(async (req, res) => {
  try {
    if (
      req.headers.authorization !==
      "Basic " +
        Buffer.from(
          "opencode:" + process.env.OPENCODE_SERVER_PASSWORD
        ).toString("base64")
    ) {
      res.writeHead(401).end();
      return;
    }
    if (req.url === undefined)
      throw new Error("synthetic: request without a URL");
    if (req.method === undefined)
      throw new Error("synthetic: request without a method");
    const pathname = new URL(req.url, "http://localhost").pathname;
    const route = routes.find((entry) => entry.path.test(pathname));
    if (!route) {
      res.writeHead(404).end("{}");
      return;
    }
    if (!route.methods.includes(req.method)) {
      if (catalog && route.name) await recordAsked(req.method, route.name);
      res.writeHead(405, { allow: route.methods.join(", ") }).end("{}");
      return;
    }
    const json = (data) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(data));
    };
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const input = raw ? JSON.parse(raw) : {};
    if (pathname === "/api/plugin") {
      if (catalog) await catalogAnswer(req.method, "plugin", res);
      else json(activePlugins);
      return;
    }
    if (pathname === "/api/model" && catalog) {
      await catalogAnswer(req.method, "model", res);
      return;
    }
    if (pathname === "/api/model") {
      if (activatingFile !== null) {
        await writeFile(activatingFile + ".asked", "asked\n", { flag: "a" });
        if (busyAnswers > 0) {
          busyAnswers -= 1;
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify(activating.body ?? pluginsActivatingAnswer));
          return;
        }
        if (activating.then !== undefined) {
          const then = activating.then;
          activating.then = undefined;
          const notify = () => fetch(activating.notify, { method: "POST" });
          if (then === "hold") {
            await notify();
            return;
          }
          if (then === "endless-503") {
            res.writeHead(503, { "content-type": "application/json" });
            await new Promise((resolve) =>
              res.write('{"_tag":"ServiceUnavailableError"', resolve)
            );
            await notify();
            return;
          }
          throw new Error(`synthetic: unknown answer ${then}`);
        }
      }
      // --relay면 설정의 제공자(인증 중계 주소)대로 Go 구독 모델과 Zen 무료 모델을 보인다.
      if (relayMode) {
        json({
          data: [
            ...(config.providers?.opencode
              ? [
                  {
                    id: "crouton-alpha-free",
                    providerID: "opencode",
                    name: "Free",
                    cost: [{ input: 0, output: 0 }],
                  },
                ]
              : []),
            ...(config.providers?.["opencode-go"]
              ? ["glm-5.3", "qwen3.8-flash", "gemini-4-argon"].map((id) => ({
                  id,
                  providerID: "opencode-go",
                  name: id,
                  cost: [{ input: 1, output: 1 }],
                }))
              : []),
          ],
        });
        return;
      }
      if (process.argv.includes("--slow-model"))
        await answerLate(takePoints(process.argv).points);
      if (recording) {
        json({ data: recording.models });
        return;
      }
      if (process.argv.includes("--no-free")) {
        json({
          data: [
            {
              id: "paid",
              providerID: "someone",
              name: "Paid",
              cost: [{ input: 1, output: 1 }],
            },
          ],
        });
        return;
      }
      json({
        data: [
          {
            id: "synthetic-free",
            providerID: "opencode",
            name: "Synthetic Free",
            cost: [{ input: 0, output: 0 }],
          },
        ],
      });
      return;
    }
    if (pathname === "/api/event") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        "data: " +
          JSON.stringify({ type: "server.connected", data: {} }) +
          eventEnd
      );
      if (process.argv.includes("--sse-noise"))
        res.write(": keep-alive\n\ndata: not json\n\n");
      for (const event of recording?.connected ?? [])
        res.write(
          "data: " +
            JSON.stringify(event).replaceAll("<session>", "ses_other") +
            "\n\n"
        );
      subscribers.add(res);
      res.on("close", () => subscribers.delete(res));
      return;
    }
    // 2.2.5의 `GET`/`POST /api/credential`(Credential.Entry·CreateInput). 로그인은 그 실행의 데이터 폴더에 둔다.
    if (pathname === "/api/credential") {
      const store = path.join(dataHome(), "synthetic-credentials.json");
      let stored;
      try {
        stored = JSON.parse(
          await orIfMissing(
            () => readFile(store, "utf8"),
            hasErrorCode("ENOENT"),
            "[]"
          )
        );
      } catch (error) {
        await fixtureFault(error);
      }
      if (req.method === "GET") {
        json({ data: stored });
        return;
      }
      if (req.method === "POST") {
        if (stored.some((entry) => entry.id === input.id)) {
          res.writeHead(409).end("{}");
          return;
        }
        // 데이터 폴더에 지점 설정이 있으면 로그인 저장 전에 그 지점에서 기다린다.
        try {
          const points = await optionalPointAddress(
            path.join(dataHome(), "fixture-points.json")
          );
          if (points !== undefined)
            await enterFixturePoint(points, "opencode:credential", "credential")
              .released;
        } catch (error) {
          await fixtureFault(error);
        }
        const entry = {
          id: input.id ?? "cred_" + crypto.randomUUID(),
          integrationID: input.integrationID,
          label: input.label ?? "",
          active: input.activate ?? false,
          value: input.value,
        };
        await mkdir(dataHome(), { recursive: true });
        await writeFile(store, JSON.stringify([...stored, entry]));
        json({ data: entry });
        return;
      }
    }
    if (pathname === "/api/session" && req.method === "POST") {
      if (holdSession !== null) {
        await fetch(holdSession, { method: "POST" });
        return;
      }
      if (dropSession === "before") {
        req.socket.destroy();
        return;
      }
      if (dropSession === "middle") {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"data":', (error) =>
          res.socket?.destroy(error ?? undefined)
        );
        return;
      }
      if (dropSession !== null)
        throw new Error(`synthetic: unknown drop ${dropSession}`);
      model = input.model;
      if (catalog)
        await writeFile(catalogFile + ".model", JSON.stringify(model));
      session = {
        ...recording?.session,
        id: "ses_" + crypto.randomUUID(),
        tokens: usage?.before.tokens ?? zero,
        cost: usage ? usage.before.cost : 0,
      };
      json(
        sessionAnswer === null
          ? { data: session }
          : shapedSession(sessionAnswer, session)
      );
      return;
    }
    const id = pathname.split("/")[3];
    if (id === "expired") {
      res.writeHead(404).end("{}");
      return;
    }
    if (id === "bad-format") {
      res.writeHead(400).end("{}");
      return;
    }
    // 이전 세션 읽기의 답 모양을 시험한다: 객체가 아닌 data, 다른 세션의 data, 서버 오류.
    if (id === "not-an-object" && req.method === "GET") {
      json({ data: "not a session" });
      return;
    }
    if (id === "another-session" && req.method === "GET") {
      json({ data: { id: "ses_another", tokens: zero, cost: 0 } });
      return;
    }
    if (id === "server-error") {
      res.writeHead(500).end("{}");
      return;
    }
    if (!session)
      session = { ...recording?.session, id, tokens: zero, cost: 0 };
    if (pathname.endsWith("/instructions/entries/babojubot")) {
      if (req.method !== "PUT" || typeof input.value !== "string") {
        res.writeHead(400).end();
        return;
      }
      instructions = input.value;
      res.writeHead(204).end();
      return;
    }
    if (pathname.endsWith("/prompt")) {
      if (instructions === undefined) {
        res.writeHead(409).end("{}");
        return;
      }
      json(recording?.prompt ?? { data: { id: "inbox-one" } });
      if (input.delivery === "steer") {
        await finish(input.text);
        return;
      }
      context = JSON.parse(input.text);
      emit("session.execution.started");
      if (streamEnds) {
        for (const subscriber of subscribers) subscriber.end();
        return;
      }
      if (exitAfterPrompt) {
        if (res.writableFinished) process.exit(0);
        res.on("finish", () => process.exit(0));
        return;
      }
      if (failing) {
        await writeFile(failFile + ".prompts", "prompt\n", { flag: "a" });
        if (failing.foreign)
          write({
            type: "session.execution.failed",
            data: {
              sessionID: "ses_other",
              error: { type: "provider.auth", message: "other", status: 401 },
            },
          });
        write({
          type: "session.execution.failed",
          data: { sessionID: session.id, error: failing.error },
        });
        return;
      }
      if (relayMode) {
        const status = await callModel();
        if (status !== 200) {
          write({
            type: "session.execution.failed",
            data: {
              sessionID: session.id,
              error: { type: "provider.error", message: `status ${status}` },
            },
          });
          return;
        }
      }
      const body = context.wakeReasons[0]?.body ?? "";
      if (body === "실행 유지 연습" || body === "끼워 넣기 연습") return;
      if (body === "느린 작업")
        await answerLate(takePoints(process.argv).points);
      const noteFile = path.join(dataHome(), session.id + ".note");
      await mkdir(dataHome(), { recursive: true });
      if (body.startsWith("메모해 주세요: "))
        await writeFile(noteFile, body.slice("메모해 주세요: ".length));
      await finish(
        body === "세션 메모를 알려 주세요"
          ? await readFile(noteFile, "utf8")
          : "완료"
      );
      return;
    }
    if (pathname.endsWith("/interrupt")) {
      if (refuseInterrupt) {
        res.writeHead(500).end("{}");
        return;
      }
      json({ interrupted: true });
      emit("session.execution.interrupted");
      return;
    }
    if (pathname.endsWith("/model")) {
      model = input.model;
      if (catalog)
        await writeFile(catalogFile + ".model", JSON.stringify(model));
      res.writeHead(204).end();
      return;
    }
    // 실행이 끝난 뒤 그 세션을 다시 읽는 요청(사용량 누계).
    if (rereadAnswer !== null && req.method === "GET" && id === session.id) {
      json(shapedSession(rereadAnswer, session));
      return;
    }
    json({ data: session });
  } catch (error) {
    console.error("[opencode-simulator] the request failed", error);
    res.writeHead(500).end("{}");
  }
});
// --startup-race <file> reads the fixture point address; the server that claims `starting` waits at the startup point
// until the test releases it, then removes `starting`. A second server fails with "table already exists".
const startupRace = optionValue("--startup-race");
if (startupRace !== null) {
  const points = await startupPoint(startupRace);
  await mkdir(dataHome(), { recursive: true });
  const starting = path.join(dataHome(), "starting");
  try {
    await writeFile(starting, "", { flag: "wx" });
  } catch (error) {
    if (!hasErrorCode("EEXIST")(error)) throw error;
    console.error("synthetic: table already exists");
    process.exit(await afterOutput(1));
  }
  try {
    await enterFixturePoint(points, "opencode:startup", "startup").released;
  } catch (error) {
    await fixtureFault(error);
  }
  await rm(starting);
}
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("synthetic: the server has no TCP address");
  console.log(JSON.stringify({ url: "http://127.0.0.1:" + address.port }));
});
process.stdin.resume();
process.stdin.on("end", () => {
  server.closeAllConnections();
  server.close();
});
