import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { probeEnding, runProbe, startProcess } from "./process.ts";
import { acquireLifelines } from "@babojubot/process/lifelines";
import {
  awaitedLater,
  folderMakeMs,
  lifelineHolder,
  listenerListenMs,
  neverAborted,
} from "@babojubot/process/test-cleanup";
import { manualClock, within } from "@babojubot/process/test-support";
import { callArming } from "@babojubot/process/call-arming";
import { ownedSpy, ownedStep, testFolders } from "@babojubot/process/testing";
import { providerOwnership } from "./test-folders.ts";
import { runnerMs, waitMs, runEndMs, probeEndMs } from "./test-support.ts";

/**
 * 시험이 감싼 호출(`treeCalls.run`) 안의 공용 실행(`runTree`) 결과를 `result`로 갈음하고, 갈음한 명령을 `ran`에 남긴다(시험이 그
 * 호출에서 실제로 갈음했는지 본다, #286). 확인 명령은 시험끼리 같은 스크립트·작업 폴더로 돌 수 있어 인수로 그 시험의 것을 가를 수
 * 없으므로 호출 문맥으로 가른다(`@babojubot/process/call-arming`). 감싸지 않은 실행은 실제로 돈다. 상한에 닿아 끈 명령은 끈
 * 이유(`stopped`)와 그 트리를 끝낸 신호를 함께 가질 수 있다. 두 값을 함께 가진 결과를 주입해 둘 다 남는지 본다(#286 리뷰 1회차 STD-2).
 */
type TreeFake = { result: unknown; ran: string[][] };
const treeCalls = callArming<TreeFake>();
// 실행 시도(`startProcess`)가 띄운 트리는 공용 실행 경계 대역(`owningLaunchTree`)이 띄운 직후 그 실제 끄기를 폴더 정리에 맡긴다.
// 짧은 확인 명령(`runProbe`→`runTree`)의 트리는 대역을 거치지 않는다: `runTree`가 트리 전체의 끝을 확인한 뒤에만 돌려주고 확인하지
// 못하면 던지므로, 시험은 그 결과를 기다리거나(취소한 probe는 정리가 결과를 받는다) 그 거절로 실패한다.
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
/** 상한에 닿아 끈 트리의 결과: 끈 이유와 끝낸 신호를 함께 가진다. */
const stoppedBySignal = () => ({
  started: true,
  code: null,
  signal: "SIGKILL",
  stdout: Buffer.alloc(0),
  stderr: Buffer.alloc(0),
  stopped: "limit",
});
const folders = testFolders();
/** 이 파일의 실행 시도를 같은 소유자에 맡기는 입구(공용 실행 경계 대역이 띄우는 트리도 이 소유자가 맡는다). */
const providers = providerOwnership(folders);
/** 시험이 띄운 프로그램(연결을 쥐는 Node.js 프로그램)이 연결하기까지의 상한. 이 파일의 예전 값을 그대로 이름으로 둔다. */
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
    // 기록만 하고 출력은 그대로 두는 관찰 spy. 복원은 이 시험의 정리(`folders`)가 맡는다(PR #306 4회차 STD-9).
    const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
    // 32자보다 짧은 계정 식별자·토큰도 서버 로그에 남지 않아야 한다(PR #306 3회차 STD-7). 오류 출력은 판단에만 쓰고 `done.stderr`로만 넘긴다.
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

// 프로그램이 남긴 자식이 출력을 쥐면 출력이 닫히지 않아 종료 뒤 잠깐만 읽고 정리한다. 그때도 프로그램이 줄바꿈 없이 끝낸 마지막 줄은
// 그 프로그램의 출력이다(Windows에서는 실행기가 끝날 때까지 출력의 닫힘이 늦게 올 수 있다). 남긴 자식은 실행 시도의 끄기가 끈다.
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

// 프로그램이 끝나면 남긴 자식이 출력을 쥐고 있어도 출력이 닫히기를 시간으로 기다리지 않는다. 바로 트리를 끄고, 끈 뒤 닫힌 출력의
// 끝(줄바꿈 없는 마지막 줄 포함)까지 읽는다(#268). 시계를 돌리지 않아도 끝나므로, 정리가 시계의 기다림에 매이지 않는다.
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
  /** 정리에 맡긴 확인 명령: 끝나기를 소유자가 확인하고, 시험은 그 시한(실행 상한 + 확인 명령의 끝)으로 기다린다. */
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
      // 띄우지 못하는 실행 시도라 그 끝은 `broken`이다. 그래서 `ownBrokenRun`에 맡긴다. Linux·macOS에서는 감독 실행기가 실제로 떠서
      // 시작 실패를 알린다(못 찾은 프로그램을 띄우지 않는 것은 Windows뿐). 실행기의 끝은 경계 대역이 맡은 실제 끄기가 확인한다(성공만 받음).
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
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("(ENOENT)"));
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

  // 끈 이유(시한·취소)와 끝낸 신호는 원인이다. 일반 문구("killed")로 접지 않는다(#264 외부 리뷰 4회차 STD-3).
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
        // 끄기 순서는 SIGTERM → 유예 → SIGKILL이다(packages/process/supervisor/src/unix.rs `end_tree`). 이 프로그램은 SIGTERM을
        // 다루지 않아 그 기본 동작으로 SIGTERM이 닿는 순간 끝난다. 그래서 POSIX에서는 SIGTERM으로 정해져 있다. Windows는 신호 없이
        // 끝난다. 예전 기대는 신호를 버린 문구를 고정했다(#286 리뷰 1회차 STD-2).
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
      // 갈음은 그 시험의 확인 명령 하나에서 났다.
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

  // 취소해 종료 신호를 보내도 끝나지 않는 프로그램은 유예 뒤 강제로 끝낸다. 호출자의 기다림이 그 프로그램에 매이지 않는다.
  // Windows의 종료는 프로그램이 거부할 수 없어 이 상황을 만들 수 없다.
  it.skipIf(process.platform === "win32")(
    "forces a cancelled program that ignores the stop signal to end",
    async () => {
      const folder = await folders.within(
        folders.make("babojubot-probe-"),
        folderMakeMs,
        "the probe folder was not made"
      );
      // 프로그램은 연결을 쥐고 돈다. 시험이 먼저 실패해도 정리가 연결이 열려 있음을 본 직후 그 번호로 끝낸 뒤 폴더를 지운다. 연결을
      // 받는 서버도 같은 정리가 맡아, 연결 정리가 끝난 뒤에 닫는다.
      const lifelines = await acquireLifelines(folders);
      const held = lifelineHolder(
        lifelines,
        "check program",
        path.join(folder, "pid")
      );
      folders.own(held.end, "the check program");
      const controller = new AbortController();
      // probe는 그 일 자체를 정리에 등록한 뒤 띄운다(연결 정리보다 늦게 얻어 그보다 먼저 끝을 확인한다). 시험이 먼저 실패해도 정리의 첫
      // 단계가 probe를 취소하고 그 끝을 확인한다. 취소로 멈춘 거절은 공용 실행이 트리 전체의 끝을 확인한 뒤의 거절이라 끝난 것이다(시작
      // 판정). 아는 모양은 둘이다: 무시하도록 정한 뒤면 유예 뒤의 SIGKILL, 그 전이면 SIGTERM. 그 밖의 거절(끝을 확인하지 못함 포함)은
      // 정리 실패로 넘겨 폴더를 남긴다. 본문은 연결을 본 뒤에 그 거절을 받는다(그 전의 거절이 처리되지 않은 거절로 새지 않게 표시한다).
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
        // 예전 기대는 신호를 버린 문구를 고정했다(#286 리뷰 1회차 STD-2).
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

  // 프로그램이 끝났는데 그 출력을 물려받은 다른 프로그램이 남으면, 출력이 닫히기를 기다리지 않고 바로 트리를 끈다(공용 실행의 트리
  // 끄기). 출력을 쥔 그 프로그램까지 끝나 출력이 닫히고, 결과는 프로그램의 결과다. 예전에는 출력 닫힘을 1초 기다린 뒤 트리를 껐다
  // (#268, 시간 기다림 제거). 그 기다림이 돌아오는지를 시간이 아니라 시계로 가린다: probe가 도는 동안 이 시험 프로세스의
  // `setTimeout`을 가짜 시계로 두고 옮기지 않는다(#288 `lateReadyLine`과 같은 방식). 출력 닫힘을 시간으로 기다리는 어떤 대기도 지나지
  // 않으므로, 그런 회귀는 끝나지 않고 가짜 시계와 무관한 실제 시간 상한(공용 `within`)에서 그 이유로 실패한다. 공용 실행의
  // 끄기 길에 있는 타이머(`runTree`의 `limitMs`, `within`, 실행기 끝 확인)는 모두 넘기면 실패하는 상한이라, 올바른 실행은 시계가
  // 흐르지 않아도 끝난다. 실행 상한(`limitMs`)도 가짜 시계 위라 결과에 끼어들지 않는다. probe가 끝나면 바로 실제 시계로 돌리고 그 뒤의
  // 대기(출력을 쥔 프로그램의 끝)는 자기 상한으로 기다린다. 예전의 500ms 실제 시한은 결함 없이도 부하가 큰 실행에서 프로그램 둘을
  // 띄우는 준비만으로 닿았다(#213, #286 이월분). `node:timers/promises`의 기다림은 가짜 시계가 덮지 않는다(한계).
  it(
    "stops what the program left holding its output as soon as the program ends, and returns the program's result",
    async () => {
      const folder = await folders.within(
        folders.make("babojubot-probe-"),
        folderMakeMs,
        "the probe folder was not made"
      );
      const holderFile = path.join(folder, "holder");
      // 정리는 늦게 얻은 것부터 놓는다. probe를 취소하고 그 끝을 확인한 뒤(트리를 끄며 출력을 쥔 프로그램도 끝난다), 출력을 쥔 프로그램의
      // 연결 정리가 그 끝을 확인하고, 연결을 받는 서버를 닫고서 폴더를 지운다. probe의 성공(트리 전체가 끝난 것을 확인하고 종료 코드
      // 0)만 정리 성공이다. 끝을 확인하지 못한 거절(`Program did not stop`)을 포함해 그 밖의 결과는 정리 실패로 넘겨 폴더를 남긴다.
      const lifelines = await acquireLifelines(folders);
      // 출력을 쥔 프로그램이 연결을 쥐었다고 알린 뒤에(넷째 핸들) 프로그램이 끝난다. 시험이 먼저 실패하면 정리가 연결이 열려 있음을
      // 본 직후 그 번호로 끝낸다.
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
      // probe는 그 일 자체를 정리에 등록한 뒤 띄운다(닫힌 정리면 띄우지 않고 던진다). 시험이 먼저 실패하면 정리의 첫 단계가 취소하고
      // 그 끝을 확인한다.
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
