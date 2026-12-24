import path from "node:path";
import { failureCode } from "@babojubot/contracts";
import {
  reportAfter,
  runTree,
  treeRunEndMs,
  treeStopMs,
  TreeLaunchRefused,
  type Clock,
} from "@babojubot/process";
import { dockerCommandLimitMs, withContainerRemoval } from "./container.ts";

/** 바쁜 컴퓨터에서도 넘지 않을 만큼 넉넉하게 둔다. */
export const probeTimeoutMs = 15_000;
/** 큰 세션을 불러오면 오래 걸린다. 사용자는 그 전에도 취소할 수 있다. */
export const startupLimitMs = 5 * 60 * 1000;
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
    /** 실행 상한을 재는 시계(기본 실제 시계). */
    clock?: Clock;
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
      clock: options.clock,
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
