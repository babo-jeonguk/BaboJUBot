import { spawn } from "node:child_process";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  protocolBreakExit,
  unnamedStart,
  type FakeSupervisor,
} from "./fake-supervisor-support.ts";
import {
  MessageReader,
  encodeMessage,
  supervisorProtocol,
} from "./supervised.ts";
import { testFolders } from "./test-folders.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 가짜 실행기가 끝나고 통로가 닫힐 때까지. */
    FAKE_SUPERVISOR_CLOSE: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });
const program = fileURLToPath(
  new URL("./fake-supervisor-support.ts", import.meta.url)
);
const hello = `babojubot-supervisor ${supervisorProtocol} - -`;
const answering: FakeSupervisor = {
  answers: ["ok PID"],
  ending: {
    kind: "when-stopped",
    replies: ["ended"],
    exitCode: 0,
    lingerMs: 0,
  },
};

/** 가짜 실행기를 띄워 `sent`를 통로에 쓰고, 끝난 뒤 그 끝과 들은 메시지를 돌려준다. */
async function talk(config: FakeSupervisor, sent: readonly Buffer[]) {
  const child = owner.ownChild(() =>
    // Windows의 "pipe"는 자식 쪽이 동기 핸들이라 가짜의 쓰기가 다음 입력이 올 때까지 끝나지 않는다. 다른 OS에서는 둘이 같다.
    spawn(process.execPath, [program, JSON.stringify(config)], {
      stdio: ["ignore", "ignore", "inherit", "overlapped"],
    })
  );
  const control = child.stdio[3] as Duplex;
  const reader = new MessageReader();
  const heard: string[] = [];
  control.on("data", (chunk: Buffer) => heard.push(...reader.push(chunk)));
  const closed = owner.observe(child, "close");
  for (const bytes of sent) control.write(bytes);
  const [code] = await owner.wait(closed, "FAKE_SUPERVISOR_CLOSE");
  return { code, heard, pid: child.pid };
}

const framed = (...texts: string[]) => texts.map(encodeMessage);

// 서버가 실제로 보내는 요청을 같은 해석기로 읽어 답한다.
it("answers the start the server sends and its stop", async () => {
  const { code, heard, pid } = await talk(
    answering,
    framed("env A=1=2", "marker m", "recorded 7 99", "start", "stop 100")
  );
  expect({ code, heard }).toEqual({
    code: 0,
    heard: [hello, `ok ${pid}`, "ended"],
  });
});

// 끝을 고른 뒤의 명령은 그 끝을 바꾸지 않는다. 한 조각에 담아, 답이 다 나가기 전에 다음 명령이 읽힌다.
it.each<{ when: string; ending: FakeSupervisor["ending"]; sent: string[] }>([
  {
    when: "it has answered the start",
    ending: { kind: "after-answering" },
    sent: ["start", "stop 100"],
  },
  {
    when: "it has answered the stop",
    ending: {
      kind: "when-stopped",
      replies: ["ended"],
      exitCode: 0,
      lingerMs: 0,
    },
    sent: ["start", "stop 100", "hello there"],
  },
])("keeps the end it chose once $when", async ({ ending, sent }) => {
  const { code } = await talk({ answers: ["ok PID"], ending }, [
    Buffer.concat(framed(...sent)),
  ]);
  expect(code).toBe(0);
});

// 서버가 첫 메시지를 읽기 전에 시작을 청해도, 약속을 어긴 실행기의 끝은 서버의 강제 종료여야 한다. 스스로 끝나면 둘이 경합한다.
it("is still there after the start when only its first message is wrong", async () => {
  const { code, heard } = await talk(unnamedStart, framed("start", "stop 100"));
  expect({ code, heard }).toEqual({
    code: 0,
    heard: [unnamedStart.hello, "ended"],
  });
});

// 아는 요청 밖의 메시지, 깨진 틀, 틀린 차례는 따로 정한 끝으로 알린다(시험이 그것을 약속 위반으로 본다).
it.each([
  { shape: "an unknown request", sent: framed("hello there") },
  { shape: "an environment entry without a name", sent: framed("env =1") },
  { shape: "a stop before the start", sent: framed("stop 100") },
  {
    shape: "a stop without a whole number",
    sent: framed("start", "stop soon"),
  },
  { shape: "a second start", sent: framed("start", "start") },
  { shape: "a broken frame", sent: [Buffer.from("05:start,")] },
])("ends with its own code on $shape", async ({ sent }) => {
  const { code } = await talk(answering, sent);
  expect(code).toBe(protocolBreakExit);
});
