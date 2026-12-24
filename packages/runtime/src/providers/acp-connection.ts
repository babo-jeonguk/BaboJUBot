import type { Clock } from "@babojubot/process";
import {
  openJsonRpcConnection,
  ProtocolViolation,
  type AnswerLimit,
  type JsonRpcLaunch,
} from "./json-rpc-connection.ts";
import { record } from "./record.ts";

/** 한 번만 허락하는 선택지를 먼저 고른다. */
function permissionAnswer(listed: unknown) {
  const options = (Array.isArray(listed) ? listed : [])
    .map(record)
    .filter(
      (option) => typeof option.optionId === "string" && option.optionId !== ""
    );
  const allowed =
    options.find((option) => option.kind === "allow_once") ??
    options.find((option) => String(option.kind).startsWith("allow"));
  return allowed
    ? { outcome: "selected", optionId: allowed.optionId }
    : { outcome: "cancelled" };
}

/** ACP(Agent Client Protocol) v1로 말하는 프로그램과의 연결. */
export function openAcpConnection({
  clientCapabilityMeta,
  onSessionUpdate,
  allowsTools,
  ...launch
}: JsonRpcLaunch & {
  clientCapabilityMeta?: Record<string, unknown>;
  onSessionUpdate: (params: Record<string, unknown>) => void;
  /** 권한 요청이 온 순간 묻는다. 거짓이면 취소됨으로 답한다. */
  allowsTools: () => boolean;
  clock?: Clock;
}) {
  const connection = openJsonRpcConnection({
    ...launch,
    header: "2.0",
    onNotification: ({ method, params }) => {
      if (method === "session/update") onSessionUpdate(params);
    },
    onRequest: ({ method, params }) =>
      method === "session/request_permission"
        ? { outcome: permissionAnswer(allowsTools() ? params.options : []) }
        : undefined,
  });
  const { request, notify, close, done, usersEnded } = connection;
  return {
    request,
    /** 다른 판을 답하거나 판을 답하지 않으면 실패한다. */
    async initialize(limit?: AnswerLimit) {
      const initialized = await request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            ...(clientCapabilityMeta && { _meta: clientCapabilityMeta }),
          },
          clientInfo: { name: "babojubot", version: "0.0.0" },
        },
        limit
      );
      if (initialized.protocolVersion !== 1)
        throw new ProtocolViolation("initialize", "protocol_version");
      return initialized;
    },
    async openSession(
      params: { cwd: string; mcpServers: unknown[] },
      limit?: AnswerLimit
    ) {
      const opened = await request("session/new", params, limit);
      const { sessionId } = opened;
      if (typeof sessionId !== "string" || !sessionId)
        throw new ProtocolViolation("session/new", "session_id");
      return { sessionId, opened };
    },
    /** 알림을 보냈는지 돌려준다. 하던 본 요청의 답은 그대로 기다린다. */
    cancel: (sessionId: string) => notify("session/cancel", { sessionId }),
    close,
    done,
    usersEnded,
  };
}
