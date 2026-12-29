import { diagnostic } from "@babojubot/contracts/diagnostic";
import type { TreeSignal } from "@babojubot/process";

/** 끝까지 받은 출력. */
type Printed = { stdout: string; stderr: string };

const noOutput: Printed = { stdout: "", stderr: "" };

/** 띄운 프로그램이 끝난 모양. */
export type ProbeEnd =
  | { code: "EXITED"; exitCode: number }
  | { code: "SIGNALLED"; signal: TreeSignal | null }
  | {
      code: "STOPPED";
      stopped: "limit" | "aborted" | "output";
      signal: TreeSignal | null;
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

/** 준비 확인이 답을 내지 못한 까닭을 남긴다. 프로그램의 글은 담지 않는다(로그인 내용이 섞일 수 있음). */
export function reportReadinessFailure(
  connectionId: string,
  error: unknown
): void {
  const failed = error instanceof ProbeFailure ? error : undefined;
  diagnostic(
    "warn",
    "provider.readiness-check-failed",
    "a readiness check failed",
    {
      fields: { connectionId, failure: failed?.detail },
      cause: failed?.cause ?? error,
    }
  );
}
