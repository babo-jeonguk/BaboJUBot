import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  attemptEach,
  failureCode,
  isDisconnect,
  orIfUnreadable,
  settled,
} from "@babojubot/contracts";
import {
  launchTree,
  realClock,
  reportAfter,
  requireSupervisor,
  runTree,
  treeRunEndMs,
  treeStopMs,
  TreeLaunchRefused,
  type Clock,
  type StartFailure,
} from "@babojubot/process";
import type { ContainerLaunch } from "./container.ts";
import {
  dockerClientEnv,
  dockerCommandLimitMs,
  dockerRunArgs,
  reserveContainer,
  withContainerRemoval,
} from "./container.ts";
import { recordProcess } from "./recovery.ts";
import { relayDrained, type RelayEnd } from "./users-ended.ts";

/** 바쁜 컴퓨터에서도 넘지 않을 만큼 넉넉하게 둔다. */
export const probeTimeoutMs = 15_000;
/** 큰 세션을 불러오면 오래 걸린다. 사용자는 그 전에도 취소할 수 있다. */
export const startupLimitMs = 5 * 60 * 1000;
/** 메모리를 지키려고 이보다 긴 줄은 그 줄만 버린다. */
const defaultMaxLineLength = 64 * 1024 * 1024;
const unreadable = Symbol("unreadable");
/** 트리가 끝났으면 출력을 쥔 프로그램이 없어 곧 닫힌다. 넘기면 트리 밖의 누군가가 출력을 쥔 것이다. */
export const outputCloseLimitMs = 10_000;
export const inputCloseGraceMs = 2000;

/** 멈춤을 받은 실행 시도가 돌아오기까지: 입력 닫기 유예, 트리 끄기, 출력 닫힘. */
export const runEndMs = reportAfter(
  inputCloseGraceMs + treeStopMs + outputCloseLimitMs
);
/** 짧은 확인 명령 하나(`runProbe`·`runTree`)가 멈춘 뒤 돌아오기까지. */
export const probeEndMs = reportAfter(treeRunEndMs);
export const dockerCommandEndMs = (limitMs: number = dockerCommandLimitMs) =>
  limitMs + probeEndMs;
export const containerRunEndMs = withContainerRemoval(runEndMs);

/** 공개 기록에 옮기지 않고 판단에만 쓴다. */
export const saysLoginProblem = (text: unknown) =>
  typeof text === "string" &&
  /\b401\b|unauthori[sz]ed|authenticat|not logged in|log ?in required|sign ?in/i.test(
    text
  );

export const sharedVariables = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SystemRoot",
  "ComSpec",
  "PATHEXT",
  "windir",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
];
export const settingName = (id: string, suffix: string) =>
  `BABOJUBOT_${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_${suffix}`;

export function commandFor(
  id: string,
  fallback: string
): readonly [string, ...string[]] {
  return [process.env[settingName(id, "COMMAND")] || fallback];
}

export function providerEnvironment(
  id: string,
  home: string,
  own: NodeJS.ProcessEnv,
  options: { isolated?: boolean } = {}
): NodeJS.ProcessEnv {
  const named = options.isolated
    ? []
    : (process.env[settingName(id, "PASS_ENV")] ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean);
  // 이름은 사용자 설정에서 온다. process.env도 물려받은 이름(constructor)에 함수를 돌려주므로 가진 변수인지 본다.
  const picked = [...sharedVariables, ...named].flatMap(
    (name): [string, string][] => {
      const value = Object.hasOwn(process.env, name)
        ? process.env[name]
        : undefined;
      return value === undefined ? [] : [[name, value]];
    }
  );
  return {
    ...Object.fromEntries(picked),
    PATH: process.env.PATH,
    HOME: home,
    ...(process.platform === "win32"
      ? {
          USERPROFILE: home,
          APPDATA: path.join(home, "AppData/Roaming"),
          LOCALAPPDATA: path.join(home, "AppData/Local"),
        }
      : {}),
    ...own,
  };
}

export async function runProbe(
  command: readonly [string, ...string[]],
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    cwd: string;
    signal: AbortSignal;
    timeout: number;
    maxBuffer: number;
  }
): Promise<{ stdout: string; stderr: string }> {
  const failed = (error: Error, fields: object) =>
    Object.assign(error, { stdout: "", stderr: "" }, fields);
  let run: Awaited<ReturnType<typeof runTree>>;
  try {
    run = await runTree({
      command,
      args,
      cwd: options.cwd,
      env: options.env,
      limitMs: options.timeout,
      signal: options.signal,
      maxOutputBytes: options.maxBuffer,
      overflow: "truncate",
    });
  } catch (error) {
    if (error instanceof TreeLaunchRefused) throw failed(error, {});
    // 끝났음을 확인하지 못했다. 그 트리는 남았을 수 있다.
    throw failed(new Error("Program did not stop", { cause: error }), {
      code: "killed",
    });
  }
  if (!run.started)
    throw failed(
      run.error instanceof Error ? run.error : new Error(run.reason),
      {}
    );
  const stdout = run.stdout.toString(),
    stderr = run.stderr.toString();
  if (run.stopped)
    throw failed(new Error(`Program was stopped (${run.stopped})`), {
      stopped: run.stopped,
      ...(run.signal ? { signal: run.signal } : {}),
      stdout,
      stderr,
    });
  if (run.code !== 0)
    throw run.code === null
      ? failed(new Error("Program ended by a signal"), {
          signal: run.signal,
          stdout,
          stderr,
        })
      : failed(new Error("Program failed"), {
          code: run.code,
          stdout,
          stderr,
        });
  return { stdout, stderr };
}

/** 오류 출력은 담지 않는다(로그인 내용이 섞일 수 있음). */
export function probeEnding(error: unknown): string {
  const failure = error as
    { code?: unknown; stopped?: unknown; signal?: unknown } | null | undefined;
  if (typeof failure?.stopped === "string")
    return `stopped: ${failure.stopped}${typeof failure.signal === "string" ? `, signal ${failure.signal}` : ""}`;
  if (typeof failure?.code === "number") return `exit ${failure.code}`;
  if (typeof failure?.signal === "string") return failure.signal;
  return failureCode(error);
}

const runUsers = new WeakMap<object, Promise<void>>();

/**
 * 내부 전용: 실행 시도가 설비를 더 쓰지 않게 된 때. 중계를 닫고 그 중계가 시작한 일이 끝나고, 트리 끄기 시도가 끝나고, 출력이
 * 닫히고, 받은 프레임의 처리가 다 끝난 뒤다. 컨테이너 지우기는 기다리지 않는다. 중계의 끝을 모르면 실행 시도의 끝(`done`)과 같다.
 * 공개 결과에 섞지 않는다.
 */
export function usersEnded(run: object): Promise<void> {
  const ended = runUsers.get(run);
  if (!ended) throw new TypeError("not a run attempt started by startProcess");
  return ended;
}

export function startProcess(options: {
  command: readonly [string, ...string[]];
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stateDir?: string;
  maxLineLength?: number;
  onFrame: (frame: unknown) => Promise<void>;
  container?: ContainerLaunch;
  clock?: Clock;
}) {
  const clock = options.clock ?? realClock;
  const maxLineLength = options.maxLineLength ?? defaultMaxLineLength;
  const container = options.container;
  const lease = container ? reserveContainer(container.settings) : undefined;
  /** 컨테이너를 만드는 docker 명령은 트리를 끄는 시도가 끝나면 더는 컨테이너를 만들 수 없다. */
  const creationClosed = Promise.withResolvers<void>();
  const users = Promise.withResolvers<void>();
  requireSupervisor();
  const relay = options.container?.settings.relay.open({
    identity: options.container.relay.identity,
    required: options.container.relay.required,
    inbound: options.container.relay.inbound !== undefined,
  });
  const relayEnd: Promise<RelayEnd> = relay
    ? relayDrained(relay)
    : Promise.resolve("drained");
  const tree =
    container && lease
      ? lease.launch(
          (name) =>
            launchTree({
              command: container.settings.docker,
              args: dockerRunArgs(container, {
                name,
                cwd: options.cwd,
                env: { ...options.env, ...container.env },
                args: options.args,
                relay: relay!.directory,
              }),
              env: dockerClientEnv({ ...options.env, ...container.env }),
              cwd: options.cwd,
              stdio: "pipe",
            }),
          () => creationClosed.promise
        )
      : launchTree({
          command: options.command,
          args: options.args,
          env: options.env,
          cwd: options.cwd,
          stdio: "pipe",
        });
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
    if (start.kind === "failed") {
      broken = true;
      startProblem = start.failure;
      startFailure =
        start.error === undefined ? "start_failed" : failureCode(start.error);
      // 시작 오류(ENOENT 등)는 경로·로그인 내용이 섞일 수 있어 문구 대신 짧은 이름만 남긴다.
      console.error(
        start.error === undefined
          ? `[provider] the program could not start: ${start.reason}`
          : `[provider] the program could not start (${failureCode(start.error)})`
      );
    }
  });
  relay?.ready.catch((error: unknown) => {
    console.error(
      `[provider] the isolated run relay could not open (${failureCode(error)})`
    );
    stopTree();
  });
  let forget = () => {};
  if (options.stateDir && tree.pid)
    try {
      forget = recordProcess(options.stateDir, {
        pid: tree.pid,
        lease: tree.lease,
        supervisorStart: tree.supervisorStart,
      });
    } catch (error) {
      console.error(
        `[provider] the process record could not be saved; stopping the program (${failureCode(error)})`
      );
      stopTree();
    }
  let closed = false,
    finished = false,
    skipping = false,
    buffer = "",
    queue = Promise.resolve();
  const decoder = new StringDecoder("utf8");
  // 모르는 출력(안내문 등)은 건너뛴다. 프레임 처리 실패도 실행 시도를 끝내지 않는다.
  const deliver = (line: string) => {
    if (finished || !line.trim()) return;
    const frame = orIfUnreadable((): unknown => JSON.parse(line), unreadable);
    if (frame === unreadable) return;
    queue = queue
      .then(() => options.onFrame(frame))
      .catch((error: unknown) => {
        console.warn(
          `[provider] a protocol frame could not be handled (${failureCode(error)})`
        );
      });
  };
  let term: unknown;
  /** 그 끝(신호)은 프로그램이 스스로 낸 실패가 아니다. */
  let stoppedAfterInputClosed = false;
  // 입력을 닫아 스스로 끝날 기회를 준 뒤에도 돌면 트리를 끈다. 대표가 그 전에 끝나면 남은 트리는 finish가 중계를 먼저 닫고 끈다.
  const end = () => {
    if (closed || term) return;
    tree.stdin.end();
    if (leaderExited) return;
    term = clock.setTimeout(() => {
      stoppedAfterInputClosed = true;
      stopTree();
    }, inputCloseGraceMs);
  };
  const write = (frame: unknown) => {
    if (closed || tree.stdin.destroyed || tree.stdin.writableEnded)
      return false;
    tree.stdin.write(JSON.stringify(frame) + "\n");
    return true;
  };
  let reportInputFailure!: () => void;
  const inputFailed = new Promise<void>((resolve) => {
    reportInputFailure = resolve;
  });
  // 프로그램이 끝나 입력이 끊긴 것(EPIPE)은 답이다. 그 밖의 쓰기 실패는 원인을 남긴다. 어느 쪽이든 입력은 실패로 본다.
  tree.stdin.on("error", (error) => {
    if (!isDisconnect(error))
      console.warn(
        `[provider] writing to the program's input failed (${failureCode(error)})`
      );
    broken = true;
    inputFailure ??= failureCode(error);
    reportInputFailure();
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
  let reportExit!: () => void;
  const exited = new Promise<void>((resolve) => {
    reportExit = resolve;
  });
  const outputsClosed = Promise.all([
    outputEnd(tree.stdout),
    outputEnd(tree.stderr),
  ]);
  const done = new Promise<{
    code: number | null;
    /** 종료 코드로 끝났거나 끄기가 대표의 끝 없이 실패했으면 `null`이다. */
    signal: NodeJS.Signals | null;
    /** 그 밖의 신호 끝은 스스로 죽었거나 바깥이 끈 것이다. */
    stoppedAfterInputClosed: boolean;
    broken: boolean;
    /** 시작 실패·입력 실패처럼 끝을 확인한 뒤의 `broken`과 다르다. 실행 시도 폴더는 이 값으로 지울지 정한다. */
    ended: boolean;
    causes: readonly string[];
    /** 시작하지 못한 까닭. `causes`의 짧은 이름은 여러 까닭을 하나로 합친다. */
    startProblem?: StartFailure;
    stderr: string;
  }>((resolve) => {
    /** 남긴 자식이 출력을 쥐고 있어도 출력이 닫히기를 시간으로 기다리지 않는다: 중계를 닫고 트리를 끈 뒤 닫힌 출력을 끝까지 읽는다. */
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (closed) return;
      closed = true;
      clock.clearTimeout(term);
      void (async () => {
        const reported =
          (what: (error: unknown) => string, work: () => unknown) =>
          async () => {
            try {
              await work();
            } catch (error) {
              console.error(`[provider] ${what(error)}`);
              throw error;
            }
          };
        /** 확인하기 전에는 기록을 지우지 않는다. */
        let stopped = false;
        /** 닫히지 않았으면 트리 밖의 누군가(물려받은 자손)가 출력을 쥐고 아직 돈다. */
        let outputClosed = false;
        /** 컨테이너로 돌지 않았으면 처음부터 참이다. */
        let containerGone = !options.container;
        const failures = await attemptEach([
          // 중계 권한과 열린 연결을 먼저 회수한다. Docker가 컨테이너를 늦게 지우거나 못 지워도 그 사이 바깥·조직 도구에 닿지 못한다.
          reported(
            (error) =>
              `the isolated run relay could not be closed (${failureCode(error)})`,
            () => relay?.close()
          ),
          // 대표는 셸·MCP 자식보다 먼저 끝날 수 있다. 새 세션으로 나간 명령까지 트리 전체가 끝난 것을 확인해야 기록을 지운다.
          reported(
            (error) =>
              `programs this run started could not all be stopped; releasing the run and keeping its recovery record (${failureCode(error)})`,
            async () => {
              try {
                await tree.stop();
                stopped = true;
              } finally {
                creationClosed.resolve();
              }
            }
          ),
          // 닫히지 않으면(트리를 끄지 못함, 트리 밖의 누군가가 쥠) 상한 뒤 이쪽 끝을 닫고 실패로 남긴다.
          reported(
            (error) =>
              `the program's output did not close after its tree was stopped (${failureCode(error)})`,
            async () => {
              let limit: unknown;
              try {
                await Promise.race([
                  outputsClosed,
                  new Promise<never>((_, reject) => {
                    limit = clock.setTimeout(
                      () =>
                        reject(
                          Object.assign(
                            new Error(
                              `the output did not close within ${outputCloseLimitMs} ms`
                            ),
                            { code: "output_not_closed" }
                          )
                        ),
                      outputCloseLimitMs
                    );
                  }),
                ]);
                outputClosed = true;
              } catch (error) {
                tree.stdout.destroy();
                tree.stderr.destroy();
                throw error;
              } finally {
                clock.clearTimeout(limit);
              }
            }
          ),
          // 프로그램은 끝났으므로 줄바꿈 없이 끝난 마지막 줄도 그 출력이다.
          () => {
            deliverRest();
            finished = true;
            void queue.then(reportExit);
            void Promise.all([relayEnd, settled(queue)]).then(([end]) => {
              if (end === "drained") users.resolve();
            });
          },
          // docker 프로그램이 끝나도 컨테이너는 남을 수 있으므로 지우고 없어졌는지 확인한다.
          reported(
            (error) =>
              `a container could not be removed; it is removed at the next server start (${failureCode(error)})`,
            async () => {
              if (!lease) return;
              try {
                await lease.end();
              } catch (error) {
                throw Object.assign(
                  new Error("it was still there after removing it", {
                    cause: error,
                  }),
                  { code: "container_left" }
                );
              }
              containerGone = true;
            }
          ),
          reported(
            (error) =>
              `process exited but its recovery record could not be removed (${failureCode(error)})`,
            async () => {
              await queue;
              if (stopped) forget();
            }
          ),
        ]);
        if (failures.length > 0) broken = true;
        const causes = [
          ...(startFailure === undefined ? [] : [startFailure]),
          ...(inputFailure === undefined ? [] : [inputFailure]),
          ...failures.map(failureCode),
        ];
        // 오류 출력은 계정·자격 증명이 섞일 수 있어 서버 로그에 옮기지 않는다. 판단은 `done.stderr`로 호출자가 한다.
        if (code) console.warn(`[provider] program exited with code ${code}`);
        resolve({
          code,
          signal,
          stoppedAfterInputClosed,
          broken,
          ended: stopped && outputClosed && containerGone,
          causes,
          ...(startProblem !== undefined && { startProblem }),
          stderr,
        });
        // 앞당겨 알리지 못한 끝은 실행 시도의 끝과 함께 알린다.
        users.resolve();
      })();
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
    /** 이후 보낸 내용은 프로그램에 닿지 않는다. 프로그램 종료는 `end()`의 순서대로 따로 진행한다. */
    inputFailed,
    done,
    interrupt: () => tree.interrupt(),
    endInput: () => tree.stdin.end(),
    inboundOrigin: () =>
      relay
        ? relay.inboundOrigin()
        : Promise.reject(new Error("not a container")),
    get closed() {
      return closed;
    },
  };
  runUsers.set(run, users.promise);
  return run;
}
