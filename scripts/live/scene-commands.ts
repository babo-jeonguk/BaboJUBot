import { once } from "node:events";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { failureCode, invariantBroken } from "@babojubot/contracts";
import type { Clock } from "@babojubot/process";
import { watchLifelines } from "@babojubot/process/lifelines";

export const busyScript = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "busy.mjs"
);

/** 물음의 답이나 끝내라는 말 뒤의 끝을 기다리는 상한. */
export const commandLimitMs = 10_000;

type CommandProblem = "COMMAND_SILENT" | "COMMAND_NOT_ENDED";

/** 명령이 물음에 답하지 않았거나(`COMMAND_SILENT`), 끝내라는 말 뒤에도 끝나지 않았다(`COMMAND_NOT_ENDED`). */
export class SceneCommandFailure extends Error {
  override readonly name = "SceneCommandFailure";
  readonly code: CommandProblem;
  readonly command: string;
  constructor(code: CommandProblem, command: string) {
    super(
      code === "COMMAND_SILENT"
        ? `${command} neither answered nor ended within ${commandLimitMs / 1000}s`
        : `${command} did not end within ${commandLimitMs / 1000}s after it was told to`
    );
    this.code = code;
    this.command = command;
  }
}

/** 본 명령(`seen`) 가운데 끝난 수와 아직 도는 수. 어느 쪽인지 모르는 것은 그 까닭이 `failures`에 있다. */
export type CommandsLook = {
  seen: number;
  ended: number;
  left: number;
  failures: unknown[];
};

type CommandState = "ended" | "left" | { failure: unknown };

export type SceneCommand = { name: string; line: string };

export type SceneCommands = {
  /** 듣기 시작한다. `ask`보다 먼저 끝나야 한다. */
  ready: () => Promise<void>;
  /** 모델에게 시킬 명령 하나. 모델은 그것을 몇 번이고 띄울 수 있다. */
  ask: (seconds: number) => SceneCommand;
  /** 그 명령이 지금까지 뜬 것들. 연결하지 못한 것은 여기 없다. */
  runs: (command: SceneCommand) => string[];
  /** 지금 묻고 답을 받는다. */
  look: (runs: readonly string[]) => Promise<CommandsLook>;
  /** 남은 명령에 끝내라고 하고 끝을 본 뒤 듣기를 그친다. `left`는 들어올 때 돌던 수다. */
  end: () => Promise<CommandsLook>;
};

/** 장면이 시킨 명령을 그 명령이 쥔 연결로 본다. 명령을 띄운 CLI 자체는 보지 않는다. */
export function sceneCommands(timers: Clock): SceneCommands {
  const server = net.createServer();
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  const lines = watchLifelines(server);
  const names: string[] = [];

  /** 일어나면 참, 상한이 먼저면 거짓이다. */
  const inTime = (when: (fire: () => void) => void) =>
    new Promise<boolean>((resolve) => {
      const timer = timers.setTimeout(() => resolve(false), commandLimitMs);
      when(() => {
        timers.clearTimeout(timer);
        resolve(true);
      });
    });

  /** 지금 묻는다: 답하면 돌고(`left`), 연결을 닫았으면 끝났다. */
  const stateOf = async (run: string): Promise<CommandState> => {
    const ask = lines.ask(run);
    if (!(await inTime((fire) => lines.whenAnswered(run, ask, fire))))
      return { failure: new SceneCommandFailure("COMMAND_SILENT", run) };
    return lines.answered(run, ask) ? "left" : endOf(run);
  };
  const statesOf = (runs: readonly string[]) => Promise.all(runs.map(stateOf));

  function endOf(run: string): CommandState {
    try {
      lines.requireEnd(run);
      return "ended";
    } catch (failure) {
      return { failure };
    }
  }

  const stop = async (run: string): Promise<CommandState> => {
    lines.stop(run);
    return (await inTime((fire) => lines.whenOver(run, fire)))
      ? endOf(run)
      : { failure: new SceneCommandFailure("COMMAND_NOT_ENDED", run) };
  };

  const allRuns = () => names.flatMap(lines.arrivedAs);

  return {
    ready: async () => {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
    },
    ask: (seconds) => {
      const address = server.address();
      if (address === null || typeof address === "string")
        invariantBroken("the scene does not listen for its commands yet");
      const name = `command-${names.length + 1}`;
      names.push(name);
      lines.reserve(name, true);
      return {
        name,
        line: `node ${busyScript} ${seconds} ${address.port} ${name}`,
      };
    },
    runs: ({ name }) => lines.arrivedAs(name),
    look: async (runs) => counted(await statesOf(runs)),
    end: async () => {
      const closed = server.listening ? once(server, "close") : undefined;
      if (closed) server.close();
      const runs = allRuns();
      const before = await statesOf(runs);
      const ends = await Promise.all(runs.map(stop));
      for (const socket of sockets) socket.destroy();
      await closed;
      // 정리하는 사이에 들어온 명령은 여기서 연결이 끊겼으므로 끝을 모른다.
      const late = allRuns().slice(runs.length).map(endOf);
      const { ended, failures } = counted([
        // 끝은 봤어도 들어올 때 답하지 않은 명령은 돌고 있었는지 모른다.
        ...ends.map((end, at) =>
          end === "ended" && before[at] !== "left" ? before[at]! : end
        ),
        ...late,
      ]);
      return {
        seen: runs.length + late.length,
        ended,
        left: counted(before).left,
        failures: [...failures, ...lines.faults()],
      };
    },
  };
}

function counted(answers: readonly CommandState[]): CommandsLook {
  return {
    seen: answers.length,
    ended: answers.filter((answer) => answer === "ended").length,
    left: answers.filter((answer) => answer === "left").length,
    failures: answers.flatMap((answer) =>
      typeof answer === "string" ? [] : [answer.failure]
    ),
  };
}

/** 본 명령이 모두 끝났는가. 하나도 보지 못했으면 끝난 것이 아니라 보지 못한 것이다. */
export const commandsEnded = ({ seen, left, failures }: CommandsLook) =>
  seen > 0 && left === 0 && failures.length === 0;

/** 한 번 본 결과의 증거 값: 확인하지 못한 것마다 그 code와 원인의 code(원인이 없으면 `null`). */
export const commandsEvidence = ({
  seen,
  ended,
  left,
  failures,
}: CommandsLook) => ({
  seen,
  ended,
  left,
  failures: failures.map((failure) => ({
    code: failureCode(failure),
    cause:
      failure instanceof Error && failure.cause !== undefined
        ? failureCode(failure.cause)
        : null,
  })),
});
