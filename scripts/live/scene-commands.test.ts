import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isDisconnect } from "@babojubot/contracts";
import { realClock, type Clock } from "@babojubot/process";
import { LifelineFailure } from "@babojubot/process/lifelines";
import { ownedTest } from "@babojubot/process/owned-test";
import {
  acquireClosable,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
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
  new URL("./test-fixtures/scene-command.ts", import.meta.url)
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
    // 답과 끝을 상한 하나 안에서 기다린다. 말을 듣는 명령의 타이머는 먼저 지워진다.
    for (const limits of [[commandLimitMs, commandLimitMs], [commandLimitMs]])
      await owner.wait(
        owner.observe(clock.whenOnlyScheduled(...limits), "the limit timers"),
        "FAKE_TIMER_SET"
      );
    clock.advance(commandLimitMs);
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

/** 명령 대신 이 시험이 직접 여는 연결. 아직 이름을 대지 않았다. */
async function rawCommand(owner: TieredOwner, { line }: SceneCommand) {
  const [port, name] = line.split(" ").slice(-2);
  const socket = acquireClosable(
    owner,
    () => net.connect(Number(port), "127.0.0.1"),
    "a command's connection"
  );
  socket.on("error", (error) => {
    if (!isDisconnect(error)) throw error;
  });
  await owner.wait(owner.observe(socket, "connect"), "SCENE_COMMAND_CONNECTED");
  return {
    socket,
    /** 이름을 대고, 장면이 그것을 안 뒤에 돌아온다. */
    greet: async () => {
      const known = owner.observe(socket, "data");
      socket.write(`hello ${name}\n`);
      await owner.wait(known, "SCENE_COMMAND_CONNECTED");
    },
  };
}

// 서버와 함께 막 끝난 명령이다. 끊은 뒤 틈 없이 `end`를 불러, 장면은 그 닫힘을 아직 처리하지 못한 채 묻는다.
ownedTest(
  "a command that ended just before the end was asked for is ended, not a failure",
  "quick",
  async (owner) => {
    const commands = await listening(owner);
    const { socket, greet } = await rawCommand(owner, commands.ask(60));
    await greet();
    const ends = await owner.step("SCENE_COMMANDS_ENDED", () => {
      socket.destroy();
      return commands.end();
    });
    assert.deepEqual(ends, { seen: 1, ended: 1, left: 0, failures: [] });
  }
);

// 먼저 시킨 명령이 정리하는 사이에 이름을 대면, 그 이름은 이미 본 명령의 앞에 놓인다.
ownedTest(
  "a command that comes in during the end is the one told as unknown, not one already seen",
  "quick",
  async (owner) => {
    const clock = manualClock();
    const commands = await listening(owner, clock);
    const late = commands.ask(60);
    const seen = commands.ask(60);
    // 서버는 연결을 온 차례대로 받으므로, 뒤에 온 명령의 이름을 알았으면 이 연결도 이미 받았다.
    const { greet } = await rawCommand(owner, late);
    await run(owner, seen, "deaf");
    const ending = owner.observe(commands.end(), "the end of the commands");
    await greet();
    clock.advance(commandLimitMs);
    const ends = await owner.wait(ending, "SCENE_COMMANDS_ENDED");
    assert.equal(ends.seen, 2);
    assert.deepEqual(
      ends.failures.flatMap((failure) =>
        failure instanceof LifelineFailure ? [failure.detail] : []
      ),
      [{ code: "CUT_BY_TEST", name: `${late.name}#1` }]
    );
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
