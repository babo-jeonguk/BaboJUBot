import { spawn } from "node:child_process";
import { present } from "@babojubot/contracts/testing";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";
import { exitOf } from "./database-child-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 무관한 프로그램이 물음에 답하기까지. */
    UNRELATED_ANSWER: Record<string, never>;
  }
}

/** 잠금 파일에 번호가 적힐 무관한 프로그램. `answers`는 지금 새로 물어 그 물음의 답을 받는다: 이미 끝났으면 실패한다. */
export async function unrelatedProgram(
  owner: TieredOwner
): Promise<{ pid: number; answers: () => Promise<void> }> {
  // 생명선 서버를 따로 두면 실제 Postgres를 켜는 시험의 정리 상한을 넘어, 띄울 때 받은 통로로 묻는다.
  const child = owner.ownChild(() =>
    spawn(
      process.execPath,
      ["-e", `process.on("message", (asked) => process.send(asked));`],
      { stdio: ["ignore", "ignore", "ignore", "ipc"] }
    )
  );
  const exit = owner.observe(exitOf(child), "the unrelated program's exit");
  let asked = 0;
  const answers = async () => {
    const ask = ++asked;
    const answered = owner.signal();
    const hear = (answer: unknown) => {
      if (answer === ask) answered.fire();
    };
    child.on("message", hear);
    child.send(ask);
    await owner.wait(answered.arrived, "UNRELATED_ANSWER", {
      cap: stageTierMs.boot,
      unless: exit,
    });
    child.off("message", hear);
  };
  await answers();
  return {
    pid: present(child.pid, "the pid of the unrelated program"),
    answers,
  };
}
