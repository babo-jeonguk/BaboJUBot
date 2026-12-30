import { listeningAddress } from "./listening-address.ts";
import { only, present } from "@babojubot/contracts/testing";
import { EventEmitter } from "node:events";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { combinedFailure } from "@babojubot/contracts";
import { isDisconnect } from "@babojubot/contracts/failure";
import { registerArrivals } from "./lifeline-arrivals-support.ts";
import { TestResourceMisuse } from "./resource-owner-failure-support.ts";
import { acquireListener } from "./test-cleanup.ts";
import type { TieredOwner } from "./tiered-owner-support.ts";

const holder = fileURLToPath(
  new URL("../test-fixtures/lifeline.mjs", import.meta.url)
);

/** Python 프로그램이 `lifeline.mjs`와 같은 말을 하는 문장. */
const pythonHolder = (port: number, name: string) =>
  `import socket, sys
line = socket.create_connection(("127.0.0.1", ${port}))
line.sendall(${JSON.stringify(`hello ${name}\n`)}.encode())
for message in line.makefile("r", encoding="utf-8"):
    kind, _, ask = message.strip().partition(" ")
    if kind == "ping":
        line.sendall(f"pong {ask}\\n".encode())
    elif kind == "stop":
        sys.exit(0)
sys.exit(1)
`;

type LifelineDetail =
  /** 물은 프로그램이 답하기 전에 끝났다. */
  | { code: "PEER_ENDED"; name: string }
  /** 이미 끝났어야 할 프로그램이 답했다. */
  | { code: "STILL_RUNNING"; name: string }
  /** 상대보다 이 시험이 먼저 연결을 끊었다. 그 프로그램이 끝났는지는 모른다. */
  | { code: "CUT_BY_TEST"; name: string }
  | { code: "CONNECTION_FAILED"; name?: string }
  | { code: "BROKEN_MESSAGE"; name?: string; message: string }
  | { code: "UNKNOWN_NAME"; name: string }
  | { code: "DUPLICATE_NAME"; name: string };

function lifelineMessage(detail: LifelineDetail) {
  const who = detail.name ?? "a program that gave no name";
  switch (detail.code) {
    case "PEER_ENDED":
      return `${who} ended before it answered`;
    case "STILL_RUNNING":
      return `${who} answered, though it should have ended by then`;
    case "CUT_BY_TEST":
      return `the test cut the lifeline of ${who} first, so its end is unknown`;
    case "CONNECTION_FAILED":
      return `the lifeline of ${who} failed, so its end is unknown`;
    case "BROKEN_MESSAGE":
      return `${who} sent ${JSON.stringify(detail.message)}, which no lifeline holder sends`;
    case "UNKNOWN_NAME":
      return `a program connected as ${who}, which this test did not reserve`;
    case "DUPLICATE_NAME":
      return `a second program connected as ${who}`;
  }
}

/** 생명선이 그 프로그램의 끝이나 답을 말해 주지 못한다. 제때 오지 않은 답과 끝은 그 단계의 시한 실패(`StageTimeout`)다. */
export class LifelineFailure extends Error {
  override readonly name = "LifelineFailure";
  readonly code: LifelineDetail["code"];
  readonly detail: LifelineDetail;
  constructor(detail: LifelineDetail, options?: ErrorOptions) {
    super(lifelineMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

type Line = {
  say: (message: string) => void;
  asked: number;
  answered: Set<number>;
  /** 연결이 끝난 뒤에만 있다. 처음 정해진 것이 바뀌지 않는다. */
  over?: { ended: true } | { ended: false; failure: LifelineFailure };
};

/**
 * 번호는 끝난 뒤 다른 프로그램에 다시 쓰일 수 있지만 연결은 그 프로그램에만 묶이고 끝나면 운영체제가 닫는다. Node.js의 연결은 자식에게
 * 물려주지 않는다. 상대가 닫은 것만 끝이다: 이 시험이 먼저 끊었거나 다른 오류로 끊긴 것은 끝을 말해 주지 않는다.
 */
export function watchLifelines(server: net.Server) {
  const reserved = new Map<string, { each: boolean; arrived: string[] }>();
  const lines = new Map<string, Line>();
  const connections: { failure?: LifelineFailure }[] = [];
  const heard = new EventEmitter();
  heard.setMaxListeners(0);

  /** 예약한 이름에 온 연결의 이름. 여러 번 뜨는 프로그램(`holdEach`)은 온 차례를 붙인다. */
  function admit(name: string): string | LifelineFailure {
    const expected = reserved.get(name);
    if (!expected) return new LifelineFailure({ code: "UNKNOWN_NAME", name });
    if (!expected.each && expected.arrived.length > 0)
      return new LifelineFailure({ code: "DUPLICATE_NAME", name });
    const own = expected.each ? `${name}#${expected.arrived.length + 1}` : name;
    expected.arrived.push(own);
    return own;
  }

  server.on("connection", (socket) => {
    let name: string | undefined;
    let line: Line | undefined;
    let peerClosed = false;
    const connection: { failure?: LifelineFailure } = {};
    connections.push(connection);
    const fail = (reason: LifelineFailure) => {
      connection.failure ??= reason;
      socket.destroy();
    };
    const say = (message: string) => {
      if (socket.writable) socket.write(`${message}\n`);
    };
    const greet = (message: string) => {
      if (!message.startsWith("hello "))
        return fail(new LifelineFailure({ code: "BROKEN_MESSAGE", message }));
      const admitted = admit(message.slice("hello ".length));
      if (typeof admitted !== "string") return fail(admitted);
      name = admitted;
      line = { say, asked: 0, answered: new Set() };
      lines.set(name, line);
      heard.emit(`line:${name}`);
      // 이름을 받았다고 답한다. 프로그램은 이 답 뒤에 이어 가므로(`hold`의 `then`) 그 뒤의 끝은 반드시 보인다.
      say("ok");
    };
    const take = (message: string) => {
      if (!line || name === undefined) return greet(message);
      const [, asked] = /^pong (\d+)$/.exec(message) ?? [];
      const ask = Number(asked);
      if (asked === undefined || ask < 1 || ask > line.asked)
        return fail(
          new LifelineFailure({ code: "BROKEN_MESSAGE", name, message })
        );
      line.answered.add(ask);
      heard.emit(`pong:${name}`);
    };
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      const messages = (buffer + chunk).split("\n");
      buffer = messages.pop() ?? "";
      for (const message of messages) if (!connection.failure) take(message);
    });
    socket.on("end", () => (peerClosed = true));
    // 끝난 프로그램의 연결은 Windows에서 재설정(ECONNRESET)으로 끝난다.
    socket.on("error", (error) => {
      if (isDisconnect(error)) peerClosed = true;
      else
        fail(
          new LifelineFailure(
            { code: "CONNECTION_FAILED", ...(name && { name }) },
            { cause: error }
          )
        );
    });
    socket.once("close", () => {
      // 상대가 줄을 마치지 못하고 끝났다.
      if (peerClosed && buffer !== "")
        connection.failure ??= new LifelineFailure({
          code: "BROKEN_MESSAGE",
          ...(name !== undefined && { name }),
          message: buffer,
        });
      if (!line || name === undefined) return;
      if (connection.failure)
        line.over = { ended: false, failure: connection.failure };
      else if (peerClosed) line.over = { ended: true };
      else
        line.over = {
          ended: false,
          failure: new LifelineFailure({ code: "CUT_BY_TEST", name }),
        };
      heard.emit(`over:${name}`);
    });
  });

  const whenConnected = (name: string, fire: () => void) => {
    if (lines.has(name)) fire();
    else heard.once(`line:${name}`, fire);
  };
  /** 이미 온 연결. 없으면 그 이름과 함께 실패한다. */
  const lineOf = (name: string) =>
    present(lines.get(name), `the lifeline of ${name}`);
  const whenOver = (name: string, fire: () => void) =>
    whenConnected(name, () => {
      if (lineOf(name).over) fire();
      else heard.once(`over:${name}`, fire);
    });
  const whenAnswered = (name: string, ask: number, fire: () => void) => {
    const line = lineOf(name);
    const look = () => {
      if (!line.over && !line.answered.has(ask)) return;
      heard.off(`pong:${name}`, look);
      heard.off(`over:${name}`, look);
      fire();
    };
    heard.on(`pong:${name}`, look);
    heard.on(`over:${name}`, look);
    look();
  };
  /** 끝났으면 넘어가고, 끝을 말해 주지 못하는 연결이면 그 까닭을 던진다. */
  const requireEnd = (name: string) => {
    const over = lines.get(name)?.over;
    if (over && !over.ended) throw over.failure;
  };
  const reserve = (name: string, each: boolean) => {
    // `admit`이 온 차례를 붙여 만드는 이름의 모양이다.
    if (/#\d+$/.test(name))
      throw new TestResourceMisuse({ code: "LIFELINE_NAME_NUMBERED", name });
    if (reserved.has(name))
      throw new TestResourceMisuse({ code: "LIFELINE_NAME_TAKEN", name });
    reserved.set(name, { each, arrived: [] });
  };
  return {
    /** 모르는 이름, 겹친 이름, 깨진 말, 끊김 아닌 연결 오류. */
    faults: () => connections.flatMap(({ failure }) => failure ?? []),
    reserve,
    arrivedAs: (name: string) => [...(reserved.get(name)?.arrived ?? [])],
    whenConnected,
    whenOver,
    whenAnswered,
    requireEnd,
    ask: (name: string) => {
      const line = lineOf(name);
      line.asked += 1;
      if (!line.over) line.say(`ping ${line.asked}`);
      return line.asked;
    },
    answered: (name: string, ask: number) => lineOf(name).answered.has(ask),
    requireAnswer: (name: string, ask: number) => {
      if (lineOf(name).answered.has(ask)) return;
      requireEnd(name);
      throw new LifelineFailure({ code: "PEER_ENDED", name });
    },
    stop: (name: string) => {
      const line = lines.get(name);
      if (line && !line.over) line.say("stop");
    },
  };
}

export type TieredLifelineWatch = {
  /** 그 이름을 예약하고, 프로그램 하나가 이 이름의 연결을 쥐게 하는 문장을 준다. `then`은 시험이 그 이름을 안 뒤에 돈다. */
  hold: (name: string, then?: string) => string;
  /** `hold`의 Python 문장. 연결이 끝날 때까지 돌아오지 않으므로 프로그램의 마지막에 두고, 준비는 그 앞에 둔다. */
  holdInPython: (name: string) => string;
  /** 제품이 몇 번이고 띄우는 프로그램이 쥘 연결. 온 것마다 이름이 따로 있다(`arrivedAs`). */
  holdEach: (name: string) => { module: string; port: number; name: string };
  /** 예약한 이름으로 지금까지 온 연결의 이름들. */
  arrivedAs: (name: string) => string[];
  connected: (name: string) => Promise<void>;
  /** 지금 묻고 그 답을 받는다: 부른 뒤에도 그 프로그램이 살아 있었다. */
  answers: (name: string) => Promise<void>;
  /** 물으니 답 없이 끝나 있다. 묻는 사이에 끝난 것도 받으므로, 부르기 전에 끝났다는 증거는 아니다. */
  endedWhenAsked: (name: string) => Promise<void>;
  /** 그 프로그램이 끝나기를 기다린다. 연결이 온 적이 없으면 그것부터 기다리고, 끝을 알 수 없게 되면 거절한다. */
  closed: (name: string) => Promise<void>;
  /** 그 프로그램에 끝내라고 말한다. 끝난 것은 `closed`로 본다. */
  stop: (name: string) => void;
};

/** 본문의 기다림은 그 소유자의 관찰로 `LIFELINE_*` 단계에서 기다린다. */
export async function acquireLifelines(
  owner: Pick<TieredOwner, "acquire" | "within" | "signal" | "wait">
): Promise<TieredLifelineWatch> {
  const watches: ReturnType<typeof watchLifelines>[] = [];
  const server = await acquireListener(
    owner,
    () => {
      const created = net.createServer();
      watches.push(watchLifelines(created));
      return created;
    },
    { port: 0, host: "127.0.0.1" },
    "the lifeline server",
    {
      // 모르는 이름·겹친 이름·깨진 말은 기다리는 쪽이 없어도 그 회차의 실패다.
      whenClosed: () => {
        const faults = watches.flatMap((each) => each.faults());
        if (faults.length > 0)
          throw combinedFailure(faults, "the lifelines were misused");
      },
    }
  );
  const watch = only(watches, "the watch of the lifeline server");
  const { port } = listeningAddress(server);
  const awaited = (
    when: (fire: () => void) => void,
    stage: "LIFELINE_CONNECT" | "LIFELINE_ANSWER" | "LIFELINE_CLOSE"
  ) => {
    const signal = owner.signal();
    when(signal.fire);
    return owner.wait(signal.arrived, stage);
  };
  const connected = (name: string) =>
    awaited((fire) => watch.whenConnected(name, fire), "LIFELINE_CONNECT");
  /** 묻고, 답이 오거나 연결이 끝날 때까지 기다린다. */
  const askNow = async (name: string) => {
    await connected(name);
    const ask = watch.ask(name);
    await awaited(
      (fire) => watch.whenAnswered(name, ask, fire),
      "LIFELINE_ANSWER"
    );
    return ask;
  };
  return registerArrivals(
    {
      hold: (name: string, then = "") => {
        watch.reserve(name, false);
        return `{ process.getBuiltinModule("node:module").createRequire(${JSON.stringify(holder)})(${JSON.stringify(holder)}).hold(${port}, ${JSON.stringify(name)}, () => { ${then} }); }`;
      },
      holdInPython: (name: string) => {
        watch.reserve(name, false);
        return pythonHolder(port, name);
      },
      holdEach: (name: string) => {
        watch.reserve(name, true);
        return { module: holder, port, name };
      },
      arrivedAs: watch.arrivedAs,
      connected,
      answers: async (name: string) => {
        watch.requireAnswer(name, await askNow(name));
      },
      endedWhenAsked: async (name: string) => {
        if (watch.answered(name, await askNow(name)))
          throw new LifelineFailure({ code: "STILL_RUNNING", name });
        watch.requireEnd(name);
      },
      closed: async (name: string) => {
        await awaited((fire) => watch.whenOver(name, fire), "LIFELINE_CLOSE");
        watch.requireEnd(name);
      },
      stop: watch.stop,
    },
    {
      connected: (name) =>
        new Promise<void>((resolve) => watch.whenConnected(name, resolve)),
      closed: async (name) => {
        await new Promise<void>((resolve) => watch.whenOver(name, resolve));
        watch.requireEnd(name);
      },
      stop: watch.stop,
    }
  );
}
