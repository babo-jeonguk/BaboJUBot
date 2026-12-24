import { realClock, type Clock } from "@babojubot/process";
import {
  openJsonRpcConnection,
  ProtocolViolation,
  type AnswerLimit,
  type JsonRpcLaunch,
} from "./json-rpc-connection.ts";
import { runEndMs } from "./process.ts";
import { record } from "./record.ts";

/** 취소를 알린 뒤 프로그램이 스스로 마칠 때까지 연결을 열어 두는 시간. */
export const cancelGraceMs = 3_000;
/** ACP 프로그램의 실행이 멈춘 뒤 돌아오기까지: 취소를 알린 뒤의 유예와 실행 시도의 끝. */
export const acpRunEndMs = cancelGraceMs + runEndMs;

/** 한 번만 허락하는 선택지를 먼저 고른다. */
function permissionAnswer(listed: unknown) {
  const options = (Array.isArray(listed) ? listed : [])
    .map(record)
    .filter(
      (option) => typeof option.optionId === "string" && option.optionId !== ""
    );
  const allowed =
    options.find((option) => option.kind === "allow_once") ??
    options.find(
      ({ kind }) => typeof kind === "string" && kind.startsWith("allow")
    );
  return allowed
    ? { outcome: "selected", optionId: allowed.optionId }
    : { outcome: "cancelled" };
}

/** ACP(Agent Client Protocol) v1로 말하는 프로그램과의 연결. */
export function openAcpConnection({
  clientCapabilityMeta,
  onSessionUpdate,
  allowsTools,
  clock = realClock,
  ...launch
}: JsonRpcLaunch & {
  clientCapabilityMeta?: Record<string, unknown>;
  onSessionUpdate: (params: Record<string, unknown>) => void;
  /** 권한 요청이 온 순간 묻는다. 거짓이면 취소됨으로 답한다. */
  allowsTools: () => boolean;
  /** 요청의 시한과 취소 뒤의 유예만 잰다. 프로세스 정리 타이머에는 넘기지 않는다. */
  clock?: Clock;
}) {
  const connection = openJsonRpcConnection({
    ...launch,
    clock,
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
  let ending: unknown;
  void done.then(() => clock.clearTimeout(ending));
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
    /** 하던 본 요청의 답은 유예 동안 기다리고, 그 뒤에는 닫는다. 알리지 못했으면 바로 닫는다. */
    cancel(sessionId: string) {
      if (!notify("session/cancel", { sessionId })) return close();
      ending ??= clock.setTimeout(close, cancelGraceMs);
    },
    close,
    done,
    usersEnded,
  };
}
