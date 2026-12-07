import { EventEmitter, once } from "node:events";
import net from "node:net";
import { fileURLToPath } from "node:url";
import type { Acquire, AcquiredWithin } from "./acquire-types.ts";
import { acquireListener } from "./test-cleanup.ts";
import { within } from "./test-support.ts";

/** 연결이 오기·닫히기를 기다리는 기본 상한(`connected`·`closed`). 러너 시한은 이 이름으로 센다. */
export const lifelineWaitMs = 10_000;

/** 시험 프로그램 안에서 연결을 쥐는 실제 파일. */
const holder = fileURLToPath(
  new URL("../test-fixtures/lifeline.mjs", import.meta.url)
);

/**
 * 시험이 띄운 프로그램이 살아 있는지를 번호(pid)가 아니라 그 프로그램이 쥔 연결로 본다(#259).
 * 프로그램은 시작하자마자 이 서버에 연결해 자기 이름을 보내고 연결을 쥔 채 돈다. 프로그램이 끝나면 운영체제가 연결을 닫으므로,
 * 닫힘은 그 프로그램이 끝났다는 뜻이다. 번호는 끝난 뒤 다른 프로그램에 다시 쓰일 수 있어(Windows는 특히 빠르다) 나중에 다시
 * 신호 0으로 보면 "살아 있음"으로 잘못 볼 수 있지만, 연결은 그 프로그램에만 묶인다. Node.js의 연결은 자식에게 물려주지 않는다.
 * 서버에 연결 처리기를 달고, 돌려준 함수가 들은 포트로 그 연결들을 보는 도움을 만든다.
 */
function watchLifelines(server: net.Server) {
  /** 이름 → 그 연결. 닫히면 `closed`가 이행한다. */
  const lines = new Map<string, { open: boolean; closed: Promise<void> }>();
  /** 이름이 온 사건(`line:<이름>`). 기다리는 쪽은 그 사건을 기다린다(이름마다 기다리는 쪽이 여럿이어도 모두 받는다). */
  const arrivals = new EventEmitter();
  server.on("connection", (socket) => {
    let buffer = "";
    // 끝난 프로그램의 연결은 Windows에서 재설정(ECONNRESET)으로 끝난다. 닫힘으로 다루고 오류는 그 신호로만 본다.
    socket.on("error", () => socket.destroy());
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
  return (port: number) => ({
    port,
    /**
     * 연결을 쥐는 실제 파일(`test-fixtures/lifeline.mjs`)의 경로. 파일로 된 시험 프로그램(가짜 CLI)은 이 파일을 불러 그 `hold(port,
     * name, then)`을 직접 부른다. 같은 프로그램이 여럿 뜨면 이름에 자기 번호를 붙여 서로 구별한다.
     */
    module: holder,
    /**
     * 프로그램 안에 넣는 JavaScript 문장. 연결을 쥐는 일은 실제 파일(`test-fixtures/lifeline.mjs`)이 맡고, 이 문장은 그 파일을
     * 불러 부르기만 한다: 이 서버에 연결해 이름을 보내고 연결을 쥐며, 서버가 이름을 받았다고 답하면 `then`을 실행한다(그 뒤로는
     * 이 프로그램이 끝나면 닫힘이 반드시 보인다). 동기 `require`로 부르므로 CommonJS(`node -e`)와 ES 모듈 모두에서 돈다.
     */
    hold: (name: string, then = "") =>
      `{ process.getBuiltinModule("node:module").createRequire(${JSON.stringify(holder)})(${JSON.stringify(holder)}).hold(${port}, ${JSON.stringify(name)}, () => { ${then} }); }`,
    /** `name`의 연결이 왔을 때까지 기다린다. */
    connected: (name: string, ms = lifelineWaitMs) =>
      within(connected(name), ms, `${name} did not connect`),
    /** `name`의 프로그램이 끝나 연결이 닫힐 때까지 기다린다. 연결이 온 적이 없으면 그것부터 기다린다. */
    closed: async (name: string, ms = lifelineWaitMs) =>
      within(
        connected(name).then(() => lines.get(name)!.closed),
        ms,
        `${name} is still running`
      ),
    /** 지금 그 연결이 열려 있는가(그 프로그램이 아직 돈다). 연결이 온 적이 없으면 던진다. */
    open: (name: string) => {
      const line = lines.get(name);
      if (!line) throw new Error(`${name} never connected`);
      return line.open;
    },
    /** 연결이 온 모든 이름. */
    names: () => [...lines.keys()],
  });
}

/**
 * 소유자의 획득 입구로 얻는 lifelines(`watchLifelines`). 서버는 듣기 시도부터 닫힘까지를 소유자가 얻는다(`acquireListener`): 듣기를
 * 기다리는 상한이 먼저 끝나도 그 뒤에 들은 서버는 정리가 닫고, 놓기는 받은 연결(이름을 보내지 않은 연결 포함)을 먼저 끊는다. 시험
 * 중간에 닫으려면 소유자의 `end(lifelines.server)`(#270 PR 5). 듣기를 기다리는 상한은 `acquireListener`의 것(`listening.listenMs`)이다.
 */
export async function acquireLifelines(
  owner: {
    acquire: Acquire;
    within: AcquiredWithin;
  },
  listening?: Parameters<typeof acquireListener>[4]
) {
  let watch!: ReturnType<typeof watchLifelines>;
  const server = await acquireListener(
    owner,
    () => {
      const created = net.createServer();
      watch = watchLifelines(created);
      return created;
    },
    { port: 0, host: "127.0.0.1" },
    "the lifeline server",
    listening
  );
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("the lifeline server has no port");
  return { ...watch(address.port), server };
}

/** lifelines로 프로그램의 삶을 보는 도움(닫기 없이). */
export type LifelineWatch = ReturnType<ReturnType<typeof watchLifelines>>;
