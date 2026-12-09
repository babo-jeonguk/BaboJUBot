// node:net·node:http를 값으로 쓰므로 `vi.mock` 대역의 factory가 불러오는 경로 밖에 둔다.
import http from "node:http";
import net from "node:net";
import { isDisconnect } from "@babojubot/contracts";
import type { Acquire } from "./acquire-types.ts";
import { acquireClosable, awaitedLater } from "./test-cleanup.ts";
import { within } from "./test-support.ts";

type ConnectAnswer = {
  response: http.IncomingMessage;
  socket: net.Socket;
  head: Buffer;
  closed: Promise<void>;
};

const connectAnswerMs = 5_000;

/**
 * 터널은 CONNECT를 태운 그 연결이라(Node는 `connect`에 같은 소켓을 넘긴다) 답 전에 상한으로 실패해도, 터널을 얻은 뒤에도 한 정리가 끊고 닫힘을 확인한다.
 * 터널을 연 뒤의 오류는 상대가 끊은 끊김이면 닫힘의 일부이고, 그 밖이면 러너의 잡히지 않은 오류로 드러난다.
 */
export async function ownedConnect(
  owner: { acquire: Acquire },
  socketPath: string,
  target: string,
  {
    headers = {},
    answerMs = connectAnswerMs,
    what = `CONNECT ${target}`,
  }: {
    headers?: Record<string, string>;
    answerMs?: number;
    what?: string;
  } = {}
): Promise<ConnectAnswer> {
  const socket = acquireClosable(
    owner,
    () => net.connect(socketPath),
    `${what}'s connection`
  );
  // 닫힘은 연결을 만든 같은 동기 단계에서 듣는다(놓기가 따로 듣는 것과 같은 사건, 이 답의 `closed`로 돌려준다).
  const closed = awaitedLater(
    new Promise<void>((resolve) => socket.once("close", () => resolve()))
  );
  const request = http.request({
    method: "CONNECT",
    path: target,
    headers,
    createConnection: () => socket,
  });
  const answer = await within(
    new Promise<Omit<ConnectAnswer, "closed">>((resolve, reject) => {
      request.once("error", reject);
      request.once("connect", (response, tunnel: net.Socket, head: Buffer) => {
        // CONNECT 답 뒤 Node는 요청이 붙인 소켓 처리기를 뗀다. 같은 동기 단계에서 터널의 오류를 받는다.
        tunnel.on("error", (error) => {
          if (!isDisconnect(error)) throw error;
        });
        resolve({ response, socket: tunnel, head });
      });
      request.end();
    }),
    answerMs,
    `${what} was not answered`
  );
  return { ...answer, closed };
}
