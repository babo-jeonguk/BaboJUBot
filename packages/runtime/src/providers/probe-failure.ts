import { failureCode } from "@babojubot/contracts";

/** 끝까지 받은 출력. */
type Printed = { stdout: string; stderr: string };

const noOutput: Printed = { stdout: "", stderr: "" };

/** 띄운 프로그램이 끝난 모양. */
export type ProbeEnd =
  | { code: "EXITED"; exitCode: number }
  | { code: "SIGNALLED"; signal: NodeJS.Signals | null }
  | {
      code: "STOPPED";
      stopped: "limit" | "aborted" | "output";
      signal: NodeJS.Signals | null;
    };

export type ProbeFailureDetail =
  | { code: "PROGRAM_MISSING" }
  | { code: "NOT_STARTED" }
  | { code: "NOT_CONFIRMED_STOPPED" }
  /** 프로그램은 모두 끝났고 출력만 열려 있었다. 받은 글은 끝을 알 수 없어 주지 않는다. */
  | { code: "OUTPUT_OPEN_AFTER_END" }
  /** 잘린 글로는 아무것도 판단할 수 없으므로 글을 함께 주지 않는다. */
  | { code: "OUTPUT_OVER_LIMIT"; end: ProbeEnd }
  | ProbeEnd;

/** 짧은 확인 명령(`runProbe`)이 답을 내지 못했다. 프로그램의 글은 로그에 딸려 나가지 않게 `printedBy`로만 읽는다. */
export class ProbeFailure extends Error {
  override readonly name = "ProbeFailure";
  readonly detail: ProbeFailureDetail;
  readonly code: ProbeFailureDetail["code"];
  readonly #printed: Printed;
  constructor(
    detail: ProbeFailureDetail,
    {
      printed = noOutput,
      ...options
    }: ErrorOptions & { printed?: Printed } = {}
  ) {
    super(`The program gave no usable answer (${detail.code})`, options);
    this.detail = detail;
    this.code = detail.code;
    this.#printed = printed;
  }
  /** 실패한 명령이 끝까지 낸 글. 없거나 잘렸으면 빈 글이다. 판단에만 쓰고 공개 기록에 옮기지 않는다. */
  static printedBy(error: unknown): Printed {
    return error instanceof ProbeFailure ? error.#printed : noOutput;
  }
}

/** 스스로 끝나며 낸 종료 코드. 다른 실패이거나 출력이 잘렸으면 없다. */
export const probeExitCode = (error: unknown): number | undefined =>
  error instanceof ProbeFailure && error.detail.code === "EXITED"
    ? error.detail.exitCode
    : undefined;

export const programMissing = (error: unknown): boolean =>
  error instanceof ProbeFailure && error.code === "PROGRAM_MISSING";

function endText(end: ProbeEnd): string {
  switch (end.code) {
    case "EXITED":
      return `exit ${end.exitCode}`;
    case "SIGNALLED":
      return end.signal ?? "no exit code or signal";
    case "STOPPED":
      return `stopped: ${end.stopped}${end.signal ? `, signal ${end.signal}` : ""}`;
  }
}

/** 로그에 남길 끝난 까닭. 프로그램의 글은 담지 않는다(로그인 내용이 섞일 수 있음). */
export function probeEnding(error: unknown): string {
  if (!(error instanceof ProbeFailure)) return failureCode(error);
  const { detail } = error;
  switch (detail.code) {
    case "EXITED":
    case "SIGNALLED":
    case "STOPPED":
      return endText(detail);
    case "OUTPUT_OVER_LIMIT":
      return `output over the limit, ${endText(detail.end)}`;
    case "PROGRAM_MISSING":
    case "NOT_STARTED":
    case "NOT_CONFIRMED_STOPPED":
    case "OUTPUT_OPEN_AFTER_END":
      return failureCode(error.cause);
  }
}
