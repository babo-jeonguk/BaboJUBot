// 시험이 띄운 프로그램의 준비 줄 기다림. vitest·node 값 모듈을 불러오지 않아 vitest·node:test·Playwright가 함께 쓴다
// (`@babojubot/process/test-support`·`/testing`이 내보낸다). 화면 패키지의 시험 타입 검사도 이 파일을 읽는다.
import type { ChildProcess } from "node:child_process";

/**
 * 준비 줄을 읽을 곳. 프로그램만 주면 표준 출력을 읽는다. 준비 줄을 오류 출력에 쓰는 프로그램(표준 출력은 다른 데 쓰거나 일부러 읽지
 * 않는 장면)은 `{ child, output: "stderr" }`로 고른다.
 */
export type ReadySource =
  ChildProcess | { child: ChildProcess; output: "stdout" | "stderr" };

/**
 * 시험이 띄운 프로그램의 준비 줄을 기다려 그 줄을 돌려준다. `line`이 글자면 앞뒤 공백을 뺀 완전한 줄이 그와 같을 때, 정규식이면
 * 그 정규식이 맞는 첫 완전한 줄(앞뒤 공백을 뺀 것)에서 끝난다. 바뀌는 값을 담은 줄(서버 주소 등)은 정규식으로 받고, 그 값의 해석과
 * 검증은 부르는 쪽이 한다. 그 전에 오류·시한이면 실패한다. 읽는 출력은 `source`가 정한다(기본 표준 출력, `ReadySource`).
 * 프로그램이 끝난(`exit`) 뒤에도 출력이 끝나기(`end`) 전까지는 줄이 닿을 수 있어 계속 읽는다(#286). 출력이 줄 없이 끝나면 준비 전에
 * 끝난 것이다. 출력을 물려받은 자손이 출력을 쥐고 있으면 끝이 오지 않으므로, exit 뒤 출력의 끝은 `outputEndMs` 안에서 확인하고
 * 넘기면 끝을 확인하지 못했다고 실패한다(끝났다고 보지 않는다). 전체 시한(`timeoutMs`)은 따로 둔다. 맞은 줄 뒤에 같은 조각으로 온
 * 출력은 읽지 않고 버린다: 같은 출력에서 다음 줄을 기다리려면 첫 기다림이 끝난 바로 그 차례에 다음 기다림을 건다.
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
    /** 듣기·타이머를 풀고 `end`로 끝낸다(받은 줄 또는 실패). */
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
    const ended = () => done(new Error(`exited before printing ${shown}`));
    const exited = () => {
      outputEnd = setTimeout(
        () =>
          done(
            new Error(
              `exited without printing ${shown}, and its output did not end within ${outputEndMs} ms (a descendant may hold it)`
            )
          ),
        outputEndMs
      );
    };
    const timer = setTimeout(
      () => done(new Error(`no ${shown} line within ${timeoutMs} ms`)),
      timeoutMs
    );
    stream.on("data", read);
    stream.once("end", ended);
    child.once("error", fail);
    child.once("exit", exited);
  });
}
