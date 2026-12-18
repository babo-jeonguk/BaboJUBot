import { spawn } from "node:child_process";
import type { Readable } from "node:stream";

/**
 * Node.js `timeout`은 신호만 보내고 끝을 기다려, 신호를 무시하면 끝나지 않는다. 그래서 시한에 SIGKILL을 보내고 유예 뒤에도 끝나지 않으면 던진다.
 * 트리가 아니라 띄운 프로세스 하나만 끈다: 데몬(`pg_ctl`)의 트리는 끄면 안 된다.
 */

const killGraceMs = 5_000;
const drainMs = 1_000;

/** `runCommand`가 신호나 상한 뒤 끝나기까지 걸릴 수 있는 최대: SIGKILL 유예와 출력 드레인을 더한 시간이다. */
export const commandEndMs = killGraceMs + drainMs;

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

type BoundChildDetail = {
  code: "NOT_ENDED_AFTER_KILL";
  pid: number | undefined;
  graceMs: number;
};

/** 시한·취소로 SIGKILL을 보낸 뒤 유예 안에 프로세스의 끝을 보지 못했다. */
export class BoundChildFailure extends Error {
  override readonly name = "BoundChildFailure";
  readonly code: BoundChildDetail["code"];
  readonly detail: BoundChildDetail;
  constructor(detail: BoundChildDetail) {
    super(
      `process ${detail.pid} did not end within ${detail.graceMs} ms after SIGKILL`
    );
    this.code = detail.code;
    this.detail = detail;
  }
}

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
              new BoundChildFailure({
                code: "NOT_ENDED_AFTER_KILL",
                pid: child.pid,
                graceMs,
              })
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
