// 시험 러너 모듈(vitest·node:test)을 불러오지 않아 vitest·node:test·Playwright가 함께 쓴다. 화면 패키지의 시험 타입 검사도 이 파일을 읽는다.
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";

export type ReadySource =
  ChildProcess | { child: ChildProcess; output: "stdout" | "stderr" };

export type ReadyLineDetail =
  | { code: "EXITED"; shown: string }
  | { code: "OUTPUT_OPEN"; shown: string; outputEndMs: number }
  | { code: "NO_LINE"; shown: string; timeoutMs: number }
  | { code: "NOT_PIPED"; output: "stdout" | "stderr" };

function readyLineMessage(detail: ReadyLineDetail) {
  switch (detail.code) {
    case "EXITED":
      return `exited before printing ${detail.shown}`;
    case "OUTPUT_OPEN":
      return `exited without printing ${detail.shown}, and its output did not end within ${detail.outputEndMs} ms (a descendant may hold it)`;
    case "NO_LINE":
      return `no ${detail.shown} line within ${detail.timeoutMs} ms`;
    case "NOT_PIPED":
      return `the program's ${detail.output} is not a pipe; spawn it with ${detail.output} "pipe" to read its lines`;
  }
}

/** 프로그램이 준비 줄을 쓰지 않았거나 줄을 읽을 관이 없다. `shown`은 기다린 줄(글이나 정규식)을 글로 쓴 것이다. */
export class ReadyLineFailure extends Error {
  override readonly name = "ReadyLineFailure";
  readonly code: ReadyLineDetail["code"];
  readonly detail: ReadyLineDetail;
  constructor(detail: ReadyLineDetail, options?: ErrorOptions) {
    super(readyLineMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

const sourceParts = (source: ReadySource) =>
  "output" in source ? source : { child: source, output: "stdout" as const };

/**
 * 프로그램의 고른 출력 위의 줄 대상. 완전한 줄마다 `line`(앞뒤 공백을 뺀 글)을, 출력이 끝나면(이미 끝났으면 다음 차례에) `end`를 한 번 낸다.
 * 시간을 재지 않는다. 출력이 끝나거나 `close`를 부르면 출력의 듣기를 뗀다. 끝에 남은 줄바꿈 없는 조각은 내지 않는다.
 */
export class OutputLines extends EventEmitter {
  readonly close: () => void;
  constructor(source: ReadySource) {
    super();
    const { child, output } = sourceParts(source);
    const stream = child[output];
    if (!stream) throw new ReadyLineFailure({ code: "NOT_PIPED", output });
    let buffer = "";
    const read = (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let newline; (newline = buffer.indexOf("\n")) >= 0;) {
        const taken = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        this.emit("line", taken);
      }
    };
    // 띄우지 못한 프로그램의 출력은 `end` 없이 닫힌다.
    const ended = () => {
      this.close();
      this.emit("end");
    };
    this.close = () => {
      stream.off("data", read);
      stream.off("end", ended);
      stream.off("close", ended);
    };
    // 이미 끝난 출력에는 `end`가 다시 오지 않는다.
    if (stream.readableEnded || stream.destroyed) {
      queueMicrotask(() => this.emit("end"));
      return;
    }
    stream.on("data", read);
    stream.once("end", ended);
    stream.once("close", ended);
  }
}

/**
 * 줄 대상의 `line` 사건이 기다린 줄인지 본다(`observe(lines, "line", { until })`에 쓴다). 글은 같은 줄, 정규식은 맞는 줄이다.
 * 정규식은 `search`로 본다: `test`와 달리 `g`·`y` 정규식의 `lastIndex`에 판정이 달리지 않는다.
 */
export const lineMatching =
  (line: string | RegExp) =>
  (args: unknown[]): args is [string] => {
    const [text] = args;
    if (typeof text !== "string") return false;
    return typeof line === "string" ? text === line : text.search(line) !== -1;
  };

/**
 * 줄 대상(`OutputLines`)에 시한을 얹은 입구(소유자 단계 밖에서 쓰는 쪽). 출력이 줄 없이 끝나면 EXITED, 프로그램의 `error`는 그대로 거절한다.
 * 프로그램이 끝난(`exit`) 뒤에도 출력이 끝나기 전까지는 줄이 닿을 수 있어 계속 읽고, exit 뒤 출력의 끝은 `outputEndMs` 안에서 확인한다.
 */
export function readyLine(
  source: ReadySource,
  line: string | RegExp = "ready",
  timeoutMs = 10_000,
  outputEndMs = 10_000
) {
  const { child } = sourceParts(source);
  let lines: OutputLines;
  try {
    lines = new OutputLines(source);
  } catch (error) {
    return Promise.reject(error);
  }
  const shown = String(line);
  const matches = lineMatching(line);
  return new Promise<string>((resolve, reject) => {
    let outputEnd: ReturnType<typeof setTimeout> | undefined;
    const settle = (end: () => void) => {
      clearTimeout(timer);
      clearTimeout(outputEnd);
      lines.close();
      lines.off("line", heard);
      lines.off("end", ended);
      child.off("error", done);
      child.off("exit", exited);
      end();
    };
    const done = (error: Error) => settle(() => reject(error));
    const heard = (text: string) => {
      if (matches([text])) settle(() => resolve(text));
    };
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
    lines.on("line", heard);
    lines.once("end", ended);
    child.once("error", done);
    child.once("exit", exited);
  });
}
