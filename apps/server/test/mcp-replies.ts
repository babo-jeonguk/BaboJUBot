import { z } from "zod";

// 시험이 MCP(JSON-RPC)의 답에서 읽는 모양.

const replySchema = <S extends z.ZodType>(result: S) =>
  z.strictObject({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.string(), z.number()]),
    result,
  });

export const initializeReplySchema = replySchema(
  z.strictObject({
    protocolVersion: z.string(),
    capabilities: z.strictObject({ tools: z.strictObject({}) }),
    serverInfo: z.strictObject({ name: z.string(), version: z.string() }),
  })
);

export const toolListReplySchema = replySchema(
  z.strictObject({
    tools: z.array(
      z.strictObject({
        name: z.string(),
        description: z.string(),
        inputSchema: z.looseObject({
          properties: z.record(z.string(), z.unknown()),
        }),
      })
    ),
  })
);

const calledSchema = <S extends z.ZodType>(
  isError: boolean,
  structuredContent: S
) =>
  replySchema(
    z.strictObject({
      isError: z.literal(isError),
      content: z.tuple([
        z.strictObject({ type: z.literal("text"), text: z.string() }),
      ]),
      structuredContent,
    })
  );

/** 도구가 성공했다. `output`은 그 도구의 계약(`orgTools`의 `output`)이다. */
export const toolReplySchema = <S extends z.ZodType>(output: S) =>
  calledSchema(false, output);

/** 도구가 거절했다. 거절마다 덧붙는 칸이 달라 code 밖의 칸은 그대로 둔다. */
export const toolRefusalReplySchema = calledSchema(
  true,
  z.looseObject({ error: z.looseObject({ code: z.string() }) })
);
