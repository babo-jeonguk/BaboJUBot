import type { Clock } from "@babojubot/process";
import {
  openJsonRpcConnection,
  ProtocolClosed,
  type JsonRpcLaunch,
  type PeerMessage,
} from "./json-rpc-connection.ts";

export type RequestOptions = {
  /** 전체 시한을 이어 쓰려면 남은 시간을 넘긴다. */
  timeoutMs: number;
};

/** Codex app-server와의 연결. 상대의 요청에는 답하지 않는다. */
export function openCodexConnection(
  options: JsonRpcLaunch & {
    onNotification?: (message: PeerMessage) => void;
    clock?: Clock;
  }
) {
  const connection = openJsonRpcConnection({ ...options, header: "omitted" });
  const { send, notify, close, done, usersEnded } = connection;
  const request = (method: string, params: unknown, options: RequestOptions) =>
    connection.request(method, params, options);
  return {
    request,
    send,
    notify,
    async initialize(options: RequestOptions) {
      const result = await request(
        "initialize",
        { clientInfo: { name: "babojubot", version: "0.0.0" } },
        options
      );
      notify("initialized");
      if (connection.closedBy !== undefined)
        throw new ProtocolClosed(connection.closedBy);
      return result;
    },
    close,
    /** 새 요청을 받지 않는다. 이미 보낸 요청의 답은 아직 올 수 있다. */
    get closed() {
      return connection.closedBy !== undefined;
    },
    done,
    usersEnded,
  };
}
