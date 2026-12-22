// node:net·node:http를 값으로 쓰므로 `vi.mock` 대역의 factory가 불러오는 경로 밖에 둔다.
import http from "node:http";
import net from "node:net";
import { isDisconnect } from "@babojubot/contracts";
import type { Acquire, AcquiredWithin } from "./acquire-types.ts";
import { isTieredCall } from "./owner-within.ts";
import { acquireClosable, awaitedLater } from "./test-cleanup.ts";
import { TestAcquireFailure } from "./test-cleanup-failure.ts";
import { within } from "./test-support.ts";
import { stageTierMs } from "./test-tiers.ts";
import type { TieredOwner } from "./tiered-owner-support.ts";

type ConnectAnswer = {
  response: http.IncomingMessage;
  socket: net.Socket;
  head: Buffer;
  closed: Promise<void>;
};

const connectAnswerMs = 5_000;

type UntieredConnectOwner = { acquire: Acquire; within: AcquiredWithin };
type TieredConnectOwner = Pick<TieredOwner, "acquire" | "within" | "step">;
type ConnectOptions = { headers?: Record<string, string>; what?: string };
type ConnectArgs =
  | readonly [
      owner: UntieredConnectOwner,
      socketPath: string,
      target: string,
      options?: ConnectOptions & { answerMs?: number },
    ]
  | readonly [
      owner: TieredConnectOwner,
      socketPath: string,
      target: string,
      options?: ConnectOptions,
    ];

/**
 * 터널은 CONNECT를 태운 그 연결이라(Node는 `connect`에 같은 소켓을 넘긴다) 답 전에 상한으로 실패해도, 터널을 얻은 뒤에도 한 정리가 끊고 닫힘을 확인한다.
 * 터널을 연 뒤의 오류는 상대가 끊은 끊김이면 닫힘의 일부이고, 그 밖이면 러너의 잡히지 않은 오류로 드러난다.
 * @untiered
 */
export async function ownedConnect(
  owner: UntieredConnectOwner,
  socketPath: string,
  target: string,
  options?: ConnectOptions & { answerMs?: number }
): Promise<ConnectAnswer>;
/** 티어 소유자: 답을 `CONNECT_ANSWER` 단계로 기다리고, 정리는 답을 기다리던 요청을 끊어 그 끝을 확인한다. */
export async function ownedConnect(
  owner: TieredConnectOwner,
  socketPath: string,
  target: string,
  options?: ConnectOptions
): Promise<ConnectAnswer>;
export async function ownedConnect(
  ...args: ConnectArgs
): Promise<ConnectAnswer> {
  const [
    ,
    socketPath,
    target,
    { headers = {}, what = `CONNECT ${target}` } = {},
  ] = args;
  const connection = () => net.connect(socketPath);
  const connectionWhat = `${what}'s connection`;
  const socket = isTieredCall(args)
    ? acquireClosable(args[0], connection, connectionWhat)
    : acquireClosable(args[0], connection, connectionWhat);
  // 닫힘은 연결을 만든 같은 동기 단계에서 듣는다(놓기가 따로 듣는 것과 같은 사건, 이 답의 `closed`로 돌려준다).
  const closed = awaitedLater(
    new Promise<void>((resolve) => socket.once("close", () => resolve()))
  );
  const asked = (signal?: AbortSignal) => {
    const request = http.request({
      method: "CONNECT",
      path: target,
      headers,
      createConnection: () => socket,
    });
    signal?.addEventListener("abort", () => request.destroy(signal.reason), {
      once: true,
    });
    return new Promise<Omit<ConnectAnswer, "closed">>((resolve, reject) => {
      request.once("error", reject);
      request.once("connect", (response, tunnel: net.Socket, head: Buffer) => {
        // CONNECT 답 뒤 Node는 요청이 붙인 소켓 처리기를 뗀다. 같은 동기 단계에서 터널의 오류를 받는다.
        tunnel.on("error", (error) => {
          if (!isDisconnect(error)) throw error;
        });
        resolve({ response, socket: tunnel, head });
      });
      request.end();
    });
  };
  const answer = isTieredCall(args)
    ? await args[0].step("CONNECT_ANSWER", asked, {
        cancel: { endMs: stageTierMs.step },
      })
    : await within(
        asked(),
        args[3]?.answerMs ?? connectAnswerMs,
        `${what} was not answered`
      );
  return { ...answer, closed };
}

type SocketOwner = Pick<TieredOwner, "acquire" | "step">;

/**
 * 시험이 연 소켓 하나를 소유자가 맡는다: 만든 순간부터 오류와 닫힘을 듣고, 연결 뒤의 오류도 닫힘에 담아 기다림이나 정리가 그 원인으로 실패한다.
 */
export function ownedSocket(
  owner: SocketOwner,
  create: () => net.Socket,
  what: string
) {
  const closed = Promise.withResolvers<void>();
  const closedHandled = awaitedLater(closed.promise);
  const connectedReady = Promise.withResolvers<void>();
  const connectedHandled = awaitedLater(connectedReady.promise);
  let recorded: { error: unknown } | undefined;
  let disconnect: { error: unknown } | undefined;
  let didConnect = false;
  const socket = owner.acquire(
    () => {
      const created = create();
      const onError = (error: unknown) => {
        if (isDisconnect(error)) {
          if (!didConnect) disconnect ??= { error };
          return;
        }
        recorded ??= { error };
        connectedReady.reject(recorded.error);
      };
      created.once("connect", () => {
        didConnect = true;
        connectedReady.resolve();
      });
      created.on("error", onError);
      created.once("close", () => {
        created.off("error", onError);
        if (recorded === undefined) {
          closed.resolve();
          connectedReady.reject(
            new TestAcquireFailure(
              { code: "CLOSED_BEFORE_CONNECT", what },
              disconnect === undefined ? undefined : { cause: disconnect.error }
            )
          );
        } else {
          closed.reject(recorded.error);
        }
      });
      return created;
    },
    (created, deadline) => {
      created.destroy();
      return deadline.within(closedHandled, "CLOSABLE_CLOSE");
    },
    what
  );
  const connected = () =>
    owner.step(
      "SOCKET_CONNECT",
      async (signal) => {
        const abort = () => {
          socket.destroy();
          connectedReady.reject(signal.reason);
        };
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
        try {
          await connectedHandled;
        } finally {
          signal.removeEventListener("abort", abort);
        }
      },
      { cancel: { endMs: stageTierMs.step } }
    );
  const send = (data: string | Uint8Array) =>
    owner.step(
      "SOCKET_SEND",
      () =>
        new Promise<void>((resolve, reject) => {
          if (recorded !== undefined) {
            reject(recorded.error);
            return;
          }
          socket.write(data, (error) => {
            if (recorded !== undefined) reject(recorded.error);
            else if (error) reject(error);
            else resolve();
          });
        })
    );
  return { socket, connected, send, closed: closedHandled };
}
