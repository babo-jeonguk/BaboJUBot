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

/**
 * 프로그램이 끝난(`exit`) 뒤에도 출력이 끝나기(`end`) 전까지는 줄이 닿을 수 있어 계속 읽고, exit 뒤 출력의 끝은 `outputEndMs` 안에서 확인한다(넘기면 실패).
 * 맞은 줄 뒤에 같은 조각으로 온 출력은 버린다: 다음 줄을 기다리려면 첫 기다림이 끝난 바로 그 차례에 다음 기다림을 건다.
 */
export function readyLine(
  source: ReadySource,
  line: string | RegExp = "ready",
  timeoutMs = 10_000,
  outputEndMs = 10_000
) {
  const { child, output } =
    "output" in source ? source : { child: source, output: "stdout" as const };
  const stream = child[output];
  if (!stream)
    return Promise.reject(
      new TypeError(
        `the program's ${output} is not a pipe; spawn it with ${output} "pipe" to read its ready line`
      )
    );
  // 정규식은 `search`로 본다: `test`와 달리 `g`·`y` 정규식의 `lastIndex`에 판정이 달리지 않는다.
  const matches = (text: string) =>
    typeof line === "string" ? text === line : text.search(line) !== -1;
  const shown = String(line);
  return new Promise<string>((resolve, reject) => {
    let buffer = "";
    let outputEnd: ReturnType<typeof setTimeout> | undefined;
    const settle = (end: () => void) => {
      clearTimeout(timer);
      clearTimeout(outputEnd);
      stream.off("data", read);
      stream.off("end", ended);
      child.off("error", fail);
      child.off("exit", exited);
      end();
    };
    const done = (error: Error) => settle(() => reject(error));
    const read = (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let newline; (newline = buffer.indexOf("\n")) >= 0;) {
        const taken = buffer.slice(0, newline).trim();
        if (matches(taken)) return settle(() => resolve(taken));
        buffer = buffer.slice(newline + 1);
      }
    };
    const fail = (error: Error) => done(error);
    const ended = () => done(new ReadyLineFailure({ code: "EXITED", shown }));
    const exited = () => {
      outputEnd = setTimeout(
        () =>
          done(
            new ReadyLineFailure({ code: "OUTPUT_OPEN", shown, outputEndMs })
          ),
        outputEndMs
      );
    };
    const timer = setTimeout(
      () => done(new ReadyLineFailure({ code: "NO_LINE", shown, timeoutMs })),
      timeoutMs
    );
    stream.on("data", read);
    stream.once("end", ended);
    child.once("error", fail);
    child.once("exit", exited);
  });
}
