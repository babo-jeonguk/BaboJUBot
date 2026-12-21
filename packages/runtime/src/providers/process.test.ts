import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it, vi } from "vitest";
import {
  probeEndMs,
  probeEnding,
  runEndMs,
  runProbe,
  startProcess,
} from "./process.ts";
import { acquireLifelines } from "@babojubot/process/lifelines";
import {
  awaitedLater,
  folderMakeMs,
  lifelineHolder,
  listenerListenMs,
  neverAborted,
} from "@babojubot/process/test-cleanup";
import {
  loggedCodes,
  manualClock,
  within,
} from "@babojubot/process/test-support";
import { callArming } from "@babojubot/process/call-arming";
import { ownedSpy, ownedStep, testFolders } from "@babojubot/process/testing";
import { providerOwnership } from "./test-folders.ts";
import { runnerMs, waitMs } from "./test-support.ts";

/**
 * 확인 명령은 시험끼리 같은 스크립트·작업 폴더로 돌 수 있어 인수로 그 시험의 것을 가를 수 없으므로 호출 문맥으로 가른다.
 * `ran`은 시험이 그 호출에서 실제로 갈음했는지 보는 기록이다.
 * 상한에 닿아 끈 명령은 끈 이유(`stopped`)와 끝낸 신호를 함께 가질 수 있어, 둘을 함께 가진 결과를 주입해 둘 다 남는지 본다.
 */
type TreeFake = { result: unknown; ran: string[][] };
const treeCalls = callArming<TreeFake>();
// 짧은 확인 명령(`runProbe`→`runTree`)의 트리는 대역을 거치지 않는다.
// `runTree`가 트리 전체의 끝을 확인한 뒤에만 돌려주고 못 하면 던지므로, 시험은 그 결과(취소한 probe는 정리가 받는다)나 거절을 기다린다.
vi.mock("@babojubot/process", async (importOriginal) => {
  const real = await importOriginal<typeof import("@babojubot/process")>();
  return {
    ...(await import("./test-folders.ts")).owningLaunchTree(real),
    runTree: (...args: Parameters<typeof real.runTree>) => {
      // 갈음은 불린 순간 그 호출의 무장으로 잡는다.
      const faking = treeCalls.current();
      if (!faking) return real.runTree(...args);
      const [options] = args;
      faking.ran.push([...options.command, ...options.args]);
      return Promise.resolve(faking.result);
    },
  };
});
const stoppedBySignal = () => ({
  started: true,
  code: null,
  signal: "SIGKILL",
  stdout: Buffer.alloc(0),
  stderr: Buffer.alloc(0),
  stopped: "limit",
});
const folders = testFolders();
const providers = providerOwnership(folders);
const holderConnectMs = 20_000;

const run = async (
  script: string,
  options: {
    maxLineLength?: number;
    onFrame?: (frame: unknown) => Promise<void>;
  } = {}
) => {
  const frames: unknown[] = [];
  const child = providers.ownRun(
    () =>
      startProcess({
        command: [process.execPath, "-e", script],
        args: [],
        cwd: process.cwd(),
        env: { PATH: process.env.PATH },
        ...(options.maxLineLength
          ? { maxLineLength: options.maxLineLength }
          : {}),
        onFrame: async (frame) => {
          frames.push(frame);
          await options.onFrame?.(frame);
        },
      }),
    runEndMs
  );
  const exit = await within(child.done, runEndMs, "the run did not finish");
  return { frames, exit };
};

it(
  "skips lines that are not JSON and keeps reading",
  async () => {
    const { frames, exit } = await run(
      `console.log("update available"); console.log('{"n":1}'); console.log("{broken"); console.log('{"n":2}');`
    );
    expect(frames).toEqual([{ n: 1 }, { n: 2 }]);
    expect(exit).toMatchObject({ code: 0, broken: false });
  },
  runnerMs([runEndMs])
);

it(
  "logs only the exit code of a failed run, never its error output",
  async () => {
    const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
    // 32자보다 짧은 계정 식별자·토큰도 서버 로그에 남지 않아야 한다.
    const { exit } = await run(
      `process.stderr.write("account acct-7f3a token sk-short-secret\\n"); process.exitCode = 3;`
    );
    expect(exit).toMatchObject({
      code: 3,
      stderr: "account acct-7f3a token sk-short-secret\n",
    });
    expect(warned.mock.calls).toEqual([
      ["[provider] program exited with code 3"],
    ]);
  },
  runnerMs([runEndMs])
);

it(
  "skips only the line that is over the limit, across chunks",
  async () => {
    // 넘친 줄의 앞부분을 부모가 읽은 뒤에야 자식이 나머지를 쓴다(부모가 앞 프레임을 받고 입력으로 알린다). 앞 프레임과 앞부분은
    // 한 번에 쓰므로(POSIX는 512바이트 이하 쓰기를 파이프에 한꺼번에 넣는다) 부모가 앞 프레임을 받았을 때 앞부분도 받았다.
    // 나머지의 `{"n":0}`은 한도 안이라, 넘친 줄의 끝으로 버리지 않고 새 줄로 읽으면 프레임으로 잡힌다.
    const frames: unknown[] = [];
    const child = providers.ownRun(
      () =>
        startProcess({
          command: [
            process.execPath,
            "-e",
            `process.stdout.write('{"n":1}\\n' + 'x'.repeat(40));
       process.stdin.once("data", () => {
         process.stdout.write('{"n":0}\\n{"n":2}\\n');
         process.stdin.destroy();
       });`,
          ],
          args: [],
          cwd: process.cwd(),
          env: { PATH: process.env.PATH },
          maxLineLength: 16,
          onFrame: async (frame) => {
            frames.push(frame);
            if (isDeepStrictEqual(frame, { n: 1 })) child.write({ go: true });
          },
        }),
      runEndMs
    );
    const exit = await within(child.done, runEndMs, "the run did not finish");
    expect(frames).toEqual([{ n: 1 }, { n: 2 }]);
    expect(exit.broken).toBe(false);
  },
  runnerMs([runEndMs])
);

it(
  "reads a last line that has no newline",
  async () => {
    const { frames, exit } = await run(`process.stdout.write('{"n":1}');`);
    expect(frames).toEqual([{ n: 1 }]);
    expect(exit.broken).toBe(false);
  },
  runnerMs([runEndMs])
);

// 프로그램이 남긴 자식이 출력을 쥐어 출력이 닫히지 않아도, 프로그램이 줄바꿈 없이 끝낸 마지막 줄은 그 프로그램의 출력이다.
// Windows에서는 실행기가 끝날 때까지 출력의 닫힘이 늦게 올 수 있다. 남긴 자식은 실행 시도의 끄기가 끈다.
it(
  "reads a last line that has no newline when a child keeps the output open",
  async () => {
    const keep = `require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "ignore"], detached: true }).unref();`;
    const { frames, exit } = await run(
      `${keep} process.stdout.write('{"n":1}');`
    );
    expect(frames).toEqual([{ n: 1 }]);
    expect(exit.broken).toBe(false);
  },
  runnerMs([runEndMs])
);

// 프로그램이 끝나면 남긴 자식이 출력을 쥐고 있어도 닫힘을 시간으로 기다리지 않고 바로 트리를 끈 뒤 출력의 끝까지 읽는다.
// 그래서 시계를 돌리지 않아도 끝나고, 정리가 시계의 기다림에 매이지 않는다.
it(
  "finishes a run when its program ends without waiting on the clock for a child that holds the output",
  async () => {
    // 연결을 받는 서버는 실행 시도보다 먼저 얻어 그 뒤에 닫는다(늦게 얻은 것부터 놓는다).
    const lifelines = await acquireLifelines(folders);
    // 남긴 자식이 연결을 쥐었다고 알린 뒤에(넷째 핸들) 프로그램이 마지막 줄을 쓰고 끝난다. 그 전에 끝나면 자식이 연결을 쥐기 전에 꺼진다.
    const holder = `${lifelines.hold("holder", 'require("node:fs").writeSync(3, "ready\\n");')} setInterval(() => {}, 1000);`;
    const frames: unknown[] = [];
    const clock = manualClock();
    const child = providers.ownRun(
      () =>
        startProcess({
          command: [
            process.execPath,
            "-e",
            `const h = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(holder)}], { stdio: ["ignore", "inherit", "ignore", "pipe"] }); h.stdio[3].once("data", () => { h.stdio[3].destroy(); h.unref(); process.stdout.write('{"n":1}'); });`,
          ],
          args: [],
          cwd: process.cwd(),
          env: { PATH: process.env.PATH },
          clock,
          onFrame: async (frame) => {
            frames.push(frame);
          },
        }),
      runEndMs,
      // 입력을 닫은 뒤 트리를 끄기까지의 유예는 가짜 시계 위라, 정리는 그 타이머까지 시계를 옮긴다.
      clock
    );
    const exit = await within(child.done, runEndMs, "the run did not finish");
    expect(frames).toEqual([{ n: 1 }]);
    expect(exit).toMatchObject({ code: 0, broken: false });
    await lifelines.closed("holder", waitMs);
  },
  runnerMs([listenerListenMs, runEndMs, waitMs])
);

it(
  "keeps reading after a frame handler fails",
  async () => {
    const { frames, exit } = await run(
      `console.log('{"n":1}'); console.log('{"n":2}');`,
      {
        onFrame: async () => {
          throw new Error("handler failed");
        },
      }
    );
    expect(frames).toEqual([{ n: 1 }, { n: 2 }]);
    expect(exit.broken).toBe(false);
  },
  runnerMs([runEndMs])
);

it(
  "keeps the end of the error output for the caller",
  async () => {
    const { exit } = await run(
      `process.stderr.write("x".repeat(20000) + "the real reason");`
    );
    expect(exit.stderr.endsWith("the real reason")).toBe(true);
    expect(exit.stderr.length).toBeLessThanOrEqual(8192);
  },
  runnerMs([runEndMs])
);

describe("runProbe", () => {
  const probeArgTimeoutMs = 5_000;
  const shortProbeTimeoutMs = 100;
  const probe = (
    script: string,
    timeout = probeArgTimeoutMs,
    signal = neverAborted
  ) =>
    runProbe([process.execPath, "-e", script], [], {
      env: { PATH: process.env.PATH },
      cwd: process.cwd(),
      signal,
      timeout,
      maxBuffer: 1024 * 1024,
    });
  const probeCall = (script: string, timeout = probeArgTimeoutMs) =>
    providers.ownCall(
      neverAborted,
      (signal) => probe(script, timeout, signal),
      timeout + probeEndMs
    );

  it(
    "returns what the program printed",
    async () => {
      expect(
        (
          await folders.within(
            probeCall(`console.log("hello")`),
            probeArgTimeoutMs + probeEndMs,
            "the probe did not end"
          )
        ).stdout
      ).toBe("hello\n");
    },
    runnerMs([probeArgTimeoutMs + probeEndMs])
  );

  it(
    "reports the exit code and the output of a failed program",
    async () => {
      expect(
        await folders.rejection(
          probeCall(
            `process.stderr.write("not signed in\\n"); process.exitCode = 1`
          ),
          probeArgTimeoutMs + probeEndMs,
          "the probe was not refused"
        )
      ).toMatchObject({ code: 1, stderr: "not signed in\n" });
    },
    runnerMs([probeArgTimeoutMs + probeEndMs])
  );

  it(
    "leaves why a run's program could not be started",
    async () => {
      const logged = ownedSpy(folders, () =>
        vi.spyOn(console, "error")
      ).mockImplementation(() => {});
      // 띄우지 못하는 실행 시도라 그 끝은 `broken`이므로 `ownBrokenRun`에 맡긴다.
      // Linux·macOS에서는 감독 실행기가 실제로 떠서 시작 실패를 알린다(못 찾은 프로그램을 띄우지 않는 것은 Windows뿐).
      const child = providers.ownBrokenRun(
        () =>
          startProcess({
            command: ["/missing/program"],
            args: [],
            cwd: process.cwd(),
            env: { PATH: process.env.PATH },
            onFrame: async () => {},
          }),
        runEndMs
      );
      expect(
        (await within(child.done, runEndMs, "the run did not finish")).broken
      ).toBe(true);
      expect(loggedCodes(logged.mock.calls)).toEqual(["ENOENT"]);
    },
    runnerMs([runEndMs])
  );

  it(
    "reports a missing program",
    async () => {
      expect(
        await folders.rejection(
          providers.ownCall(
            neverAborted,
            (signal) =>
              runProbe(["/missing/program"], [], {
                env: { PATH: process.env.PATH },
                cwd: process.cwd(),
                signal,
                timeout: probeArgTimeoutMs,
                maxBuffer: 1024,
              }),
            probeArgTimeoutMs + probeEndMs
          ),
          probeArgTimeoutMs + probeEndMs,
          "the probe was not refused"
        )
      ).toMatchObject({ code: "ENOENT" });
    },
    runnerMs([probeArgTimeoutMs + probeEndMs])
  );

  // 끈 이유(시한·취소)와 끝낸 신호는 원인이라 일반 문구("killed")로 접지 않는다.
  it(
    "stops a program that outlives its limit and names the limit as the cause",
    async () => {
      expect(
        await folders.rejection(
          probeCall(`setInterval(() => {}, 1000)`, shortProbeTimeoutMs),
          shortProbeTimeoutMs + probeEndMs,
          "the probe was not refused"
        )
      ).toSatisfy(
        // 끄기 순서는 SIGTERM → 유예 → SIGKILL이다(packages/process/supervisor/src/unix.rs `end_tree`).
        // 이 프로그램은 SIGTERM을 다루지 않아 SIGTERM이 닿는 순간 끝나므로 POSIX에서는 SIGTERM이다. Windows는 신호 없이 끝난다.
        (error) =>
          probeEnding(error) ===
          (process.platform === "win32"
            ? "stopped: limit"
            : "stopped: limit, signal SIGTERM")
      );
    },
    runnerMs([shortProbeTimeoutMs + probeEndMs])
  );

  it(
    "names both why a program was stopped and the signal that ended it",
    async () => {
      const script = `setInterval(() => {}, 1000)`;
      const faked: TreeFake = { result: stoppedBySignal(), ran: [] };
      expect(
        await folders.rejection(
          treeCalls.run(
            faked,
            () => probeCall(script, shortProbeTimeoutMs),
            folders
          ),
          shortProbeTimeoutMs + probeEndMs,
          "the probe was not refused"
        )
      ).toSatisfy(
        (error) => probeEnding(error) === "stopped: limit, signal SIGKILL"
      );
      expect(faked.ran).toEqual([[process.execPath, "-e", script]]);
    },
    runnerMs([shortProbeTimeoutMs + probeEndMs])
  );

  // Windows에는 신호로 끝나는 프로세스가 없다.
  it.skipIf(process.platform === "win32")(
    "names the signal that ended a program",
    async () => {
      expect(
        await folders.rejection(
          probeCall(
            `process.kill(process.pid, "SIGTERM"); setInterval(() => {}, 1000);`
          ),
          probeArgTimeoutMs + probeEndMs,
          "the probe was not refused"
        )
      ).toSatisfy((error) => probeEnding(error) === "SIGTERM");
    },
    runnerMs([probeArgTimeoutMs + probeEndMs])
  );

  // Windows의 종료는 프로그램이 거부할 수 없어 이 상황을 만들 수 없다.
  it.skipIf(process.platform === "win32")(
    "forces a cancelled program that ignores the stop signal to end",
    async () => {
      const folder = await folders.within(
        folders.make("babojubot-probe-"),
        folderMakeMs,
        "the probe folder was not made"
      );
      const lifelines = await acquireLifelines(folders);
      const held = lifelineHolder(
        lifelines,
        "check program",
        path.join(folder, "pid")
      );
      folders.own(held.end, "the check program");
      const controller = new AbortController();
      // 취소로 멈춘 거절은 공용 실행이 트리 전체의 끝을 확인한 뒤의 거절이라 끝난 것이다.
      // 아는 모양은 둘이다: SIGTERM을 무시하도록 정한 뒤면 유예 뒤의 SIGKILL, 그 전이면 SIGTERM.
      // 그 밖의 거절(끝을 확인하지 못함 포함)은 정리 실패로 넘겨 폴더를 남긴다.
      folders.atClose(() => controller.abort());
      const probing = awaitedLater(
        folders.acquire(
          () =>
            runProbe(
              [
                process.execPath,
                "-e",
                `process.on("SIGTERM", () => {}); ${held.code} setInterval(() => {}, 1000);`,
              ],
              [],
              {
                env: { PATH: process.env.PATH },
                cwd: process.cwd(),
                signal: controller.signal,
                timeout: 60_000,
                maxBuffer: 1024,
              }
            ),
          "ends by itself",
          "the check program's probe",
          {
            startMs: probeEndMs,
            failedStart: async (failure) => {
              if (
                [
                  "stopped: aborted, signal SIGKILL",
                  "stopped: aborted, signal SIGTERM",
                ].includes(probeEnding(failure))
              )
                return;
              throw failure;
            },
          }
        )
      );
      // 연결이 보이면 SIGTERM을 무시하도록 정한 뒤다.
      await lifelines.connected("check program", holderConnectMs);
      controller.abort();
      await expect(
        folders.rejection(
          probing,
          probeEndMs,
          "the cancelled probe did not fail"
        )
      ).resolves.toSatisfy(
        // 이 프로그램은 SIGTERM을 무시하므로 유예 뒤의 SIGKILL로만 끝난다(packages/process/supervisor/src/unix.rs `end_tree`).
        (error) => probeEnding(error) === "stopped: aborted, signal SIGKILL"
      );
      // 끝은 번호가 아니라 그 프로그램이 쥔 연결의 닫힘으로 본다. 끝난 번호는 다른 프로그램에 다시 쓰일 수 있다.
      await lifelines.closed("check program", waitMs);
    },
    runnerMs([
      folderMakeMs,
      listenerListenMs,
      holderConnectMs,
      probeEndMs,
      waitMs,
    ])
  );

  // probe가 도는 동안 이 시험 프로세스의 `setTimeout`을 가짜 시계로 두고 옮기지 않아, 출력 닫힘을 시간으로 기다리는 회귀는 실제 시간 상한에서 실패한다.
  // 공용 실행의 끄기 길 타이머는 모두 넘기면 실패하는 상한이라 올바른 실행은 시계가 흐르지 않아도 끝나고, probe 뒤에는 실제 시계로 돌린다.
  // `node:timers/promises`의 기다림은 가짜 시계가 덮지 않아, 그것으로 시간을 기다리는 회귀는 이 시험이 잡지 못한다.
  it(
    "stops what the program left holding its output as soon as the program ends, and returns the program's result",
    async () => {
      const folder = await folders.within(
        folders.make("babojubot-probe-"),
        folderMakeMs,
        "the probe folder was not made"
      );
      const holderFile = path.join(folder, "holder");
      const lifelines = await acquireLifelines(folders);
      // 출력을 쥔 프로그램이 연결을 쥐었다고 알린 뒤에(넷째 핸들) 프로그램이 끝난다.
      const held = lifelineHolder(
        lifelines,
        "holder",
        holderFile,
        'require("node:fs").writeSync(3, "ready\\n");'
      );
      folders.own(held.end, "the program holding the output");
      const holder = `${held.code} setInterval(() => {}, 1000);`;
      const cancel = new AbortController();
      // 본문이 어디서 실패해도 정리의 첫 동기 단계가 실제 시계로 되돌린다. 본문은 probe를 받은 바로 뒤에 되돌린다.
      folders.atClose(() => vi.useRealTimers());
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      folders.atClose(() => cancel.abort());
      // 실제 시간 상한(소유자의 기다림은 가짜 시계와 무관하다). 출력 닫힘을 시간으로 기다리는 회귀는 끝나지 않고 이 상한에서 실패한다.
      const result = await ownedStep(
        folders,
        "the probe with the clock still (it may wait for the held output by time)",
        () =>
          probe(
            `const holder = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(holder)}], { stdio: ["ignore", "inherit", "inherit", "pipe"] }); holder.stdio[3].once("data", () => { holder.stdio[3].destroy(); holder.unref(); console.log("done"); });`,
            // 가짜 시계 위의 실행 상한이라 지나지 않는다.
            5_000,
            cancel.signal
          ),
        probeEndMs
      );
      vi.useRealTimers();
      expect(result.stdout).toBe("done\n");
      await lifelines.closed("holder", waitMs);
    },
    runnerMs([folderMakeMs, listenerListenMs, probeEndMs, waitMs])
  );
});
