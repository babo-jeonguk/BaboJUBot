import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { present, TestEvidenceFailure } from "@babojubot/contracts/testing";
import { pipeWriters } from "@babojubot/files";
import {
  listeningAddress,
  prepareSupervisor,
  realClock,
} from "@babojubot/process";
import {
  encodeMessage,
  MessageReader,
  shellLauncher,
} from "@babojubot/process/fake-program";
import { makeFifo } from "@babojubot/process/fifo";
import {
  acquireListener,
  pollFor,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-tiers";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 서버의 끝을 늦게 전하는 실행기를 준비하는 단계. */
    LATE_SUPERVISOR_MADE: Record<string, never>;
    /** 실행기가 시킨 대로 대표를 끝내고 알리기까지. */
    LATE_SUPERVISOR_LEADER_ENDED: Record<string, never>;
    /** Postgres만 물려받는 통로를 아무도 쥐지 않기까지. */
    PROGRAMS_LET_GO: Record<string, never>;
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
  /** Postgres만 물려받는 통로를 지금 쥔 프로그램이 있는지. 실행기는 이 통로를 쥐지 않는다. */
  programsHold: () => boolean;
  /** 그 통로를 아무도 쥐지 않기를 기다린다. */
  programsLetGo: () => Promise<unknown>;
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
  const real = await owner.step("LATE_SUPERVISOR_MADE", async () => {
    const prepared = await prepareSupervisor({ clock: realClock });
    if (!prepared.ok)
      throw new TestEvidenceFailure(
        { code: "SETUP_FAILED", what: "the supervisor" },
        { cause: prepared.cause }
      );
    return prepared.file;
  });
  const file = path.join(folder, "supervisor");
  // Postgres만 물려받는 통로다: 중계가 Postgres로 바뀔 셸에서 열게 하므로 실행기는 쥐지 않는다.
  const programs = path.join(folder, "programs");
  await makeFifo(owner, programs);
  const programsHold = () => {
    const seen = pipeWriters(programs);
    switch (seen.state) {
      case "held":
        return true;
      case "released":
        return false;
      case "missing":
      case "not-a-pipe":
      case "unreadable":
        throw new TestEvidenceFailure(
          { code: "SETUP_FAILED", what: "the pipe of the Postgres programs" },
          "cause" in seen ? { cause: seen.cause } : undefined
        );
    }
  };
  await owner.step("LATE_SUPERVISOR_MADE", () =>
    fsp.writeFile(
      file,
      shellLauncher([process.execPath, relay, real, String(port), programs]),
      { mode: 0o700 }
    )
  );
  // Postgres가 준비됐으면 이미 연결했다: 중계는 Postgres의 시작을 전하기 전에 연결한다.
  const connected = () =>
    present(connection, "the connection of the late supervisor");
  return {
    file,
    endLeader: async () => {
      connected().write(encodeMessage("kill-leader"));
      await owner.wait(leaderEnded.arrived, "LATE_SUPERVISOR_LEADER_ENDED");
    },
    programsHold,
    programsLetGo: () =>
      owner.step(
        "PROGRAMS_LET_GO",
        // 통로를 놓은 것을 알리는 사건은 없다.
        (signal) =>
          pollFor(() => (programsHold() ? undefined : true), {
            intervalMs: 20,
            signal,
            timers: realClock,
          }),
        { cancel: { endMs: stageTierMs.step } }
      ),
    tellServerEnd: () => connected().destroy(),
  };
}
