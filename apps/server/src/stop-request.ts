// Windows에서는 부모가 신호로 정리를 맡길 수 없으므로(Node의 `kill("SIGTERM")`은 강제 종료) IPC로 띄운 부모는 모든 OS에서 멈춤 메시지를 보낸다.
// 채널이 끊기면 서버를 챙길 쪽이 없으므로 같은 정리를 시작한다. `node --watch`의 채널은 감시자가 다시 띄우려고 끝낼 때만 끊긴다.

/** 서버 밖의 부모(apps/web/e2e/support/server-process.ts)도 같은 모양을 보낸다. */
export const stopRequest = { type: "babojubot:stop" } as const;

const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** `send`가 있으면 부모와 이어진 IPC 채널이 있다. */
type StopSource = {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  send?: unknown;
};

/** 같은 요청이 여러 번 올 수 있으므로 정리를 한 번만 하는 것은 받는 쪽이 맡는다. */
export function onStopRequest(
  proc: StopSource,
  stop: (reason: string) => void
) {
  for (const signal of signals) proc.on(signal, () => stop(signal));
  if (!proc.send) return;
  proc.on("message", (message) => {
    if (
      typeof message === "object" &&
      message !== null &&
      (message as { type?: unknown }).type === stopRequest.type
    )
      stop("stop request");
  });
  proc.on("disconnect", () => stop("parent disconnected"));
}
