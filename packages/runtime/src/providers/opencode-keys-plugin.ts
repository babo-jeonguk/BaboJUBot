/**
 * 바꾼 실행은 OpenCode v2.2.6 원래 MCP 실행(`core/src/tool/mcp.ts`)처럼 권한 확인·12시간 시한·결과 모양을 지킨다.
 * transform은 등록 순서대로 다시 적용되므로, 나중에 등록된 MCP 도구를 보지 못했으면 다시 등록해 뒤로 보낸다.
 * 제품이 실행 시도마다 `plugins/`에 써 넣는 글이며 Bun이 그대로 읽는 ESM JavaScript다.
 */
export class CallIdentityMissing extends Error {
  override readonly name = "CallIdentityMissing";
  readonly code = "NO_CALL_IDENTITY";
  constructor() {
    super(
      "BaboJUBot organization tool call has no call identity; it was not sent"
    );
  }
}

export const organizationKeysPluginSource = String.raw`// BaboJUBot이 실행 시도마다 써 넣는 파일이다. 고치지 않는다.
import { createHash } from "node:crypto";

const server = "organization";
/** OpenCode 원래 MCP 실행의 기본 시한(설정 timeout.execution이 없을 때 12시간). */
const executionTimeoutMs = 12 * 60 * 60 * 1000;
const keyField = "idempotency-key";

/** 호출 신원으로 만든 같은 호출 키. 신원이 하나라도 없으면 던진다. */
class CallIdentityMissing extends Error {
  constructor() {
    super("BaboJUBot organization tool call has no call identity; it was not sent");
    this.name = "CallIdentityMissing";
    this.code = "NO_CALL_IDENTITY";
  }
}

export function callKey(context) {
  const parts = [context?.sessionID, context?.messageID, context?.id];
  if (!parts.every((part) => typeof part === "string" && part.length > 0))
    throw new CallIdentityMissing();
  return "oc1:" + createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** 제품이 준 설정의 조직 도구 MCP 서버(주소·header). */
function organizationServer() {
  try {
    return JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || "{}")?.mcp?.servers?.[server];
  } catch {
    return undefined;
  }
}

/** 조직 도구 하나를 그 MCP 서버에 직접 부른다. */
async function callTool(target, name, input, context, key) {
  let response;
  try {
    response = await fetch(target.url, {
      method: "POST",
      headers: {
        ...(target.headers ?? {}),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: input ?? {},
          _meta: { "ai.opencode/sessionID": context.sessionID, [keyField]: key },
        },
      }),
      signal: AbortSignal.any([context.signal, AbortSignal.timeout(executionTimeoutMs)]),
    });
  } catch (error) {
    throw new Error('MCP tool "' + name + '" on server "' + server + '" failed: ' + (error?.message ?? String(error)));
  }
  if (!response.ok)
    throw new Error('MCP tool "' + name + '" on server "' + server + '" failed: HTTP ' + response.status);
  const message = await response.json();
  if (message.error)
    throw new Error('MCP tool "' + name + '" on server "' + server + '" failed: ' + message.error.message);
  const result = message.result ?? {};
  const texts = (result.content ?? []).flatMap((part) => (part?.type === "text" ? [part.text] : []));
  if (result.isError === true) throw new Error(texts.join("\n").trim() || "MCP tool returned an error");
  const text = texts.join("\n");
  const output = result.structuredContent !== undefined ? result.structuredContent : text === "" ? null : text;
  return { output, ...(texts.length ? { content: texts.map((t) => ({ type: "text", text: t })) } : {}) };
}

export default {
  id: "babojubot.organization-keys",
  async setup(ctx) {
    const target = organizationServer();
    if (!target?.url) return;
    let applied = false;
    const transform = (editor) => {
      applied = false;
      for (const tool of editor.list()) {
        if (tool.options?.namespace !== server) continue;
        const id = tool.id;
        const name = tool.name;
        editor.update(id, (draft) => {
          draft.execute = async (input, context) => {
            const key = callKey(context);
            await ctx.permission.assert({
              sessionID: context.sessionID,
              agent: context.agent,
              action: id,
              resources: ["*"],
              save: ["*"],
              metadata: { input: input ?? {} },
              source: { type: "tool", messageID: context.messageID, id: context.id },
            });
            return callTool(target, name, input, context, key);
          };
        });
        applied = true;
      }
    };
    let registration = await ctx.tool.transform(transform);
    // MCP 도구가 이 transform보다 나중에 등록됐으면 이 transform은 그 도구를 보지 못한다. 보일 때까지 확인해 다시 등록한다.
    const ensure = async () => {
      const tools = await ctx.tool.list();
      if (applied || !tools.some((tool) => tool.options?.namespace === server)) return applied;
      await registration.dispose?.();
      registration = await ctx.tool.transform(transform);
      await ctx.tool.list();
      return applied;
    };
    const stop = new AbortController();
    /** 원래 오류의 사실(code·name)을 그대로 적는다. 이름 붙이기는 하지 않는다. 문구에는 모델 출력·키가 섞일 수 있어 담지 않는다. */
    const facts = (error) => JSON.stringify({ code: error?.code, name: error?.name });
    void (async () => {
      let last;
      for (let attempt = 0; attempt < 600 && !stop.signal.aborted; attempt++) {
        try {
          if (await ensure()) return;
        } catch (error) {
          // 다음 확인에서 다시 본다. 끝까지 적용하지 못하면 마지막 실패를 남긴다.
          last = error;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (!stop.signal.aborted)
        console.error("[babojubot] organization tool keys were not applied" + (last === undefined ? "" : " (" + facts(last) + ")"));
    })();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ types: ["mcp.tools.changed"], signal: stop.signal })) {
          if (event?.data?.server !== server) continue;
          await new Promise((resolve) => setTimeout(resolve, 300));
          await ensure().catch((error) => console.error("[babojubot] organization tool keys could not be applied again (" + facts(error) + ")"));
        }
      } catch (error) {
        // 목록 바뀜 알림을 받지 못하는 판이면 처음 확인만 한다. 멈추며 끝난 것은 답이다.
        if (!stop.signal.aborted)
          console.error("[babojubot] tool change events are not available; only the first check applies (" + facts(error) + ")");
      }
    })();
    return () => stop.abort();
  },
};
`;
