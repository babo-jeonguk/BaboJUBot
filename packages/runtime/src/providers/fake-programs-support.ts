import { present } from "@babojubot/contracts/testing";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { combinedParts } from "@babojubot/contracts";
import { realClock, runCommand } from "@babojubot/process";
import { FakeFault, type FakeFaultDetail } from "@babojubot/process/fake-end";
import {
  FakeProgramBroken,
  fakePrograms,
  type FakePrograms,
} from "@babojubot/process/fake-program";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { failureOf, runSuiteSetup } from "@babojubot/process/testing";
import { stageTierMs, testedRoundsOn } from "@babojubot/process/test-support";
import { beforeAll, expect } from "vitest";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 가짜의 고장을 적을 폴더가 만들어지기까지. */
    FAKE_RECORDS_FOLDER: Record<string, never>;
    /** 고장 날 가짜 하나가 끝나기까지. */
    BROKEN_FAKE_RUN: Record<string, never>;
  }
}

/** 이 패키지의 시험이 외부 프로그램 대신 띄우는 가짜(`test-fixtures`). */
export type FakeProgram =
  | "acp-simulator.ts"
  | "antigravity-simulator.mjs"
  | "claude-cost-state.synthetic.mjs"
  | "claude-orphan.synthetic.mjs"
  | "claude-relay.mjs"
  | "claude-simulator.mjs"
  | "codex-peer.synthetic.mjs"
  | "codex-refresh.mjs"
  | "codex-relay.mjs"
  | "codex-simulator.mjs"
  | "fake-docker.mjs"
  | "fake-docker-images.ts"
  | "fake-docker-leftover.ts"
  | "login-pty.mjs"
  | "mount-scan.ts"
  | "opencode-simulator.mjs"
  | "quirky-cli.synthetic.mjs"
  | "replay.mjs";

/** 가짜 하나를 띄우는 명령. 가짜의 인자는 부르는 쪽이 뒤에 붙인다. */
export type LaunchFake = {
  (name: FakeProgram): [string, ...string[]];
  /** 시험이 써 둔 가짜의 파일을 띄운다. */
  written: FakePrograms;
};

const launching = (command: FakePrograms): LaunchFake =>
  Object.assign(
    (name: FakeProgram) => command(path.resolve("test-fixtures", name)),
    { written: command }
  );

/** 시험이 써 두는 가짜(ES 모듈)의 첫 줄. 0 아닌 코드로 끝나는 외부 프로그램은 `endActed`로 연기한다. */
export const actedEndImport = `import { endActed } from ${JSON.stringify(
  pathToFileURL(
    createRequire(import.meta.url).resolve("@babojubot/process/fake-end")
  ).href
)};`;

/**
 * 시험 파일이 가짜를 띄우는 입구. 가짜가 고장 나면 그 시험이 실패한다(`fakePrograms`). 고장을 적는 폴더는 파일의 시험이 함께 쓰고 파일
 * 끝에 지운다: 시험마다 지우면 그 상한이 시험마다의 정리 상한에 더해진다. 시험의 소유자를 만든 뒤 시험 밖에서 부른다.
 */
export function runtimeFakes(
  owner: Parameters<typeof fakePrograms>[0]
): LaunchFake {
  let records: string | undefined;
  // 준비가 돌려준 지우기를 러너가 파일 끝에 부른다.
  beforeAll(() =>
    runSuiteSetup(async (suite) => {
      records = await suite.within(
        suite.make("babojubot-fake-records-"),
        "FAKE_RECORDS_FOLDER"
      );
    })
  );
  return launching(
    fakePrograms(owner, () =>
      present(
        records,
        "the records of the fake programs (launch them in a test)"
      )
    )
  );
}

/** 시험 안에서 그 소유자의 폴더에 고장을 적는 입구. 시험 대상 회차와, 소유자만 받는 도움이 쓴다. */
export const ownedFakes = (owner: Parameters<typeof fakePrograms>[0]) =>
  launching(fakePrograms(owner));

/** 가짜가 읽을 기록이나 시험이 만든 코드가 가져올 모듈의 경로. 가짜를 띄우는 데는 쓰지 못한다. */
export const fixtureFile = (
  name: `${string}.json` | "fixture-point.ts" | "mount-scan.ts"
) => path.resolve("test-fixtures", name);

type BrokenRun = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  failures: unknown[];
};

/**
 * 가짜 하나를 시험 대상 회차에서 한 번 띄우고 그 끝과 그 회차의 실패를 받는다. 가짜가 받지 않을 일을 고장으로 알리는지 볼 때만 쓰고,
 * `faultOf`로 견준다.
 */
export async function brokenRun(
  outer: Pick<TieredOwner, "nest">,
  name: FakeProgram,
  args: readonly string[]
): Promise<BrokenRun> {
  const rounds = testedRoundsOn(outer, realClock, "process");
  const [command, ...watched] = ownedFakes(rounds.owner)(name);
  const { code, signal } = await rounds.owner.step(
    "BROKEN_FAKE_RUN",
    (stopped) =>
      runCommand(command, [...watched, ...args], {
        limitMs: stageTierMs.step,
        signal: stopped,
        clock: realClock,
      }),
    { cancel: { endMs: stageTierMs.step } }
  );
  const failures = (await rounds.settle()).flatMap(combinedParts);
  return { exitCode: code, signal, failures };
}

/** 가짜가 이 고장 하나를 던져 끝난 `brokenRun`인지 보는 비교 값. `causeCode`는 그 고장이 품은 원인의 code다. */
export const faultOf = (
  program: FakeProgram,
  args: readonly string[],
  detail: FakeFaultDetail,
  causeCode?: string
) => ({
  exitCode: 1,
  signal: null,
  failures: [
    failureOf(FakeProgramBroken, {
      detail: {
        code: "FAKE_PROGRAM_BROKEN",
        program,
        args,
        exitCode: 1,
        origin: "unhandledRejection",
      },
      cause: failureOf(FakeFault, {
        detail,
        ...(causeCode !== undefined && {
          cause: expect.objectContaining({ code: causeCode }),
        }),
      }),
    }),
  ],
});
