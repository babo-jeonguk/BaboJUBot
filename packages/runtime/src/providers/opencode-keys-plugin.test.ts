import http from "node:http";
import type { AddressInfo } from "node:net";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it, vi } from "vitest";
import {
  CallIdentityMissing,
  organizationKeysPluginSource,
} from "./opencode-keys-plugin.ts";
import { answering } from "../testing.ts";
import { acquireListener, awaitedLater } from "@babojubot/process/test-cleanup";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 조직 도구 키 plugin을 준비하기까지. */
    OPENCODE_KEYS_PLUGIN_SETUP: Record<string, never>;
    /** 세 조직 도구 호출이 권한 확인에 닿기까지. */
    OPENCODE_KEYS_CHECKED: Record<string, never>;
    /** 맡긴 조직 도구 호출이 답하기까지. */
    OPENCODE_KEYS_SEND: Record<string, never>;
  }
}

const folders = testFolders({ tier: "quick" });

// 제품이 OpenCode 설정 폴더에 써 넣는 plugin을 OpenCode 없이 그 공개 API 모양(ctx.tool.transform·editor.update)의 가짜로 돌린다.
// 실제 OpenCode 2.2.6에서의 동작은 apps/server/test/opencode-real-cli.test.ts가 본다.

type Captured = { headers: http.IncomingHttpHeaders; body: any };
async function mcpServer(reply: (body: any) => unknown) {
  const captured: Captured[] = [];
  const handler = answering(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (
      body?.jsonrpc !== "2.0" ||
      body.method !== "tools/call" ||
      (typeof body.id !== "string" && typeof body.id !== "number") ||
      typeof body.params !== "object" ||
      body.params === null ||
      typeof body.params.name !== "string" ||
      typeof body.params.arguments !== "object" ||
      body.params.arguments === null
    )
      throw new Error("the fake MCP server got an unexpected request");
    captured.push({ headers: req.headers, body });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({ jsonrpc: "2.0", id: body.id, result: reply(body) })
    );
  });
  const server = await acquireListener(
    folders,
    () => http.createServer(handler),
    { port: 0, host: "127.0.0.1" },
    "the mock MCP server"
  );
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/tools/mcp`,
    captured,
  };
}

async function loadPlugin(
  url: string,
  check: (request: unknown) => Promise<void> = async () => {}
) {
  // plugin은 OpenCode가 넘긴 설정을 환경 변수에서 읽는다.
  folders.own(async () => {
    vi.unstubAllEnvs();
  }, "restoring the stubbed variables");
  vi.stubEnv(
    "OPENCODE_CONFIG_CONTENT",
    JSON.stringify({
      mcp: {
        servers: {
          organization: {
            url,
            headers: {
              Authorization: "Bearer token-1",
              "babojubot-call-key": "required",
            },
          },
        },
      },
    })
  );
  const module = await import(
    `data:text/javascript;charset=utf-8,${encodeURIComponent(organizationKeysPluginSource)}`
  );
  const tools = new Map<string, any>([
    [
      "organization_send_message",
      {
        id: "organization_send_message",
        name: "send_message",
        options: { namespace: "organization" },
      },
    ],
    [
      "organization_get_run_context",
      {
        id: "organization_get_run_context",
        name: "get_run_context",
        options: { namespace: "organization" },
      },
    ],
    ["bash", { id: "bash", name: "bash", options: {}, execute: "native" }],
  ]);
  const permissions: unknown[] = [];
  const transforms: ((editor: unknown) => void)[] = [];
  const editor = {
    list: () => [...tools.values()],
    update: (id: string, fn: (draft: any) => void) => {
      const tool = tools.get(id);
      if (!tool) throw new Error(`the plugin updated an unknown tool: ${id}`);
      fn(tool);
    },
  };
  const ctx = {
    permission: {
      assert: (request: unknown) => {
        permissions.push(request);
        return check(request);
      },
    },
    tool: {
      transform: async (fn: (editor: unknown) => void) => {
        transforms.push(fn);
        fn(editor);
        return { dispose: async () => {} };
      },
      list: async () => [...tools.values()],
    },
    event: { subscribe: async function* () {} },
  };
  await folders.within(
    folders.acquire(
      () => module.default.setup(ctx),
      (cleanup: (() => void) | undefined) => Promise.resolve(cleanup?.()),
      "the organization keys plugin"
    ),
    "OPENCODE_KEYS_PLUGIN_SETUP"
  );
  return { tools, permissions, callKey: module.callKey };
}

const context = (id: string, messageID = "msg-1") => ({
  sessionID: "ses-1",
  messageID,
  id,
  agent: "build",
  signal: new AbortController().signal,
});

describe("OpenCode organization call key plugin", () => {
  it("sends each organization tool call with its own key in params._meta and the input untouched, after the permission check", async () => {
    const server = await mcpServer((body) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({ id: body.params.arguments.body }),
        },
      ],
      structuredContent: { id: body.params.arguments.body },
    }));
    const held = folders.gate();
    const allChecking = folders.signal();
    let checks = 0;
    const { tools, permissions, callKey } = await loadPlugin(server.url, () => {
      if (++checks === 3) allChecking.fire();
      return held.wait(new AbortController().signal);
    });
    const send = tools.get("organization_send_message")!.execute;
    const calls = [
      context("call_a"),
      context("call_b"),
      context("call_a", "msg-2"),
    ];
    const sending = awaitedLater(
      Promise.all(
        calls.map((call) =>
          folders.step("OPENCODE_KEYS_SEND", () =>
            send({ body: "같은 내용" }, call)
          )
        )
      )
    );
    await folders.wait(allChecking.arrived, "OPENCODE_KEYS_CHECKED");
    expect(server.captured).toEqual([]);
    held.open();
    const [a, b, c] = await sending;
    expect(a).toEqual({
      output: { id: "같은 내용" },
      content: [{ type: "text", text: '{"id":"같은 내용"}' }],
    });
    expect([b, c]).toEqual([a, a]);
    const keys = server.captured.map(
      (x) => x.body.params._meta["idempotency-key"]
    );
    expect(new Set(keys).size).toBe(3);
    expect(keys[0]).toBe(callKey(context("call_a")));
    for (const { headers, body } of server.captured) {
      expect(body.method).toBe("tools/call");
      expect(body.params.name).toBe("send_message");
      expect(body.params.arguments).toEqual({ body: "같은 내용" });
      expect(body.params._meta["ai.opencode/sessionID"]).toBe("ses-1");
      expect(headers.authorization).toBe("Bearer token-1");
      expect(headers["babojubot-call-key"]).toBe("required");
    }
    expect(permissions).toEqual(
      calls.map(({ messageID, id }) => ({
        sessionID: "ses-1",
        agent: "build",
        action: "organization_send_message",
        resources: ["*"],
        save: ["*"],
        metadata: { input: { body: "같은 내용" } },
        source: { type: "tool", messageID, id },
      }))
    );
    expect(tools.get("bash")!.execute).toBe("native");
  });

  it("does not send a call the permission check refuses", async () => {
    const server = await mcpServer(() => ({
      content: [{ type: "text", text: "{}" }],
    }));
    const refusal = new Error("permission refused");
    const { tools, callKey } = await loadPlugin(server.url, async (request) => {
      if ((request as { source: { id: string } }).source.id === "refused")
        throw refusal;
    });
    const send = tools.get("organization_send_message")!.execute;
    const refused = await folders.rejection(
      folders.acquire(
        () => send({ body: "x" }, context("refused")),
        "ends by itself",
        "a refused organization tool call"
      ),
      "OPENCODE_KEYS_SEND"
    );
    expect(refused).toBe(refusal);
    expect(server.captured).toEqual([]);
    // 거부 뒤에 보낸 호출이 끝난 것을 순서 신호로 삼아, 서버가 받은 것이 그 호출 하나뿐인지 본다.
    await folders.step("OPENCODE_KEYS_SEND", () =>
      send({ body: "y" }, context("allowed"))
    );
    expect(
      server.captured.map((x) => x.body.params._meta["idempotency-key"])
    ).toEqual([callKey(context("allowed"))]);
  });

  it("refuses to send without a call identity and turns an error result into a tool error", async () => {
    const server = await mcpServer(() => ({
      isError: true,
      content: [{ type: "text", text: '{"error":{"code":"stage_closed"}}' }],
      structuredContent: { error: { code: "stage_closed" } },
    }));
    const { tools } = await loadPlugin(server.url);
    const send = tools.get("organization_send_message")!.execute;
    const missingIdentity = await folders.rejection(
      folders.acquire(
        () => send({ body: "x" }, { ...context("call_a"), id: undefined }),
        "ends by itself",
        "an organization tool call without an identity"
      ),
      "OPENCODE_KEYS_SEND"
    );
    expect(missingIdentity).toMatchObject({
      name: CallIdentityMissing.name,
      code: "NO_CALL_IDENTITY",
    });
    expect(server.captured).toHaveLength(0);
    const failedResult = await folders.rejection(
      folders.acquire(
        () => send({ body: "x" }, context("call_a")),
        "ends by itself",
        "an organization tool call with a failed result"
      ),
      "OPENCODE_KEYS_SEND"
    );
    expect(() => {
      throw failedResult;
    }).toThrow('{"error":{"code":"stage_closed"}}');
  });
});
