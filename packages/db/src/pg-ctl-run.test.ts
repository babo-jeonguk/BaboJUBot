import path from "node:path";
import type { BoundedRun } from "@babojubot/process";
import {
  callArming,
  type TieredArmingOwner,
} from "@babojubot/process/call-arming";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { expect, it, vi } from "vitest";
import { EmbeddedPostgresFailure, isRunning } from "./embedded.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** pg_ctl 결과를 대역으로 낸 상태 묻기 하나. */
    PG_CTL_STATUS: Record<string, never>;
  }
}

/** `result`를 pg_ctl의 결과로 낸다. 무장하지 않은 호출은 실제 명령을 돌린다. */
type RunArming = { result: BoundedRun };
const runs = callArming<RunArming, TieredArmingOwner>();

vi.mock("@babojubot/process", async (importOriginal) => {
  const real = await importOriginal<typeof import("@babojubot/process")>();
  return {
    ...real,
    runCommand: async (...args: Parameters<typeof real.runCommand>) => {
      const arming = runs.current();
      return arming ? arming.result : real.runCommand(...args);
    },
  };
});

const owner = testFolders({ tier: "process" });

// 신호로 끝났거나 끝난 모양을 모르는 pg_ctl은 답한 것이 아니다: 어떤 종료 code로도 바꿔 읽지 않는다.
it.each<{ case: string; signal: NodeJS.Signals | null }>([
  { case: "a signal", signal: "SIGTERM" },
  { case: "neither an exit code nor a signal", signal: null },
])(
  "refuses to read a pg_ctl that ended by $case as an answer",
  async ({ signal }) => {
    const result: BoundedRun = {
      code: null,
      signal,
      killed: false,
      stdout: "",
      stderr: "",
    };
    const refused = await owner.step("PG_CTL_STATUS", () =>
      runs
        .run({ result }, () => isRunning("pg_ctl", path.sep), owner)
        .then(
          () => undefined,
          (error: unknown) => error
        )
    );
    expect(refused).toEqual(
      failureOf(EmbeddedPostgresFailure, {
        detail: { code: "EMBEDDED_PG_CTL_NO_EXIT", command: "status", signal },
      })
    );
  }
);
