import { isJsonObject, readJson } from "./json-read-support.ts";
import type { TieredOwner } from "./tiered-owner-support.ts";

/** 진단 줄 하나에서 시험이 보는 것. 글은 사람이 읽는 안내라 돌려주지 않는다. 줄에 없는 칸은 여기에도 없다. */
export type LoggedDiagnostic = {
  event: string;
  fields?: Record<string, unknown>;
  cause?: string;
};

/** 진단 한 줄로 읽을 수 없다. `given`은 console 호출의 인자 전부나 출력의 한 줄, `cause`는 칸(JSON)을 읽지 못한 까닭이다. */
export class NotOneDiagnosticLine extends Error {
  override readonly name = "NotOneDiagnosticLine";
  readonly code = "NOT_ONE_DIAGNOSTIC_LINE";
  readonly given: readonly unknown[];
  constructor(given: readonly unknown[], options?: ErrorOptions) {
    super(`not one diagnostic line: ${given.map(String).join(", ")}`, options);
    this.given = given;
  }
}

function readDiagnostic(given: readonly unknown[]): LoggedDiagnostic {
  const [line, ...rest] = given;
  const [, event, fields, cause] =
    typeof line === "string" && rest.length === 0
      ? (/^\[([^\s[\].]+\.[^\s[\].]+)\] [^{}\r\n]+?(?: (\{.*\}))?(?: \(([^()\s]+)\))?$/.exec(
          line
        ) ?? [])
      : [];
  if (event === undefined) throw new NotOneDiagnosticLine(given);
  try {
    return {
      event,
      ...(fields !== undefined && {
        fields: readJson(fields, isJsonObject, `the fields of ${event}`),
      }),
      ...(cause !== undefined && { cause }),
    };
  } catch (error) {
    throw new NotOneDiagnosticLine(given, { cause: error });
  }
}

/** 다른 프로그램의 출력에 든 진단. `[묶음.사건]`으로 시작하지 않는 줄(준비 줄, 다른 프로그램의 글)은 건너뛰고, 그렇게 시작하면서 진단 모양이 아닌 줄은 던진다. */
export const diagnosticsIn = (output: string): LoggedDiagnostic[] =>
  output
    .split(/\r?\n/)
    .filter((line) => /^\[[^\s[\]]+\.[^\s[\]]+\]/.test(line))
    .map((line) => readDiagnostic([line]));

type Level = "info" | "warn" | "error";

export type WatchedDiagnostics = {
  /** 지금까지 온 진단, 온 차례대로. 진단 줄 하나가 아닌 호출이 섞였으면 던진다. */
  seen: () => LoggedDiagnostic[];
  /** 지금까지 온 줄 그대로. 글에 없어야 할 값을 볼 때만 쓴다. `seen`이 던질 것이 섞였으면 같게 던진다. */
  text: () => string;
  /** 부른 뒤 처음 오는 진단까지. 그 진단을 일으킬 일보다 먼저 부르고, 소유자의 `wait`로 기다린다. */
  next: () => ReturnType<TieredOwner["signal"]>["arrived"];
};

/** 이 시험이 이미 지켜보거나 한 부름에 두 번 적은 단계다: 겹치면 먼저 것이 아무것도 받지 못한 채 "진단이 없었다"로 통과한다. */
export class DiagnosticsAlreadyWatched extends Error {
  override readonly name = "DiagnosticsAlreadyWatched";
  readonly code = "DIAGNOSTICS_ALREADY_WATCHED";
  readonly level: Level;
  constructor(level: Level) {
    super(`console.${level} is already watched by this test`);
    this.level = level;
  }
}

/** 되돌린 뒤에는 `console`에 없으므로 남아 있어도 다음 시험을 막지 않는다. */
const watching = new WeakSet<(typeof console)[Level]>();

/** 그 단계들의 진단을 받아 적고 출력은 가린다. 소유자의 정리가 되돌린다. console을 바꾸는 시험 코드는 이 함수뿐이다. */
export function watchDiagnostics(
  owner: Pick<TieredOwner, "restore" | "signal">,
  ...levels: [Level, ...Level[]]
): WatchedDiagnostics {
  const calls: unknown[][] = [];
  const awaited: (() => void)[] = [];
  const record = (...call: unknown[]) => {
    calls.push(call);
    for (const fire of awaited.splice(0)) fire();
  };
  // 하나라도 거절할 것이면 아무 단계도 바꾸지 않는다: 부른 쪽은 받은 것이 없어 바뀐 단계의 진단을 볼 수 없다.
  for (const [index, level] of levels.entries())
    if (watching.has(console[level]) || levels.indexOf(level) !== index)
      throw new DiagnosticsAlreadyWatched(level);
  for (const level of levels) {
    const before = console[level];
    owner.restore(() => {
      console[level] = before;
    }, `watching console.${level}`);
    const watch = (...call: unknown[]) => record(...call);
    watching.add(watch);
    console[level] = watch;
  }
  return {
    seen: () => calls.map(readDiagnostic),
    text: () => {
      calls.map(readDiagnostic);
      return calls.flat().join("\n");
    },
    next: () => {
      const { fire, arrived } = owner.signal();
      awaited.push(fire);
      return arrived;
    },
  };
}
