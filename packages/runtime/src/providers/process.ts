import path from "node:path";
import { hasErrorCode } from "@babojubot/contracts";
import {
  reportAfter,
  OutputOpenAfterEnd,
  runForAnswer,
  treeRunEndMs,
  treeStopMs,
  TreeLaunchRefused,
  type Clock,
  type TreeRun,
} from "@babojubot/process";
import { dockerCommandLimitMs, withContainerRemoval } from "./container.ts";
import { acceptQueryLeft } from "./left-runs.ts";
import { frameHandlingLimitMs, relayCloseLimitMs } from "./run-limits.ts";
import { ProbeFailure, type ProbeEnd } from "./probe-failure.ts";
import { RuntimeFailure } from "./runtime-failure.ts";

/** 바쁜 컴퓨터에서도 넘지 않을 만큼 넉넉하게 둔다. */
export const probeTimeoutMs = 15_000;
/** 큰 세션을 불러오면 오래 걸린다. 사용자는 그 전에도 취소할 수 있다. */
export const startupLimitMs = 5 * 60 * 1000;
/** 트리가 끝났으면 출력을 쥔 프로그램이 없어 곧 닫힌다. 넘기면 트리 밖의 누군가가 출력을 쥔 것이다. */
export const outputCloseLimitMs = 10_000;
export const inputCloseGraceMs = 2000;

/** 멈춤을 받은 실행 시도가 돌아오기까지: 입력 닫기 유예, 트리 끄기, 출력 닫힘, 프레임 처리. */
export const runEndMs = reportAfter(
  inputCloseGraceMs + treeStopMs + outputCloseLimitMs + frameHandlingLimitMs
);
/** 짧은 확인 명령 하나(`runProbe`·`runForAnswer`)가 멈춘 뒤 돌아오기까지. */
export const probeEndMs = reportAfter(treeRunEndMs);
export const dockerCommandEndMs = (limitMs: number = dockerCommandLimitMs) =>
  limitMs + probeEndMs;
export const containerRunEndMs = withContainerRemoval(runEndMs);
/** 컨테이너로 도는 실행이 설비를 더 쓰지 않게 되기까지. 컨테이너 지우기는 들지 않는다. */
export const containerRunUsersMs = runEndMs + relayCloseLimitMs;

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

function probeEnd(run: Extract<TreeRun, { started: true }>): ProbeEnd {
  if (run.stopped)
    return { code: "STOPPED", stopped: run.stopped, signal: run.signal };
  return run.code === null
    ? { code: "SIGNALLED", signal: run.signal }
    : { code: "EXITED", exitCode: run.code };
}

/** 스스로 0으로 끝나고 출력이 상한 안일 때만 글을 돌려준다. 나머지는 `ProbeFailure`다. */
export async function runProbe(
  command: readonly [string, ...string[]],
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    cwd: string;
    signal: AbortSignal;
    timeout: number;
    maxBuffer: number;
    /** 실행 상한을 재는 시계(기본 실제 시계). */
    clock?: Clock;
  }
): Promise<{ stdout: string; stderr: string }> {
  let run: Awaited<ReturnType<typeof runForAnswer>>;
  try {
    run = await runForAnswer(
      {
        command,
        args,
        cwd: options.cwd,
        env: options.env,
        limitMs: options.timeout,
        signal: options.signal,
        maxOutputBytes: options.maxBuffer,
        overflow: "truncate",
        clock: options.clock,
      },
      acceptQueryLeft
    );
  } catch (error) {
    if (error instanceof TreeLaunchRefused) throw error;
    if (error instanceof OutputOpenAfterEnd)
      throw new ProbeFailure(
        { code: "OUTPUT_OPEN_AFTER_END" },
        { cause: error }
      );
    // 끝났음을 확인하지 못했다. 그 트리는 남았을 수 있다.
    throw new ProbeFailure({ code: "NOT_CONFIRMED_STOPPED" }, { cause: error });
  }
  if (!run.started)
    throw new ProbeFailure(
      {
        code: hasErrorCode("ENOENT")(run.error)
          ? "PROGRAM_MISSING"
          : "NOT_STARTED",
      },
      {
        cause:
          run.error ??
          new RuntimeFailure("LAUNCH_ERROR_NOT_REPORTED", run.reason),
      }
    );
  const end = probeEnd(run);
  if (run.excess.stdout || run.excess.stderr)
    throw new ProbeFailure({ code: "OUTPUT_OVER_LIMIT", end });
  const printed = {
    stdout: run.stdout.toString(),
    stderr: run.stderr.toString(),
  };
  if (end.code === "EXITED" && end.exitCode === 0) return printed;
  throw new ProbeFailure(end, { printed });
}
