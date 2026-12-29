import { listeningAddress } from "@babojubot/process";
import { present } from "@babojubot/contracts/testing";
import http from "node:http";
import { testFolders } from "@babojubot/process/testing";
import { assert, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { organizationKeysPluginSource } from "./opencode-keys-plugin.ts";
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

type CallContext = {
  sessionID: string;
  messageID: string;
  id: string | undefined;
  agent: string;
  signal: AbortSignal;
};
type Execute = (
  input: Record<string, unknown>,
  context: CallContext
) => Promise<unknown>;
type Tool = {
  id: string;
  name: string;
  options: { namespace?: string };
  /** OpenCode가 스스로 실행하는 도구는 `native`다. */
  execute?: Execute | "native";
};
type Editor = {
  list: () => Tool[];
  update: (id: string, change: (draft: Tool) => void) => void;
};
/** 제품이 써 넣는 plugin이 내보내는 것. */
type Plugin = {
  default: { setup: (ctx: unknown) => Promise<(() => void) | undefined> };
};

const toolCallSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  method: z.literal("tools/call"),
  params: z.object({
    name: z.string(),
    arguments: z.record(z.string(), z.unknown()),
    _meta: z.record(z.string(), z.unknown()),
  }),
});
/** 권한 확인이 받는 요청에서 어느 호출인지. */
const checkedCall = z.object({ source: z.object({ id: z.string() }) });
type ToolCall = z.infer<typeof toolCallSchema>;
type Captured = { headers: http.IncomingHttpHeaders; body: ToolCall };
async function mcpServer(reply: (body: ToolCall) => unknown) {
  const captured: Captured[] = [];
  const handler = answering(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = toolCallSchema.parse(JSON.parse(raw));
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
    url: `http://127.0.0.1:${listeningAddress(server).port}/api/tools/mcp`,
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
  const plugin: Plugin = await import(
    `data:text/javascript;charset=utf-8,${encodeURIComponent(organizationKeysPluginSource)}`
  );
  const tools = new Map<string, Tool>([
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
  const transforms: ((editor: Editor) => void)[] = [];
  const editor: Editor = {
    list: () => [...tools.values()],
    update: (id, change) => {
      change(present(tools.get(id), `the tool ${id} the plugin updates`));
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
      transform: async (fn: (editor: Editor) => void) => {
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
      () => plugin.default.setup(ctx),
      async (cleanup) => cleanup?.(),
      "the organization keys plugin"
    ),
    "OPENCODE_KEYS_PLUGIN_SETUP"
  );
  const send = tools.get("organization_send_message")?.execute;
  assert(typeof send === "function");
  return { tools, permissions, send };
}

const context = (id: string, messageID = "msg-1"): CallContext => ({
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
    const { tools, permissions, send } = await loadPlugin(server.url, () => {
      if (++checks === 3) allChecking.fire();
      return held.wait(new AbortController().signal);
    });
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
    // `oc1:`과 [세션, 메시지, 호출] JSON의 SHA-256. 제품 함수로 셈하지 않고 적어, 신원 하나를 빠뜨린 키를 가린다.
    expect(keys).toEqual([
      "oc1:ebdbb3a1c5fdd3e3ad780a175fcc3a3fb0af5a2fdf540ccec83f9ec1e2f8b23b",
      "oc1:8f60424afdebab9799af9776748f4452c49dc1d8e815e30dbf1a8e11cdf00930",
      "oc1:b481117a05ed45c30d1894c895b0fdc575b39b073a99cc824928a7c10b454376",
    ]);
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
    expect(tools.get("bash")?.execute).toBe("native");
  });

  it("does not send a call the permission check refuses", async () => {
    const server = await mcpServer(() => ({
      content: [{ type: "text", text: "{}" }],
    }));
    const refusal = new Error("permission refused");
    const { send } = await loadPlugin(server.url, async (request) => {
      if (checkedCall.parse(request).source.id === "refused") throw refusal;
    });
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
    ).toEqual([
      "oc1:9ae93c61522c32767efefc567d29f1b6c35d2786e2360bd1c492c846169e3f36",
    ]);
  });

  it("refuses to send without a call identity and turns an error result into a tool error", async () => {
    const server = await mcpServer(() => ({
      isError: true,
      content: [{ type: "text", text: '{"error":{"code":"stage_closed"}}' }],
      structuredContent: { error: { code: "stage_closed" } },
    }));
    const { send } = await loadPlugin(server.url);
    const missingIdentity = await folders.rejection(
      folders.acquire(
        () => send({ body: "x" }, { ...context("call_a"), id: undefined }),
        "ends by itself",
        "an organization tool call without an identity"
      ),
      "OPENCODE_KEYS_SEND"
    );
    expect(missingIdentity).toMatchObject({
      name: "CallIdentityMissing",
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
