import { EventEmitter, once } from "node:events";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { isDisconnect } from "@babojubot/contracts/failure";
import {
  registerArrivals,
  type LifelineArrivals,
} from "./lifeline-arrivals.ts";
import { acquireListener } from "./test-cleanup.ts";
import type { TieredOwner } from "./tiered-owner-support.ts";

const holder = fileURLToPath(
  new URL("../test-fixtures/lifeline.mjs", import.meta.url)
);

/** 번호는 끝난 뒤 다른 프로그램에 다시 쓰일 수 있지만(Windows는 특히 빠르다) 연결은 그 프로그램에만 묶이고 끝나면 운영체제가 닫는다. Node.js의 연결은 자식에게 물려주지 않는다. */
function watchLifelines(server: net.Server) {
  const lines = new Map<string, { open: boolean; closed: Promise<void> }>();
  const arrivals = new EventEmitter();
  server.on("connection", (socket) => {
    let buffer = "";
    // 끝난 프로그램의 연결은 Windows에서 재설정(ECONNRESET)으로 끝난다. 닫힘으로 다루고 오류는 그 신호로만 본다.
    socket.on("error", (error) => {
      if (!isDisconnect(error)) throw error;
    });
    const read = (chunk: Buffer) => {
      buffer += chunk.toString();
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      socket.off("data", read);
      const name = buffer.slice(0, newline);
      const line = {
        open: true,
        closed: new Promise<void>((resolve) =>
          socket.once("close", () => {
            line.open = false;
            resolve();
            arrivals.emit(`close:${name}`);
          })
        ),
      };
      lines.set(name, line);
      arrivals.emit(`line:${name}`);
      // 이름을 받았다고 답한다. 프로그램은 이 답 뒤에 이어 갈 수 있다(`hold`의 `then`).
      socket.write("ok\n");
    };
    socket.on("data", read);
  });
  const connected = (name: string) =>
    lines.has(name)
      ? Promise.resolve()
      : once(arrivals, `line:${name}`).then(() => undefined);
  const arrived: LifelineArrivals = {
    connected,
    closed: (name) => connected(name).then(() => lines.get(name)!.closed),
  };
  // 사건을 기다리는 쪽(감시의 관찰)에 이미 온 도착은 바로 알린다.
  const whenConnected = (name: string, heard: () => void) => {
    if (lines.has(name)) heard();
    else arrivals.once(`line:${name}`, heard);
  };
  const whenClosed = (name: string, heard: () => void) =>
    whenConnected(name, () => {
      if (lines.get(name)?.open) arrivals.once(`close:${name}`, heard);
      else heard();
    });
  return (port: number) => ({
    arrived,
    when: { connected: whenConnected, closed: whenClosed },
    port,
    /** 같은 프로그램이 여럿 뜨면 이름에 자기 번호를 붙여 서로 구별한다. */
    module: holder,
    /** 동기 `require`로 부르므로 CommonJS(`node -e`)와 ES 모듈 모두에서 돈다. 서버가 이름을 받았다고 답한 뒤로는 그 프로그램이 끝나면 닫힘이 반드시 보인다. */
    hold: (name: string, then = "") =>
      `{ process.getBuiltinModule("node:module").createRequire(${JSON.stringify(holder)})(${JSON.stringify(holder)}).hold(${port}, ${JSON.stringify(name)}, () => { ${then} }); }`,
    /** 연결이 온 적이 없으면 던진다. */
    open: (name: string) => {
      const line = lines.get(name);
      if (!line) throw new Error(`${name} never connected`);
      return line.open;
    },
    names: () => [...lines.keys()],
  });
}

export type TieredLifelineWatch = {
  server: net.Server;
  port: number;
  module: string;
  hold: (name: string, then?: string) => string;
  names: () => string[];
  open: (name: string) => boolean;
  connected: (name: string) => Promise<void>;
  /** 연결이 온 적이 없으면 그것부터 기다린다. */
  closed: (name: string) => Promise<void>;
};

/** 본문의 연결·닫힘 기다림은 그 소유자의 관찰로 `LIFELINE_CONNECT`·`LIFELINE_CLOSE` 단계에서 기다린다. */
export async function acquireLifelines(
  owner: Pick<TieredOwner, "acquire" | "within" | "signal" | "wait">
): Promise<TieredLifelineWatch> {
  let watch!: ReturnType<typeof watchLifelines>;
  const create = () => {
    const created = net.createServer();
    watch = watchLifelines(created);
    return created;
  };
  const server = await acquireListener(
    owner,
    create,
    { port: 0, host: "127.0.0.1" },
    "the lifeline server"
  );
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("the lifeline server has no port");
  const { arrived, when, ...line } = watch(address.port);
  // 본문의 기다림은 소유자의 관찰이다: 도착이 소유자의 신호를 울리고, 본문은 그 신호를 단계로 기다린다.
  const awaited = (
    heard: (name: string, fire: () => void) => void,
    name: string,
    stage: "LIFELINE_CONNECT" | "LIFELINE_CLOSE"
  ) => {
    const signal = owner.signal();
    heard(name, signal.fire);
    return owner.wait(signal.arrived, stage);
  };
  return registerArrivals(
    {
      ...line,
      server,
      connected: (name: string) =>
        awaited(when.connected, name, "LIFELINE_CONNECT"),
      closed: (name: string) => awaited(when.closed, name, "LIFELINE_CLOSE"),
    },
    arrived
  );
}
