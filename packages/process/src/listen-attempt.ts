import type net from "node:net";

/**
 * 주소 조회를 거치는 듣기가 끝나기 전에 `close`를 부르면 Node는 듣기를 취소해 `listening`도 `error`도 내지 않는다.
 * 그래서 부르는 쪽은 이 시도가 끝난 뒤에만 서버를 닫는다. `node:net`은 시험 대역이 바꾸는 경로에서도 쓰여 값으로 불러오지 않는다.
 */
export function listenAttempt(
  server: net.Server,
  listen: () => void
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    try {
      listen();
    } catch (error) {
      server.off("error", onError);
      server.off("listening", onListening);
      reject(error as Error);
    }
  });
}
