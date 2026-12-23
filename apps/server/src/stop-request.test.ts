import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { onStopRequest, stopReceived, stopRequest } from "./stop-request.ts";

type Send = NonNullable<Parameters<typeof onStopRequest>[0]["send"]>;

/**
 * 프로세스의 신호·IPC 이벤트만 흉내 낸다. `ipc`면 부모와 이어진 채널이 있는 자식이고, 부모에게 보낸 것은 `sent`에 남는다.
 * `sendError`는 보내기가 받는 쪽에 주는 오류다. Node처럼 받을 함수가 없으면 처리되지 않은 오류가 된다.
 */
function fakeProcess({ ipc, sendError }: { ipc: boolean; sendError?: Error }) {
  const sent: unknown[] = [];
  const proc = Object.assign(new EventEmitter(), {
    sent,
    send: undefined as Send | undefined,
  });
  if (ipc)
    proc.send = (message, _handle, _options, answered) => {
      if (!sendError) sent.push(message);
      else if (!answered) throw sendError;
      answered?.(sendError ?? null);
    };
  return proc;
}

function listen(proc: ReturnType<typeof fakeProcess>) {
  const reasons: string[] = [];
  onStopRequest(proc, (reason) => reasons.push(reason));
  return reasons;
}

describe("stop requests", () => {
  it.each(["SIGINT", "SIGTERM", "SIGHUP"])(
    "treats %s as a stop request with or without a parent channel",
    (signal) => {
      for (const ipc of [false, true]) {
        const proc = fakeProcess({ ipc });
        const reasons = listen(proc);
        proc.emit(signal);
        expect(reasons).toEqual([signal]);
      }
    }
  );

  it("treats the parent's stop message as a stop request", () => {
    const proc = fakeProcess({ ipc: true });
    const reasons = listen(proc);
    proc.emit("message", { ...stopRequest });
    expect(reasons).toEqual(["stop request"]);
  });

  it("answers the parent's stop message that it was received", () => {
    const proc = fakeProcess({ ipc: true });
    listen(proc);
    proc.emit("message", { ...stopRequest });
    expect(proc.sent).toEqual([stopReceived]);
  });

  it("answers neither a signal nor a lost parent channel", () => {
    const proc = fakeProcess({ ipc: true });
    listen(proc);
    proc.emit("SIGTERM");
    proc.emit("disconnect");
    expect(proc.sent).toEqual([]);
  });

  it("still stops when the answer cannot be sent", () => {
    const proc = fakeProcess({
      ipc: true,
      sendError: new Error("the parent closed the channel"),
    });
    const reasons = listen(proc);
    proc.emit("message", { ...stopRequest });
    expect(reasons).toEqual(["stop request"]);
  });

  it("ignores other messages from the parent", () => {
    const proc = fakeProcess({ ipc: true });
    const reasons = listen(proc);
    for (const message of [
      "shutdown",
      { type: "stop" },
      { type: "babojubot:stop!" },
      { id: 1, now: "2026-03-10T15:00:00.000Z" },
      null,
      undefined,
      42,
    ])
      proc.emit("message", message);
    expect(reasons).toEqual([]);
    expect(proc.sent).toEqual([]);
  });

  it("treats losing the parent channel as a stop request", () => {
    const proc = fakeProcess({ ipc: true });
    const reasons = listen(proc);
    proc.emit("disconnect");
    expect(reasons).toEqual(["parent disconnected"]);
  });

  it("does not listen for parent messages when there is no parent channel", () => {
    const proc = fakeProcess({ ipc: false });
    listen(proc);
    expect(proc.listenerCount("message")).toBe(0);
    expect(proc.listenerCount("disconnect")).toBe(0);
  });

  // 같은 요청이 여러 번 와도 정리는 받는 쪽이 한 번만 한다(main.ts의 `stopping`). 이 연결은 온 요청을 모두 그대로 넘긴다.
  it("passes on every request in order", () => {
    const proc = fakeProcess({ ipc: true });
    const reasons = listen(proc);
    proc.emit("message", stopRequest);
    proc.emit("SIGTERM");
    proc.emit("message", stopRequest);
    proc.emit("disconnect");
    expect(reasons).toEqual([
      "stop request",
      "SIGTERM",
      "stop request",
      "parent disconnected",
    ]);
  });
});
