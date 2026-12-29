import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  approvalSchema,
  attemptAll,
  eventStreamPath,
  fakeChannelMessageSchema,
  organizationDetailSchema,
  organizationListSchema,
} from "@babojubot/contracts";
import { present, answered, replyOf } from "@babojubot/contracts/testing";
import { expectStored } from "@babojubot/db/testing";
import { dualStack } from "@babojubot/process/test-support";
import { failureOf, needs, testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { readPublicOrigins } from "../src/request-source.ts";
import { ServerStartRefused } from "../src/server-start-refused.ts";
import { readStored } from "./refusals.ts";
import { requestFrom, sourcesElsewhere } from "./request-from.ts";
import {
  leadOf,
  capturingTokens,
  goal,
  idle,
  proposeScript,
  scriptedAgents,
} from "./scenarios.ts";
import { serveTest, type ServedTest } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 빌드한 화면을 담을 시험 폴더를 만들기까지. */
    REQUEST_SOURCE_DIST_FOLDER: Record<string, never>;
    /** 빌드한 화면의 파일을 폴더에 쓰기까지. */
    REQUEST_SOURCE_DIST_SETUP: Record<string, never>;
    /** Lead 실행 시도가 시험의 붙잡기(gate)에 닿기까지. */
    REQUEST_SOURCE_RUN_HELD: Record<string, never>;
  }
}

// 사용자 경로마다의 거절은 `owner-refusals.test.ts`가 본다.

const owner = testFolders({ tier: "process" });
const forbidden = { status: 403, body: { error: { code: "forbidden" } } };

async function builtDashboard() {
  const webDistDir = await owner.within(
    owner.make("babojubot-request-source-"),
    "REQUEST_SOURCE_DIST_FOLDER"
  );
  await owner.step("REQUEST_SOURCE_DIST_SETUP", async () => {
    await mkdir(path.join(webDistDir, "assets"));
    await writeFile(path.join(webDistDir, "index.html"), "<!doctype html>앱");
    await writeFile(path.join(webDistDir, "assets", "app.js"), "app");
  });
  return webDistDir;
}

const listed = async (t: ServedTest, host: string, origin?: string) => {
  const { status, text } = await requestFrom(
    owner,
    { host, origin },
    `${t.baseUrl}/api/organizations`
  );
  return replyOf(status, text);
};

it("refuses every other entry to a request from elsewhere before reading it, and stores nothing", async () => {
  const agents = scriptedAgents({ created: proposeScript });
  const capture = capturingTokens(agents.runtime);
  const t = await serveTest(owner, {
    runtime: capture.runtime,
    webDistDir: await builtDashboard(),
  });
  const org = answered(
    await t.request("POST", "/api/organizations", { name: "가", ...goal }),
    201,
    organizationDetailSchema
  );
  await t.drain();
  const leadId = leadOf(org).id;
  const gate = owner.gate();
  agents.queue(leadId, { steps: [{ do: "hold", until: gate.wait }] }, idle);
  expect(
    (
      await t.request("POST", `/api/organizations/${org.id}/messages`, {
        body: "일",
      })
    ).status
  ).toBe(201);
  await owner.wait(gate.arrived, "REQUEST_SOURCE_RUN_HELD");
  await t.deliverNotifications();
  const message = present(
    answered(
      await t.request("GET", "/api/channels/fake/messages"),
      200,
      fakeChannelMessageSchema.array()
    ).find(({ kind }) => kind === "approval_request"),
    "the approval request sent out"
  );
  const reply = {
    method: "POST",
    path: `/api/channels/fake/messages/${message.id}/reply`,
    body: { decision: "approve" },
  };
  const authorization = `Bearer ${capture.tokenOf(leadId)}`;
  const upgrade = {
    connection: "Upgrade",
    upgrade: "websocket",
    "sec-websocket-version": "13",
    "sec-websocket-key": Buffer.alloc(16).toString("base64"),
  };
  const entries: {
    method?: string;
    path: string;
    body?: unknown;
    headers?: Record<string, string>;
  }[] = [
    { path: "/api/channels/fake/messages" },
    reply,
    {
      method: "POST",
      path: "/api/tools/messages",
      body: { body: "답" },
      headers: { authorization },
    },
    {
      method: "POST",
      path: "/api/tools/mcp",
      body: { jsonrpc: "2.0", id: 1, method: "ping" },
      headers: { authorization },
    },
    { path: "/api/nothing" },
    { path: "/API/organizations" },
    { method: "OPTIONS", path: "/api/organizations" },
    { method: "POST", path: "/api/organizations", body: "{" },
  ];
  const screens = ["/", "/index.html", "/assets/app.js", "/orgs/a/dashboard"];
  const upgrades = [eventStreamPath, "/api/nothing", "/"];

  await attemptAll(
    sourcesElsewhere(t.baseUrl).map(({ from, source }) => async () => {
      const before = await readStored(owner, t);
      for (const { path: route, ...request } of entries) {
        const refused = await requestFrom(
          owner,
          source,
          t.baseUrl + route,
          request
        );
        expect([route, from, replyOf(refused.status, refused.text)]).toEqual([
          route,
          from,
          forbidden,
        ]);
      }
      for (const screen of screens) {
        const refused = await requestFrom(owner, source, t.baseUrl + screen);
        expect([screen, from, refused.status]).toEqual([screen, from, 403]);
        expect(refused.text).toContain("BABOJUBOT_PUBLIC_ORIGINS");
      }
      for (const route of upgrades)
        expect([
          route,
          from,
          await requestFrom(owner, source, t.baseUrl + route, {
            headers: upgrade,
          }),
        ]).toEqual([route, from, { status: 403, text: "" }]);
      expectStored(from, before, await readStored(owner, t));
    }),
    "다른 곳에서 온 요청의 거부가 다르다"
  );

  // 같은 요청이 이 서버의 화면에서 오면 받는다.
  const { host, origin } = new URL(t.baseUrl);
  const { status, text } = await requestFrom(
    owner,
    { host, origin },
    t.baseUrl + reply.path,
    reply
  );
  expect(answered(replyOf(status, text), 200, approvalSchema).status).toBe(
    "approved"
  );
  gate.open();
  await t.drain();
});

it("serves this computer's names at any port, as an SSH forward or a development proxy sends them", async () => {
  const t = await serveTest(owner, { webDistDir: await builtDashboard() });
  for (const host of [
    "localhost",
    "localhost:5173",
    "127.0.0.1:2222",
    "[::1]:3100",
  ]) {
    const origin = `http://${host}`;
    expect([host, await listed(t, host)]).toEqual([
      host,
      { status: 200, body: [] },
    ]);
    expect([host, await listed(t, host, origin)]).toEqual([
      host,
      { status: 200, body: [] },
    ]);
    expect([
      host,
      await requestFrom(owner, { host }, `${t.baseUrl}/orgs/a/dashboard`),
    ]).toEqual([host, { status: 200, text: "<!doctype html>앱" }]);
    await t.subscribe({ kind: "all" }, { host, origin });
    expect([host, await listed(t, host, `https://${host}`)]).toEqual([
      host,
      forbidden,
    ]);
  }
});

const bothStacks = needs(dualStack());

for (const { listening, at, options } of [
  { listening: "0.0.0.0", at: "127.0.0.1", options: {} },
  { listening: "::", at: "[::1]", options: bothStacks },
  { listening: "::ffff:127.0.0.1", at: "127.0.0.1", options: bothStacks },
])
  it(`gives runs ${at} when listening on ${listening}`, options, async () => {
    const agents = scriptedAgents({ created: proposeScript });
    const toolsAt: string[] = [];
    const t = await serveTest(owner, {
      host: listening,
      runtime: {
        ...agents.runtime,
        execute(request, control) {
          toolsAt.push(request.access.toolsBaseUrl);
          return agents.runtime.execute(request, control);
        },
      },
    });
    const { port } = new URL(t.baseUrl);
    expect(t.baseUrl).toBe(`http://${at}:${port}`);
    const org = answered(
      await t.request("POST", "/api/organizations", { name: "가", ...goal }),
      201,
      organizationDetailSchema
    );
    await t.drain();
    expect(toolsAt).toEqual([`http://${at}:${port}`]);
    expect(
      answered(
        await t.request("GET", `/api/organizations/${org.id}`),
        200,
        organizationDetailSchema
      ).stage
    ).toBe("awaiting_approval");
    expect(await listed(t, `0.0.0.0:${port}`)).toEqual(forbidden);
  });

for (const { listening, options } of [
  { listening: "0.0.0.0", options: {} },
  { listening: "::", options: bothStacks },
])
  describe(`listening on ${listening}`, options, () => {
    it(
      "accepts only the address that received the connection",
      needs("loopback-range"),
      async () => {
        const t = await serveTest(owner, { host: listening });
        const { port } = new URL(t.baseUrl);
        const url = `http://127.0.0.2:${port}`;
        const statusOf = async (host: string, origin?: string) =>
          (
            await requestFrom(
              owner,
              { host, origin },
              `${url}/api/organizations`
            )
          ).status;
        expect(await statusOf(`127.0.0.2:${port}`)).toBe(200);
        expect(await statusOf(`127.0.0.2:${port}`, url)).toBe(200);
        expect(await statusOf("127.0.0.2:1")).toBe(403);
        expect(await statusOf(`127.0.0.3:${port}`)).toBe(403);
      }
    );
  });

it("serves the origins it was given, each only to its own pages", async () => {
  const t = await serveTest(owner, {
    publicOrigins: readPublicOrigins(
      "https://research.example, http://lab.example:8080"
    ),
  });
  const statusOf = async (host: string, origin?: string) =>
    (await listed(t, host, origin)).status;
  expect(
    answered(
      await listed(t, "research.example", "https://research.example"),
      200,
      organizationListSchema
    )
  ).toEqual([]);
  expect(await statusOf("research.example")).toBe(200);
  expect(await statusOf("lab.example:8080", "http://lab.example:8080")).toBe(
    200
  );
  await t.subscribe(
    { kind: "all" },
    { host: "research.example", origin: "https://research.example" }
  );
  for (const [host, origin] of [
    ["research.example", "http://research.example"],
    ["research.example", "http://lab.example:8080"],
    ["research.example:8443", undefined],
    ["lab.example", undefined],
    ["outside.research.example", undefined],
    [new URL(t.baseUrl).host, "https://research.example"],
  ] as const)
    expect([host, origin, await statusOf(host, origin)]).toEqual([
      host,
      origin,
      403,
    ]);
});

it("reads a list of exact origins", () => {
  expect(readPublicOrigins(undefined)).toEqual([]);
  expect(readPublicOrigins("")).toEqual([]);
  expect(readPublicOrigins(" ")).toEqual([]);
  expect(
    readPublicOrigins("https://research.example,http://[fd00::1]:8080")
  ).toEqual([
    { origin: "https://research.example", host: "research.example" },
    { origin: "http://[fd00::1]:8080", host: "[fd00::1]:8080" },
  ]);
});

it.each([
  "research.example",
  "https://research.example/",
  "https://research.example/app",
  "https://research.example?a=1",
  "https://research.example:443",
  "https://*.research.example",
  "https://*",
  "https://owner@research.example",
  "https://research.example:99999",
  "ws://research.example",
  "file:///srv",
  "null",
  "*",
])("refuses %s as an origin", (value) => {
  expect(() => readPublicOrigins(`https://lab.example,${value}`)).toThrow(
    failureOf(ServerStartRefused, {
      detail: { code: "PUBLIC_ORIGIN_INVALID", position: 2 },
    })
  );
});

it.each([
  { where: "front", value: ",https://research.example", position: 1 },
  {
    where: "middle",
    value: "https://research.example, ,https://lab.example",
    position: 2,
  },
  { where: "end", value: "https://research.example,", position: 2 },
  { where: "only separator", value: ",", position: 1 },
])("refuses an empty entry ($where)", ({ value, position }) => {
  expect(() => readPublicOrigins(value)).toThrow(
    failureOf(ServerStartRefused, {
      detail: { code: "PUBLIC_ORIGIN_INVALID", position },
    })
  );
});
