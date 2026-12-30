import path from "node:path";
import { expect, it } from "vitest";
import { present } from "@babojubot/contracts/testing";
import { runCommand, realClock } from "@babojubot/process";
import { fakePrograms } from "@babojubot/process/fake-program";
import { testFolders, needs } from "@babojubot/process/testing";
import {
  endsItselfBy,
  python3,
  stageTierMs,
} from "@babojubot/process/test-support";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** OpenCode를 대신 띄운 프로그램이 끝나기까지. */
    OPENCODE_WRAPPER_RUN: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });
const launchFake = fakePrograms(owner);
const python = python3();

/** 가짜 모델에 묶어 띄운 프로그램의 끝을 실제 OpenCode 시험의 제품이 받는 모습. */
async function endOf(program: readonly string[]) {
  const [name, ...args] = program;
  const [command, ...wrapper] = launchFake(
    path.resolve("test/fixtures/opencode-local-model.mjs")
  );
  const { code, signal } = await owner.step(
    "OPENCODE_WRAPPER_RUN",
    (stopped) =>
      runCommand(
        command,
        [
          ...wrapper,
          present(name, "the program"),
          "http://127.0.0.1:9/v1",
          ...args,
        ],
        { limitMs: stageTierMs.step, signal: stopped, clock: realClock }
      ),
    { cancel: { endMs: stageTierMs.step } }
  );
  return { code, signal };
}

it("ends with the code of the program it started", async () => {
  expect(await endOf([process.execPath, "-e", "process.exit(3)"])).toEqual({
    code: 3,
    signal: null,
  });
});

it(
  "tells a signal that ended the program it started as a code",
  needs(python),
  async () => {
    expect(
      await endOf(endsItselfBy(present(python.value, "python"), "SIGTERM"))
    ).toEqual({
      code: 143,
      signal: null,
    });
  }
);
