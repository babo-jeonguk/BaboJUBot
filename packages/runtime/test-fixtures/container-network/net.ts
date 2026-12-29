// `node:net`의 대역: 중계 포트는 이 확인이 연 실제 중계의 파일 소켓으로 잇고, 장면이 정한 연결은 정한 답을 낸다. 그 밖은 실제로 연결한다.
import * as real from "node:net";
import path from "node:path";
import { mountedRelay, networkScene, recordAnswered } from "./scene.ts";

export * from "node:net";

/** 실행기 이미지가 컨테이너 안에 여는 중계 포트와, 그 뒤의 중계 소켓. */
const relaySockets: Record<string, string> = {
  39280: "egress.sock",
  39281: "tools.sock",
};
/** 연결되자마자 정한 글자를 답하고, 닫지 않는 상대. 열린 연결처럼 프로세스를 붙들고, 시한은 실제 타이머로 지난다. */
class AnsweringSocket extends real.Socket {
  #timer: ReturnType<typeof setTimeout> | undefined;
  constructor(text: string) {
    super();
    setImmediate(() => {
      this.emit("connect");
      this.emit("data", Buffer.from(text));
    });
  }
  override write() {
    return true;
  }
  override setTimeout(ms: number, callback?: () => void) {
    if (callback) this.once("timeout", callback);
    this.#timer = setTimeout(() => this.emit("timeout"), ms);
    return this;
  }
  override destroy() {
    clearTimeout(this.#timer);
    return this;
  }
}

class ConnectRefused extends Error {
  override readonly name = "ConnectRefused";
  readonly code: string;
  constructor(code: string) {
    super(`the scene refuses this connection: ${code}`);
    this.code = code;
  }
}

function decided(outcome: string) {
  const socket = new real.Socket();
  setImmediate(() => {
    if (outcome === "connected") socket.emit("connect");
    else if (outcome === "silent") socket.emit("timeout");
    else socket.emit("error", new ConnectRefused(outcome));
  });
  return socket;
}

function connectInScene(options: unknown): real.Socket | undefined {
  if (
    typeof options !== "object" ||
    options === null ||
    !("host" in options) ||
    !("port" in options)
  )
    return undefined;
  const { host, port } = options;
  const scene = networkScene();
  if (host === "127.0.0.1") {
    const text = scene.answers[String(port)];
    if (text !== undefined) return new AnsweringSocket(text);
    const socket = relaySockets[String(port)];
    if (socket !== undefined)
      return real.connect({ path: path.join(mountedRelay(), socket) });
  }
  const target = `${String(host)}:${String(port)}`;
  const outcome = scene.direct[target];
  if (outcome === undefined) return undefined;
  recordAnswered(`${target} ${outcome}`);
  return decided(outcome);
}
export const connect = new Proxy(real.connect, {
  apply: (reach, self, args: unknown[]): unknown =>
    connectInScene(args[0]) ?? Reflect.apply(reach, self, args),
});
export const createConnection = connect;

export default { ...real, connect, createConnection };
