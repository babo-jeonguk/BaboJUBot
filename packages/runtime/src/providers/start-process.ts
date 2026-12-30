import { StringDecoder } from "node:string_decoder";
import {
  attemptEach,
  continueAfterFailure,
  failureCode,
  isDisconnect,
  orIfUnreadable,
  settled,
  invariantBroken,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import {
  knownProgramsEnded,
  launchTree,
  onlyOutsideLeft,
  requireSupervisor,
  unconfirmedEnd,
  withinOn,
  type Clock,
  type StartFailure,
  type TreeSignal,
} from "@babojubot/process";
import type { ContainerLaunch, ContainerLease } from "./container.ts";
import {
  dockerClientEnv,
  dockerRunArgs,
  reserveContainer,
} from "./container.ts";
import { inputCloseGraceMs, outputCloseLimitMs } from "./process.ts";
import { frameHandlingLimitMs, relayClosed } from "./run-limits.ts";
import { acceptLeftRun } from "./left-runs.ts";
import type { RecordedFolder } from "./owned-folder.ts";
import { runRecord } from "./recovery.ts";
import type { OpenRelay } from "./relay.ts";
import { RuntimeFailure } from "./runtime-failure.ts";

/** 메모리를 지키려고 이보다 긴 줄은 그 줄만 버린다. */
const defaultMaxLineLength = 64 * 1024 * 1024;
const unreadable = Symbol("unreadable");

/** 실행을 기록하는 연결 폴더와, 그 실행이 쓰는 폴더 모두. 빠뜨린 폴더는 실행이 남아 있어도 다음 시작이 지운다. */
export type RunPlace = {
  home: string;
  folders: readonly RecordedFolder[];
};

export function startProcess(options: {
  command: readonly [string, ...string[]];
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  record?: RunPlace;
  maxLineLength?: number;
  onFrame: (frame: unknown) => Promise<void>;
  /**
   * 프레임 말고 이 실행에서 받은 것의 처리. 프로그램이 끝난 뒤 한 번 묻고, `done`을 프레임의 처리와 같은 상한 안에서 함께 기다린다.
   * 상한이 지나면 프레임과 함께 `letGo`로 끊는다: 그 뒤에는 새로 넘기지 않고, 이미 넘긴 것의 처리는 `done`이 계속 기다린다.
   */
  alsoHandling?: () => { done: Promise<unknown>; letGo(): void } | undefined;
  container?: ContainerLaunch;
  clock: Clock;
}) {
  const { clock } = options;
  const maxLineLength = options.maxLineLength ?? defaultMaxLineLength;
  const container = options.container;
  const lease = container
    ? reserveContainer(container.settings, clock)
    : undefined;
  /** 컨테이너를 만드는 docker 명령(트리의 대표)이 끝나 더는 컨테이너를 만들 수 없다. 그 끝을 확인하지 못하면 그 원인으로 거절한다. */
  const creationClosed = Promise.withResolvers<void>();
  requireSupervisor();
  const relay = options.container?.settings.relay.open({
    identity: options.container.relay.identity,
    required: options.container.relay.required,
    inbound: options.container.relay.inbound !== undefined,
    recordHome: options.record?.home,
  });
  const launch = () => {
    const record =
      options.record &&
      runRecord(
        options.record.home,
        [...options.record.folders, ...(relay ? [relay.recorded] : [])],
        clock
      );
    if (!container || !lease || !relay)
      return {
        record,
        tree: launchTree({
          command: options.command,
          args: options.args,
          env: options.env,
          cwd: options.cwd,
          stdio: "pipe",
          record,
          clock,
        }),
      };
    const args = dockerRunArgs(container, {
      name: lease.name,
      cwd: options.cwd,
      env: { ...options.env, ...container.env },
      args: options.args,
      relay: relay.directory,
    });
    return {
      record,
      tree: lease.launch(
        () =>
          launchTree({
            command: container.settings.docker,
            args,
            env: dockerClientEnv({ ...options.env, ...container.env }),
            cwd: options.cwd,
            stdio: "pipe",
            record,
            clock,
          }),
        () => creationClosed.promise
      ),
    };
  };
  let launched: ReturnType<typeof launch>;
  try {
    launched = launch();
  } catch (error) {
    if (container)
      void container.settings.lateWork.run("unlaunched run cleanup", () =>
        releaseUnlaunched(relay, lease)
      );
    throw error;
  }
  const { tree } = launched;
  let finishWithoutLeader = () => {};
  /** 대표가 SIGKILL 뒤에도 끝나지 않아 끄기가 실패하면 대표의 끝을 기다리지 않고 그 실패로 정리한다. */
  const stopTree = () =>
    void settled(tree.stop()).then(() => {
      if (!leaderExited) finishWithoutLeader();
    });
  let broken = false,
    leaderExited = false;
  let startFailure: string | undefined, inputFailure: string | undefined;
  let startProblem: StartFailure | undefined;
  void tree.started.then((start) => {
    switch (start.kind) {
      case "running":
        return;
      case "not-started":
        // 시작 오류(ENOENT 등)는 경로·로그인 내용이 섞일 수 있어 문구 대신 짧은 이름만 남긴다.
        startFailure =
          start.error === undefined ? "start_failed" : failureCode(start.error);
        diagnostic(
          "error",
          "provider.program-not-started",
          "the program could not start",
          {
            fields: { failure: start.failure },
            ...(start.error !== undefined && { cause: start.error }),
          }
        );
        break;
      case "start-unknown":
        startFailure = "start_unknown";
        diagnostic(
          "error",
          "provider.program-start-unknown",
          "the supervisor ended without reporting whether the program started",
          { fields: { failure: start.failure } }
        );
        break;
    }
    broken = true;
    startProblem = start.failure;
  });
  relay?.ready.catch((error: unknown) => {
    diagnostic(
      "error",
      "relay.open-failed-run-stopped",
      "the isolated run relay could not open; stopping the program",
      { cause: error }
    );
    stopTree();
  });
  let closed = false,
    finished = false,
    skipping = false,
    buffer = "",
    /** 처리가 시한을 넘었다. 그 뒤의 프레임은 넘기지 않는다. */
    framesLeft = false,
    queue = Promise.resolve();
  const decoder = new StringDecoder("utf8");
  // 모르는 출력(안내문 등)은 건너뛴다. 프레임 처리 실패도 실행 시도를 끝내지 않는다.
  const deliver = (line: string) => {
    if (finished || !line.trim()) return;
    const frame = orIfUnreadable((): unknown => JSON.parse(line), unreadable);
    if (frame === unreadable) return;
    queue = queue
      .then(() => (framesLeft ? undefined : options.onFrame(frame)))
      .catch((error: unknown) => {
        diagnostic(
          "warn",
          "provider.frame-unhandled",
          "a protocol frame could not be handled",
          { cause: error }
        );
      });
  };
  let term: unknown;
  // 입력을 닫아 스스로 끝날 기회를 준 뒤에도 돌면 트리를 끈다. 대표가 그 전에 끝나면 남은 트리는 finish가 중계를 먼저 닫고 끈다.
  const end = () => {
    if (closed || term) return;
    tree.stdin.end();
    if (leaderExited) return;
    term = clock.setTimeout(stopTree, inputCloseGraceMs);
  };
  /** `failed`는 이 쓰기가 프로그램에 닿지 못했음을 알린다. 거짓을 돌려줄 때는 부르지 않는다. */
  const write = (frame: unknown, failed?: (cause: Error) => void) => {
    if (closed || tree.stdin.destroyed || tree.stdin.writableEnded)
      return false;
    tree.stdin.write(JSON.stringify(frame) + "\n", (error) => {
      if (error) failed?.(error);
    });
    return true;
  };
  // 프로그램이 끝나 입력이 끊긴 것(EPIPE)은 답이다. 그 밖의 쓰기 실패는 원인을 남긴다. 어느 쪽이든 입력은 실패로 본다.
  tree.stdin.on("error", (error) => {
    if (!isDisconnect(error))
      diagnostic(
        "warn",
        "provider.input-write-failed",
        "writing to the program's input failed",
        { cause: error }
      );
    broken = true;
    inputFailure ??= failureCode(error);
    end();
  });
  // 끝부분만 남긴다. 판단과 서버 진단에만 쓰고 공개 기록에 옮기지 않는다.
  let stderr = "";
  tree.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-8192);
  });
  tree.stdout.on("data", (chunk: Buffer) => {
    buffer += decoder.write(chunk);
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (skipping) skipping = false;
      else if (line.length <= maxLineLength) deliver(line);
    }
    if (buffer.length > maxLineLength) {
      buffer = "";
      skipping = true;
    }
  });
  const deliverRest = () => {
    const rest = buffer + decoder.end();
    buffer = "";
    if (!skipping && rest.length <= maxLineLength) deliver(rest);
  };
  const outputEnd = (stream: NodeJS.ReadableStream) =>
    new Promise<void>((resolve) => stream.once("close", () => resolve()));
  const { promise: exited, resolve: reportExit } =
    Promise.withResolvers<void>();
  const outputsClosed = Promise.all([
    outputEnd(tree.stdout),
    outputEnd(tree.stderr),
  ]);
  const done = new Promise<{
    code: number | null;
    /** 종료 코드로 끝났거나 끄기가 대표의 끝 없이 실패했으면 `null`이다. */
    signal: TreeSignal | null;
    broken: boolean;
    /** 이 실행의 폴더를 더 쓰는 것이 없음을 확인했다. 끝을 확인한 뒤의 `broken`(시작 실패·입력 실패)과 다르다. */
    ended: boolean;
    /** 끝을 확인하지 못한 것이 대표의 그룹 밖에만 있다. 이미 받은 답은 온전하다. */
    leftOutside?: true;
    causes: readonly string[];
    /** 시작하지 못한 까닭. `causes`의 짧은 이름은 여러 까닭을 하나로 합친다. */
    startProblem?: StartFailure;
    stderr: string;
  }>((resolve, reject) => {
    /** 남긴 자식이 출력을 쥐고 있어도 출력이 닫히기를 시간으로 기다리지 않는다: 중계를 닫고 트리를 끈 뒤 닫힌 출력을 끝까지 읽는다. */
    const finish = (code: number | null, signal: TreeSignal | null) => {
      if (closed) return;
      closed = true;
      clock.clearTimeout(term);
      void (async () => {
        const reported =
          (report: (error: unknown) => void, work: () => unknown) =>
          async () => {
            try {
              await work();
            } catch (error) {
              report(error);
              throw error;
            }
          };
        /** 확인하기 전에는 기록을 지우지 않는다. */
        let stopped = false;
        let leftOutside = false;
        /** 닫히지 않았으면 트리 밖의 누군가(물려받은 자손)가 출력을 쥐고 아직 돈다. */
        let outputClosed = false;
        /** 컨테이너로 돌지 않았으면 처음부터 참이다. */
        let containerGone = !options.container;
        /** 처리가 남았으면 그 처리가 실행의 폴더를 아직 쓸 수 있다. */
        let framesHandled = false;
        let handling: Promise<unknown> = Promise.resolve();
        const restEnded = () => outputClosed && containerGone && framesHandled;
        const unused = () => stopped && restEnded();
        const failures = await attemptEach([
          // 중계 권한과 열린 연결을 먼저 회수한다. Docker가 컨테이너를 늦게 지우거나 못 지워도 그 사이 바깥·조직 도구에 닿지 못한다.
          reported(
            (error) =>
              diagnostic(
                "error",
                "relay.close-failed",
                "the isolated run relay could not be closed",
                { cause: error }
              ),
            async () => {
              if (!relay) return;
              await relayClosed(relay, clock);
            }
          ),
          // 대표는 셸·MCP 자식보다 먼저 끝날 수 있다. 새 세션으로 나간 명령까지 트리 전체가 끝난 것을 확인해야 기록을 지운다.
          reported(
            (error) =>
              diagnostic(
                "error",
                "provider.tree-stop-failed",
                "programs this run started could not all be stopped; the run is released and its recovery record is kept",
                { cause: error }
              ),
            async () => {
              try {
                const left = await unconfirmedEnd(tree);
                if (left) {
                  leftOutside = onlyOutsideLeft(left.failure);
                  if (knownProgramsEnded(left.failure))
                    creationClosed.resolve();
                  acceptLeftRun(
                    left,
                    clock,
                    options.record && { home: options.record.home, restEnded }
                  );
                  throw left.failure;
                }
              } catch (error) {
                // 끝을 확인하지 못한 만드는 명령은 아직 컨테이너를 만들 수 있다: 컨테이너는 지우지 않고 다음 서버 시작에 맡긴다.
                // 위에서 그 끝을 이미 알렸으면 이 거절은 아무것도 바꾸지 않는다.
                if (lease) creationClosed.reject(error);
                throw error;
              }
              stopped = true;
              creationClosed.resolve();
            }
          ),
          // 닫히지 않으면(트리를 끄지 못함, 트리 밖의 누군가가 쥠) 상한 뒤 이쪽 끝을 닫고 실패로 남긴다.
          reported(
            (error) =>
              diagnostic(
                "error",
                "provider.output-close-failed",
                "the program's output did not close after its tree was stopped",
                { cause: error }
              ),
            async () => {
              try {
                await withinOn(
                  clock,
                  outputsClosed,
                  outputCloseLimitMs,
                  () =>
                    new RuntimeFailure(
                      "output_not_closed",
                      `the output did not close within ${outputCloseLimitMs} ms`
                    )
                );
                outputClosed = true;
              } catch (error) {
                tree.stdout.destroy();
                tree.stderr.destroy();
                throw error;
              }
            }
          ),
          // 프로그램은 끝났으므로 줄바꿈 없이 끝난 마지막 줄도 그 출력이다.
          () => {
            // 넘기다 던져도 처리의 실패가 되어, 기다리는 쪽(대기하던 요청과 `done`)이 끝난다.
            handling = (async () => {
              deliverRest();
              finished = true;
              const also = options.alsoHandling?.();
              const frames = Promise.all([
                queue,
                settled(Promise.resolve(also?.done)),
              ]);
              await withinOn(clock, frames, frameHandlingLimitMs, () => {
                framesLeft = true;
                also?.letGo();
                return new RuntimeFailure(
                  "FRAMES_NOT_HANDLED",
                  `the received frames were not handled within ${frameHandlingLimitMs} ms`
                );
              });
            })();
            // 대기하던 요청은 정리의 끝(`done`)보다 먼저 끝난다.
            void settled(handling).then(reportExit);
          },
          // docker 프로그램이 끝나도 컨테이너는 남을 수 있으므로 지우고 없어졌는지 확인한다. 만드는 명령의 닫힘을 확인하지 못했으면
          // 지우지 않는다. 어느 쪽이든 실패의 code(`ContainerLeaseFailure`)가 까닭을 가른다.
          reported(
            (error) =>
              diagnostic(
                "error",
                "provider.container-removal-deferred",
                "a container could not be removed; it is removed at the next server start",
                { cause: error }
              ),
            async () => {
              if (!lease) return;
              await lease.end();
              containerGone = true;
            }
          ),
          reported(
            (error) =>
              diagnostic(
                "error",
                "provider.frames-unhandled",
                "the frames a program sent before it ended were not all handled; the rest are dropped",
                { cause: error }
              ),
            async () => {
              await handling;
              framesHandled = true;
            }
          ),
          // 대기하던 요청이 끝난 뒤에 `done`이 끝난다. 기록이 남아야 다음 시작이 그 폴더를 둘지 정한다.
          async () => {
            await exited;
            if (unused()) launched.record?.forget();
          },
        ]);
        if (failures.length > 0) broken = true;
        const causes = [
          ...(startFailure === undefined ? [] : [startFailure]),
          ...(inputFailure === undefined ? [] : [inputFailure]),
          ...failures.map(failureCode),
        ];
        // 오류 출력은 계정·자격 증명이 섞일 수 있어 서버 로그에 옮기지 않는다. 판단은 `done.stderr`로 호출자가 한다.
        if (code)
          diagnostic(
            "warn",
            "provider.program-exited",
            "the program did not exit with 0",
            { fields: { exitCode: code } }
          );
        resolve({
          code,
          signal,
          broken,
          ended: unused(),
          ...(leftOutside && restEnded() ? { leftOutside: true as const } : {}),
          causes,
          ...(startProblem !== undefined && { startProblem }),
          stderr,
        });
      })().catch(reject);
    };
    finishWithoutLeader = () => finish(null, null);
    void tree.exited.then(({ code, signal }) => {
      leaderExited = true;
      finish(code, signal);
    });
  });
  const run = {
    write,
    end,
    /** 컨테이너·기록 정리는 기다리지 않는다(정리 완료는 `done`). */
    exited,
    done,
    endInput: () => tree.stdin.end(),
    inboundOrigin: async () =>
      relay ? relay.inboundOrigin() : invariantBroken("not a container"),
    get closed() {
      return closed;
    },
  };
  return run;
}

/** 띄우지 못한 실행의 `done`은 없으므로 먼저 연 것을 여기서 놓는다. 실패는 여기서 남기고 던지지 않는다. */
async function releaseUnlaunched(
  relay: OpenRelay | undefined,
  lease: ContainerLease | undefined
) {
  await Promise.all([
    continueAfterFailure(
      async () => relay?.close(),
      (error) =>
        diagnostic(
          "error",
          "relay.close-failed",
          "the isolated run relay could not be closed",
          { cause: error }
        )
    ),
    continueAfterFailure(
      async () => lease?.end(),
      (error) =>
        diagnostic(
          "error",
          "provider.container-removal-deferred",
          "a container could not be removed; it is removed at the next server start",
          { cause: error }
        )
    ),
  ]);
}
