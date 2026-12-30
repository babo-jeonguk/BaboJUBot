import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { present, TestEvidenceFailure } from "@babojubot/contracts/testing";
import {
  listeningAddress,
  prepareSupervisor,
  readCommand,
  realClock,
} from "@babojubot/process";
import {
  encodeMessage,
  MessageReader,
  shellLauncher,
} from "@babojubot/process/fake-program";
import {
  acquireListener,
  commandEndMs,
  pollFor,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 서버의 끝을 늦게 전하는 실행기를 준비하는 단계. */
    LATE_SUPERVISOR_MADE: Record<string, never>;
    /** 실행기가 시킨 대로 대표를 끝내고 알리기까지. */
    LATE_SUPERVISOR_LEADER_ENDED: Record<string, never>;
    /** 번호로 받은 프로그램들이 끝나기까지. */
    PROGRAMS_ENDED: Record<string, never>;
  }
}

const relay = fileURLToPath(
  new URL("../test-fixtures/late-server-end.ts", import.meta.url)
);

/**
 * 진짜 실행기 앞에 서서 서버의 끝을 `tellServerEnd`까지 전하지 않는 실행기. `file`을 `prepareSupervisor`에 준다. 시험이 끝나면
 * 연결이 닫혀 저절로 전해진다.
 */
export async function lateServerEnd(owner: TieredOwner): Promise<{
  file: string;
  /** Postgres를 띄운 실행기에 대표를 강제로 끝내게 하고, 끝났다는 알림을 기다린다. */
  endLeader: () => Promise<void>;
  tellServerEnd: () => void;
}> {
  const leaderEnded = owner.signal();
  let connection: net.Socket | undefined;
  const listener = await acquireListener(
    owner,
    () =>
      net.createServer((socket) => {
        connection = socket;
        const reader = new MessageReader();
        socket.on("data", (chunk) => {
          if (reader.push(chunk).includes("ended")) leaderEnded.fire();
        });
      }),
    { host: "127.0.0.1", port: 0 },
    "the test's end of the late supervisor"
  );
  const { port } = listeningAddress(listener);
  const folder = await owner.within(
    owner.make("babojubot-late-supervisor-"),
    "LATE_SUPERVISOR_MADE"
  );
  const file = path.join(folder, "supervisor");
  await owner.step("LATE_SUPERVISOR_MADE", async () => {
    const real = await prepareSupervisor({ clock: realClock });
    if (!real.ok)
      throw new TestEvidenceFailure(
        { code: "SETUP_FAILED", what: "the supervisor" },
        { cause: real.cause }
      );
    await fsp.writeFile(
      file,
      shellLauncher([process.execPath, relay, real.file, String(port)]),
      { mode: 0o700 }
    );
  });
  // Postgres가 준비됐으면 이미 연결했다: 중계는 Postgres의 시작을 전하기 전에 연결한다.
  const connected = () =>
    present(connection, "the connection of the late supervisor");
  return {
    file,
    endLeader: async () => {
      connected().write(encodeMessage("kill-leader"));
      await owner.wait(leaderEnded.arrived, "LATE_SUPERVISOR_LEADER_ENDED");
    },
    tellServerEnd: () => connected().destroy(),
  };
}

const lookLimitMs = 5_000;
/**
 * 번호의 프로그램이 모두 끝날 때까지 본다. 남의 자식이라 알리는 사건은 없다. `leader`는 실행기가 거두지 않아 끝난 채(Z) 남아 있어야 한다:
 * 그 줄이 있어야 조회가 답한 것이고, 나머지는 없거나 Z다.
 */
export const programsEnded = (
  owner: TieredOwner,
  { leader, others }: { leader: number; others: readonly number[] }
) =>
  owner.step(
    "PROGRAMS_ENDED",
    (signal) =>
      pollFor(
        async () => {
          const { stdout } = await readCommand(
            "ps",
            ["-o", "pid=,stat=", "-p", [leader, ...others].join(",")],
            { limitMs: lookLimitMs, maxOutputBytes: 10_000, clock: realClock }
          );
          const states = new Map(
            stdout
              .split("\n")
              .map((row) => row.trim().split(/\s+/))
              .map(([pid, state = ""]) => [Number(pid), state])
          );
          const own = present(states.get(leader), "the leader's own row");
          return (
            [own, ...others.map((pid) => states.get(pid) ?? "Z")].every(
              (state) => state.startsWith("Z")
            ) || undefined
          );
        },
        { intervalMs: 20, signal, timers: realClock }
      ),
    { cancel: { endMs: lookLimitMs + commandEndMs } }
  );
