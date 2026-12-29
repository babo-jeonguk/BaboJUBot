import type { ToolDispatch } from "./tools.ts";
import type express from "express";
import { z } from "zod";
import {
  invariantBroken,
  isRecord,
  orgToolNameSchema,
  orgTools,
  idempotencyKeyHeader,
  callKeyRequiredHeader,
  isOrgToolRead,
  type OrgToolName,
} from "@babojubot/contracts";

const refuse = (
  res: express.Response,
  id: string | number | null,
  code: number,
  message: string
) => res.json({ jsonrpc: "2.0", id, error: { code, message } });

/** 부모 router의 인증이 확인한 호출자를 그 요청에 묶어 두고, 뒤의 route가 꺼내 쓴다. */
export function requestCallers<Caller extends object>() {
  const callers = new WeakMap<express.Request, Caller>();
  return {
    admit: (req: express.Request, caller: Caller) => {
      callers.set(req, caller);
    },
    of: (req: express.Request): Caller =>
      callers.get(req) ??
      invariantBroken("a tool route ran before authentication"),
  };
}

/** Stateless Streamable HTTP (2025-03-26/2025-06-18/2025-11-25). Authentication is the parent router's responsibility. */
export function mcpRoutes<Caller>(
  router: express.Router,
  callerOf: (req: express.Request) => Caller,
  dispatch: ToolDispatch<Caller>,
  available: (caller: Caller) => Promise<OrgToolName[]>
) {
  router.all("/mcp", async (req, res) => {
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      res.sendStatus(405);
      return;
    }
    const message = z
      .object({
        jsonrpc: z.literal("2.0"),
        id: z.union([z.string(), z.number()]).optional(),
        method: z.string(),
        params: z.record(z.string(), z.unknown()).optional(),
      })
      .safeParse(req.body);
    if (!message.success) {
      refuse(res, null, -32600, "Invalid Request");
      return;
    }
    const { id, method, params = {} } = message.data;
    if (id === undefined) {
      res.status(202).end();
      return;
    }
    const reply = (result: unknown) => res.json({ jsonrpc: "2.0", id, result });
    const revisions = ["2025-03-26", "2025-06-18", "2025-11-25"];
    const revision = req.headers["mcp-protocol-version"];
    if (revision && !revisions.includes(String(revision))) {
      res.status(400);
      refuse(res, id, -32600, "Unsupported protocol version");
      return;
    }
    if (method === "initialize") {
      reply({
        protocolVersion: revisions.includes(String(params.protocolVersion))
          ? params.protocolVersion
          : "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "babojubot", version: "0.0.0" },
      });
      return;
    }
    if (method === "ping") {
      reply({});
      return;
    }
    if (method === "tools/list") {
      reply({
        tools: (await available(callerOf(req))).map((listed) => ({
          name: listed,
          description: orgTools[listed].description,
          inputSchema: z.toJSONSchema(orgTools[listed].input),
        })),
      });
      return;
    }
    if (method !== "tools/call") {
      refuse(res, id, -32601, "Method not found");
      return;
    }
    const tool = orgToolNameSchema.safeParse(params.name);
    if (!tool.success) {
      refuse(res, id, -32602, "Unknown tool");
      return;
    }
    const name = tool.data;
    const args = params.arguments ?? {};
    if (!isRecord(args)) {
      refuse(res, id, -32602, "Invalid arguments");
      return;
    }
    // Reconstruct the existing HTTP wire representation, preserving field order and omitted defaults for stored receipts.
    const pathParams: Record<string, unknown> = { __proto__: null };
    const body: Record<string, unknown> = { __proto__: null };
    const names: readonly string[] = orgTools[name].params;
    for (const key of names)
      if (Object.hasOwn(args, key)) pathParams[key] = args[key];
    for (const key of Object.keys(args))
      if (!names.includes(key)) body[key] = args[key];
    let operationKey: unknown = req.headers[idempotencyKeyHeader];
    const meta = params._meta;
    if (isRecord(meta) && Object.hasOwn(meta, idempotencyKeyHeader)) {
      const key = meta[idempotencyKeyHeader];
      if (
        typeof key !== "string" ||
        (req.headers[idempotencyKeyHeader] &&
          req.headers[idempotencyKeyHeader] !== key)
      ) {
        refuse(res, id, -32602, "Invalid idempotency key");
        return;
      }
      operationKey = key;
    }
    // 호출마다 키를 넣겠다고 한 연결은 키 없는 쓰기를 받지 않는다. 키를 넣는 장치가 빠졌으면 효과 없이 도구 오류로 드러난다.
    if (
      req.headers[callKeyRequiredHeader] === "required" &&
      operationKey === undefined &&
      !isOrgToolRead(name)
    ) {
      const refusal = {
        error: {
          code: "invalid_input",
          message:
            "This connection must send an idempotency key with every write tool call; the call was not performed.",
        },
      };
      reply({
        isError: true,
        content: [{ type: "text", text: JSON.stringify(refusal) }],
        structuredContent: refusal,
      });
      return;
    }
    const { status, value } = await dispatch(name, callerOf(req), {
      params: pathParams,
      body,
      query: body,
      key: operationKey,
    });
    reply({
      isError: status >= 400,
      content: [{ type: "text", text: JSON.stringify(value) }],
      structuredContent: isRecord(value) ? value : { value },
    });
  });
}
