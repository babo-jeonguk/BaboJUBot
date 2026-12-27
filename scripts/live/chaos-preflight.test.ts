import assert from "node:assert/strict";
import { treeRunEndMs, reportAfter } from "@babojubot/process/test-cleanup";
import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  OutputOpenAfterEnd,
  prepareSupervisor,
  runTree,
  TreeLaunchRefused,
} from "@babojubot/process";
import { ownedTest } from "@babojubot/process/owned-test";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { entryState } from "@babojubot/process/test-support";
import { preflight } from "./chaos-preflight.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 사전 확인 하나: 프로그램 한 번과 임시 홈 지우기. */
    CHAOS_PREFLIGHT: Record<string, never>;
  }
}

/** 사전 확인이 쓰고 지울 임시 홈. */
async function madeHome(owner: TieredOwner) {
  const folder = await owner.within(
    owner.make("chaos-preflight-"),
    "SCRIPT_TEST_FOLDER"
  );
  const home = path.join(folder, "home");
  mkdirSync(home);
  return home;
}

/** `code`를 도는 가짜 확인 프로그램으로 사전 확인을 한다. */
async function checked(
  owner: TieredOwner,
  code: string,
  run: typeof runTree = runTree
) {
  const home = await madeHome(owner);
  const result = await owner.step(
    "CHAOS_PREFLIGHT",
    async (signal) => {
      await prepareSupervisor();
      return preflight({
        home,
        signal,
        program: [process.execPath, "-e", code],
        run,
      });
    },
    { cancel: { endMs: reportAfter(treeRunEndMs) } }
  );
  return { result, home, homeIs: entryState(home) };
}
const answering = (readiness: unknown) =>
  `console.log(${JSON.stringify(JSON.stringify(readiness))})`;

ownedTest(
  "a ready answer passes and its home is removed",
  "process",
  async (owner) => {
    const { result, homeIs } = await checked(
      owner,
      answering({ status: "ready", reason: null })
    );
    assert.deepEqual(result, { readiness: "ready" });
    assert.equal(homeIs, "absent");
  }
);

for (const [what, code, why] of [
  [
    "an answer that is not ready",
    answering({ status: "unknown", reason: "credentials_unverified" }),
    "unknown, credentials_unverified",
  ],
  ["an answer that cannot be read", answering("ready"), "읽을 수 없는 답"],
  ["a program that fails", "process.exit(7)", "끝: 7"],
  [
    "an answer with more output than is read",
    `${answering({ status: "ready", reason: null })}; console.log(" ".repeat(64 * 1024))`,
    "끊음: output",
  ],
] as const)
  ownedTest(
    `${what} stops the scenes, and its home is removed because the program ended`,
    "process",
    async (owner) => {
      const { result, homeIs } = await checked(owner, code);
      assert.deepEqual(result, {
        problem: `무료 모델을 확인하지 못함(${why})`,
      });
      assert.equal(homeIs, "absent");
    }
  );

ownedTest(
  "a program whose end was not confirmed stops the scenes and keeps its home",
  "process",
  async (owner) => {
    const { result, home, homeIs } = await checked(owner, "", () =>
      Promise.reject(new OutputOpenAfterEnd(10))
    );
    assert.deepEqual(result, {
      problem: `확인이 띄운 프로그램의 끝을 확인하지 못함(OutputOpenAfterEnd), 임시 홈을 남김(${home})`,
    });
    assert.equal(homeIs, "present");
  }
);

ownedTest(
  "a refused launch is passed on as it is, and its home is removed because nothing was started",
  "process",
  async (owner) => {
    const home = await madeHome(owner);
    const refused = new TreeLaunchRefused({
      code: "FOREIGN_MARKER",
      variable: "FAKE",
      reason: "the fake launcher refused",
    });
    await owner.step(
      "CHAOS_PREFLIGHT",
      (signal) =>
        assert.rejects(
          preflight({
            home,
            signal,
            program: [process.execPath],
            run: () => Promise.reject(refused),
          }),
          (error) => error === refused
        ),
      { cancel: { endMs: reportAfter(treeRunEndMs) } }
    );
    assert.equal(entryState(home), "absent");
  }
);
