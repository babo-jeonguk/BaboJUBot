// vitest·node 값 모듈을 불러오지 않아 vitest·node:test·Playwright가 함께 쓴다. 화면 패키지의 시험 타입 검사도 이 파일을 읽는다.
import type { ChildProcess } from "node:child_process";

export type ReadySource =
  ChildProcess | { child: ChildProcess; output: "stdout" | "stderr" };

export type ReadyLineDetail =
  | { code: "EXITED"; shown: string }
  | { code: "OUTPUT_OPEN"; shown: string; outputEndMs: number }
  | { code: "NO_LINE"; shown: string; timeoutMs: number };

function readyLineMessage(detail: ReadyLineDetail) {
  switch (detail.code) {
    case "EXITED":
      return `exited before printing ${detail.shown}`;
    case "OUTPUT_OPEN":
      return `exited without printing ${detail.shown}, and its output did not end within ${detail.outputEndMs} ms (a descendant may hold it)`;
    case "NO_LINE":
      return `no ${detail.shown} line within ${detail.timeoutMs} ms`;
  }
}

/** 프로그램이 준비 줄을 쓰지 않았다. `shown`은 기다린 줄(글이나 정규식)을 글로 쓴 것이다. */
export class ReadyLineFailure extends Error {
  override readonly name = "ReadyLineFailure";
  readonly code: ReadyLineDetail["code"];
  readonly detail: ReadyLineDetail;
  constructor(detail: ReadyLineDetail) {
    super(readyLineMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

const sourceParts = (source: ReadySource) =>
  "output" in source ? source : { child: source, output: "stdout" as const };

/**
 * 고른 출력에서 맞는 첫 완전한 줄을 기다린다. 타이머가 없다: 출력이 끝나면(`end`) EXITED로, 프로그램의 `error`는 그대로, `signal`이 멈추면
 * 그 사유 그대로 거절하고, 어느 길이든 단 듣기를 모두 뗀다. 맞은 줄 뒤에 같은 조각으로 온 출력은 버린다.
 */
export function lineArrival(
  source: ReadySource,
  line: string | RegExp,
  signal: AbortSignal
): Promise<string> {
  const { child, output } = sourceParts(source);
  const stream = child[output];
  if (!stream)
    return Promise.reject(
      new TypeError(
        `the program's ${output} is not a pipe; spawn it with ${output} "pipe" to read its ready line`
      )
    );
  if (signal.aborted) return Promise.reject(signal.reason);
  const shown = String(line);
  // 이미 끝난 출력에는 `end`가 다시 오지 않는다.
  if (stream.readableEnded)
    return Promise.reject(new ReadyLineFailure({ code: "EXITED", shown }));
  // 정규식은 `search`로 본다: `test`와 달리 `g`·`y` 정규식의 `lastIndex`에 판정이 달리지 않는다.
  const matches = (text: string) =>
    typeof line === "string" ? text === line : text.search(line) !== -1;
  return new Promise<string>((resolve, reject) => {
    let buffer = "";
    const settle = (end: () => void) => {
      stream.off("data", read);
      stream.off("end", ended);
      child.off("error", fail);
      signal.removeEventListener("abort", stopped);
      end();
    };
    const read = (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let newline; (newline = buffer.indexOf("\n")) >= 0;) {
        const taken = buffer.slice(0, newline).trim();
        if (matches(taken)) return settle(() => resolve(taken));
        buffer = buffer.slice(newline + 1);
      }
    };
    const fail = (error: Error) => settle(() => reject(error));
    const ended = () =>
      settle(() => reject(new ReadyLineFailure({ code: "EXITED", shown })));
    const stopped = () => settle(() => reject(signal.reason));
    stream.on("data", read);
    stream.once("end", ended);
    child.once("error", fail);
    signal.addEventListener("abort", stopped, { once: true });
  });
}

/**
 * `lineArrival`에 시한을 얹은 입구(소유자 단계 밖에서 쓰는 쪽). 프로그램이 끝난(`exit`) 뒤에도 출력이 끝나기 전까지는 줄이 닿을 수 있어
 * 계속 읽고, exit 뒤 출력의 끝은 `outputEndMs` 안에서 확인한다(넘기면 실패).
 */
export function readyLine(
  source: ReadySource,
  line: string | RegExp = "ready",
  timeoutMs = 10_000,
  outputEndMs = 10_000
) {
  const { child } = sourceParts(source);
  const shown = String(line);
  const stop = new AbortController();
  let outputEnd: ReturnType<typeof setTimeout> | undefined;
  const exited = () => {
    outputEnd = setTimeout(
      () =>
        stop.abort(
          new ReadyLineFailure({ code: "OUTPUT_OPEN", shown, outputEndMs })
        ),
      outputEndMs
    );
  };
  const timer = setTimeout(
    () =>
      stop.abort(new ReadyLineFailure({ code: "NO_LINE", shown, timeoutMs })),
    timeoutMs
  );
  child.once("exit", exited);
  return lineArrival(source, line, stop.signal).finally(() => {
    clearTimeout(timer);
    clearTimeout(outputEnd);
    child.off("exit", exited);
  });
}
