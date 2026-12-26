import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { realClock, type Clock } from "@babojubot/process";
import { ownedTest } from "@babojubot/process/owned-test";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import {
  lineMatching,
  manualClock,
  OutputLines,
} from "@babojubot/process/test-support";
import {
  commandLimitMs,
  commandsEnded,
  commandsEvidence,
  sceneCommands,
  type SceneCommand,
} from "./scene-commands.ts";

/** 듣는 장면 하나. 시험이 끝내지 않았으면 놓기가 끝낸다. */
async function listening(owner: TieredOwner, timers: Clock = realClock) {
  const commands = owner.acquire(
    () => sceneCommands(timers),
    async (created, deadline) =>
      void (await deadline.within(created.end(), "SCENE_COMMANDS_ENDED")),
    "the scene commands"
  );
  await owner.step("SCENE_COMMANDS_READY", commands.ready);
  return commands;
}

const program = fileURLToPath(
  new URL("./test-fixtures/scene-command.mjs", import.meta.url)
);

/** 그 명령을 모델 대신 한 번 띄우고, 장면이 그것을 안 뒤에 돌려준다. */
async function run(
  owner: TieredOwner,
  { line }: SceneCommand,
  kind: "obeys" | "deaf" = "obeys"
) {
  const child = owner.ownChild(() =>
    spawn(process.execPath, [program, kind, ...line.split(" ").slice(-2)], {
      stdio: ["ignore", "pipe", "inherit"],
    })
  );
  const lines = new OutputLines({ child, output: "stdout" });
  await owner.wait(
    owner.observe(lines, "line", { until: lineMatching("ready") }),
    "SCENE_COMMAND_CONNECTED",
    { unless: owner.observe(lines, "end") }
  );
  return child;
}

ownedTest(
  "a command the model ran twice is followed as two, and both are ended",
  "quick",
  async (owner) => {
    const commands = await listening(owner);
    const command = commands.ask(60);
    const children = [await run(owner, command), await run(owner, command)];
    const runs = commands.runs(command);
    assert.equal(runs.length, 2);
    assert.deepEqual(
      await owner.step("SCENE_COMMANDS_LOOKED", () => commands.look(runs)),
      { seen: 2, ended: 0, left: 2, failures: [] }
    );
    const exits = children.map((child) => owner.observe(child, "exit"));
    assert.deepEqual(await owner.step("SCENE_COMMANDS_ENDED", commands.end), {
      seen: 2,
      ended: 2,
      left: 2,
      failures: [],
    });
    for (const exit of exits)
      assert.deepEqual(await owner.wait(exit, "SCRIPT_CHILD_EXIT"), [0, null]);
  }
);

ownedTest(
  "a command that ended by itself is ended, not left",
  "quick",
  async (owner) => {
    const commands = await listening(owner);
    const command = commands.ask(0);
    const [node, ...args] = command.line.split(" ");
    assert.equal(node, "node");
    const child = owner.ownChild(() =>
      spawn(process.execPath, args, { stdio: "ignore" })
    );
    assert.deepEqual(
      await owner.wait(owner.observe(child, "exit"), "SCRIPT_CHILD_EXIT"),
      [0, null]
    );
    const runs = commands.runs(command);
    assert.deepEqual(
      await owner.step("SCENE_COMMANDS_LOOKED", () => commands.look(runs)),
      { seen: 1, ended: 1, left: 0, failures: [] }
    );
  }
);

ownedTest(
  "a command that does not end keeps its failure while the other one is still ended",
  "quick",
  async (owner) => {
    const clock = manualClock();
    const commands = await listening(owner, clock);
    const deaf = commands.ask(60);
    const obeys = commands.ask(60);
    await run(owner, deaf, "deaf");
    const other = await run(owner, obeys);
    const otherExit = owner.observe(other, "exit");
    const ending = owner.observe(commands.end(), "the end of the commands");
    // 먼저 묻고(답하지 않는 명령의 상한), 그다음 끝내라고 한다(끝나지 않는 명령의 상한). 말을 듣는 명령의 타이머는 그 사이에 지워진다.
    for (const _limit of ["the answer", "the end"]) {
      for (const limits of [[commandLimitMs, commandLimitMs], [commandLimitMs]])
        await owner.wait(
          owner.observe(clock.whenOnlyScheduled(...limits), "the limit timers"),
          "FAKE_TIMER_SET"
        );
      clock.advance(commandLimitMs);
    }
    const ends = await owner.wait(ending, "SCENE_COMMANDS_ENDED");
    assert.deepEqual(commandsEvidence(ends), {
      seen: 2,
      ended: 1,
      left: 1,
      failures: [{ code: "COMMAND_NOT_ENDED", cause: null }],
    });
    assert.deepEqual(await owner.wait(otherExit, "SCRIPT_CHILD_EXIT"), [
      0,
      null,
    ]);
  }
);

test("commands nobody saw are not commands that ended", () => {
  const look = { seen: 0, ended: 0, left: 0, failures: [] };
  assert.equal(commandsEnded(look), false);
  assert.equal(commandsEnded({ ...look, seen: 1, ended: 1 }), true);
  assert.equal(commandsEnded({ ...look, seen: 1, left: 1 }), false);
  assert.equal(
    commandsEnded({ ...look, seen: 1, failures: [new Error("unknown")] }),
    false
  );
});
