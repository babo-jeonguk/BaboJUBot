// 시험이 중계·프록시의 파일 소켓에 CONNECT를 보내는 vitest 시험 도움(`@babojubot/process/testing`). node:net·node:http를 값으로 쓰므로
// `vi.mock` 대역의 factory가 불러오는 경로(runtime `connect-failure-support.ts` 머리에 적은 파일들) 밖에 둔다.
import http from "node:http";
import net from "node:net";
import { isDisconnect } from "@babojubot/contracts";
import type { Acquire } from "./acquire-types.ts";
import { acquireClosable, awaitedLater } from "./test-cleanup.ts";
import { within } from "./test-support.ts";

/** `ownedConnect`의 답: 답 머리, 터널(=CONNECT를 태운 연결), 머리 뒤에 함께 온 바이트, 연결을 만든 순간부터 들은 닫힘. */
type ConnectAnswer = {
  response: http.IncomingMessage;
  socket: net.Socket;
  head: Buffer;
  closed: Promise<void>;
};

/** `ownedConnect`가 CONNECT의 답 머리를 기다리는 기본 상한. */
const connectAnswerMs = 5_000;

/**
 * 파일 소켓 `socketPath`로 CONNECT `target`을 보내고 답 머리를 받는다. CONNECT를 태울 연결은 시험 자원의 소유자(`owner`)가 얻는다
 * (`acquireClosable`: 등록한 뒤 만들고, 닫힌 소유자는 만들지 않고 던진다. 놓기는 끊고 닫힘을 기한 안에서 확인한다). 요청은 그 위에
 * 탄다(`createConnection`). 터널은 그 연결 그 자체라(Node는 `connect`에 같은 소켓을 넘긴다) 답 전에 상한으로 실패해도, 터널을 얻은
 * 뒤에도 그 한 정리가 끊고 닫힘을 확인한다. 시험이 먼저 끊으려면 소유자의 `end(터널)`을 부른다. `closed`는 연결을 만든 순간부터 들은
 * 닫힘이다(거절하지 않음). 답을 기다리는 동안 만들어 두고 답을 받는 쪽이 뒤에 기다리므로 `awaitedLater`로 표시한다.
 * 답 머리는 node:http 파서가 읽은 것이다(`connect`, 상태와 상관없이 온다). 답 전의 연결·요청 오류와 상한(`answerMs`)은 거절이다. 터널을 연 뒤의 오류는 상대가 끊어 난 끊김이면 닫힘의 일부이고, 그 밖이면 러너의
 * 잡히지 않은 오류로 드러난다. `what`은 문구의 주어다(예: "CONNECT host:port to the relay").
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
