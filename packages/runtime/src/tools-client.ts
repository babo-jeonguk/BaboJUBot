import {
  idempotencyKeyHeader,
  isOrgToolRead,
  orIfUnreadable,
  orgToolErrorSchema,
  orgTools,
  orgToolsBasePath,
  splitOrgToolInput,
  type ConversationMessage,
  type OrgToolInput,
  type OrgToolName,
  type OrgToolOutput,
  type RunContextResponse,
} from "@babojubot/contracts";

/** 메시지에 토큰을 담지 않는다. */
export class OrgToolError extends Error {
  override readonly name = "OrgToolError";
  readonly status: number;
  readonly code: string | undefined;
  constructor(tool: OrgToolName, status: number, code: string | undefined) {
    super(`조직 도구 ${tool} 거부: HTTP ${status}${code ? ` ${code}` : ""}`);
    this.status = status;
    this.code = code;
  }
}

export type OrgToolClient = {
  call<T extends OrgToolName>(
    tool: T,
    input?: OrgToolInput<T>,
    options?: { idempotencyKey?: string }
  ): Promise<OrgToolOutput<T>>;
  getRunContext(): Promise<RunContextResponse>;
  sendMessage(
    input: { body: string; conversationId?: string },
    options?: { idempotencyKey?: string }
  ): Promise<ConversationMessage>;
  getMessage(messageId: string): Promise<ConversationMessage>;
};

export function createOrgToolClient({
  baseUrl,
  token,
  signal,
  fetch = globalThis.fetch,
}: {
  baseUrl: string;
  token: string;
  signal: AbortSignal;
  fetch?: typeof globalThis.fetch;
}): OrgToolClient {
  async function call<T extends OrgToolName>(
    tool: T,
    input?: OrgToolInput<T>,
    { idempotencyKey }: { idempotencyKey?: string } = {}
  ): Promise<OrgToolOutput<T>> {
    const { method, output } = orgTools[tool];
    const { path, rest } = splitOrgToolInput(tool, input ?? {});
    const post = !isOrgToolRead(tool);
    const url = new URL(orgToolsBasePath + path, baseUrl);
    if (!post)
      for (const [key, value] of Object.entries(rest))
        url.searchParams.set(key, String(value));
    const res = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(post ? { "content-type": "application/json" } : {}),
        ...(idempotencyKey ? { [idempotencyKeyHeader]: idempotencyKey } : {}),
      },
      body: post ? JSON.stringify(rest) : undefined,
      signal,
    });
    // 본문을 받다 끊긴 것은 응답의 거절이 아니므로 그대로 드러낸다. 받은 본문의 해석만 부정 결과로 본다.
    const text = await res.text();
    const json: unknown = orIfUnreadable(
      (): unknown => JSON.parse(text),
      undefined
    );
    if (!res.ok) {
      const refusal = orgToolErrorSchema.safeParse(json);
      throw new OrgToolError(
        tool,
        res.status,
        refusal.success ? refusal.data.error.code : undefined
      );
    }
    return output.parse(json) as OrgToolOutput<T>;
  }
  return {
    call,
    getRunContext: () => call("get_run_context"),
    sendMessage: (input, options) => call("send_message", input, options),
    getMessage: (messageId) => call("get_message", { messageId }),
  };
}
