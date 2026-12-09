import { spawn } from "node:child_process";
import type { Readable } from "node:stream";

/**
 * Node.js `timeout`은 신호만 보내고 끝을 기다려, 신호를 무시하거나 자손이 출력을 쥐면 끝나지 않는다. 그래서 SIGKILL 뒤 유예를 둔다.
 * 트리가 아니라 띄운 프로세스 하나만 끈다: 데몬(`pg_ctl`)의 트리는 끄면 안 되고, 트리 끄기가 이 조회(`ps`)를 쓴다.
 */

const killGraceMs = 5_000;
const drainMs = 1_000;

export type BoundedExit = {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** 시한·취소로 SIGKILL을 보냈다. */
  killed: boolean;
};

export type WatchedChild = {
  readonly pid?: number | undefined;
  kill(signal: NodeJS.Signals): boolean;
  on(event: "error", listener: (error: Error) => void): unknown;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): unknown;
};

export function boundChild(
  child: WatchedChild,
  {
    limitMs,
    signal,
    graceMs = killGraceMs,
  }: { limitMs: number; signal?: AbortSignal; graceMs?: number }
): Promise<BoundedExit> {
  return new Promise((resolve, reject) => {
    let killed = false;
    let settled = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const finish = (done: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      clearTimeout(grace);
      signal?.removeEventListener("abort", kill);
      done();
    };
    const kill = () => {
      if (killed || settled) return;
      killed = true;
      // 이미 끝나 신호를 보내지 못해도 끝은 아래 exit가 알린다.
      child.kill("SIGKILL");
      grace = setTimeout(
        () =>
          finish(() =>
            reject(
              new Error(
                `process ${child.pid} did not end within ${graceMs} ms after SIGKILL`
              )
            )
          ),
        graceMs
      );
    };
    const limit = setTimeout(kill, limitMs);
    signal?.addEventListener("abort", kill, { once: true });
    if (signal?.aborted) kill();
    child.on("error", (error) => {
      // 띄운 뒤의 오류(신호를 보내지 못함)는 끝이 아니다. 끝은 exit와 유예가 정한다.
      if (child.pid === undefined) finish(() => reject(error));
    });
    child.once("exit", (code, exitSignal) =>
      finish(() => resolve({ code, signal: exitSignal, killed }))
    );
  });
}

export type BoundedRun = BoundedExit & { stdout: string; stderr: string };

export async function runCommand(
  file: string,
  args: readonly string[],
  options: {
    limitMs: number;
    maxOutputBytes: number;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  }
): Promise<BoundedRun> {
  const output = options.maxOutputBytes > 0 ? "pipe" : "ignore";
  const child = spawn(file, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", output, output],
    windowsHide: true,
  });
  const collect = (stream: Readable | null) => {
    let text = "";
    if (!stream) return { closed: Promise.resolve(), text: () => text };
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      if (text.length < options.maxOutputBytes)
        text = (text + chunk).slice(0, options.maxOutputBytes);
    });
    const closed = new Promise<void>((resolve) =>
      stream.once("close", () => resolve())
    );
    return { closed, text: () => text };
  };
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);
  try {
    const exit = await boundChild(child, options);
    let drain: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([stdout.closed, stderr.closed]),
      new Promise<void>((resolve) => {
        drain = setTimeout(resolve, drainMs);
      }),
    ]);
    clearTimeout(drain);
    return { ...exit, stdout: stdout.text(), stderr: stderr.text() };
  } finally {
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
}
