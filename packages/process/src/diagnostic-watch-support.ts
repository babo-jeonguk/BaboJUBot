import type { TieredOwner } from "./tiered-owner-support.ts";

/** 진단 줄 하나에서 시험이 보는 것. 글은 사람이 읽는 안내라 돌려주지 않는다. 줄에 없는 칸은 여기에도 없다. */
export type LoggedDiagnostic = {
  event: string;
  fields?: Record<string, unknown>;
  cause?: string;
};

function readDiagnostic(line: string): LoggedDiagnostic | undefined {
  const [, event, fields, cause] =
    /^\[([^\s[\].]+\.[^\s[\].]+)\] [^{}\r\n]+?(?: (\{.*\}))?(?: \(([^()\s]+)\))?$/.exec(
      line
    ) ?? [];
  if (event === undefined) return undefined;
  return {
    event,
    ...(fields !== undefined && {
      fields: JSON.parse(fields) as Record<string, unknown>,
    }),
    ...(cause !== undefined && { cause }),
  };
}

/** console 호출 하나가 `diagnostic`이 남긴 줄 하나가 아니다. */
export class NotOneDiagnosticLine extends Error {
  override readonly name = "NotOneDiagnosticLine";
  readonly call: readonly unknown[];
  constructor(call: readonly unknown[]) {
    super(
      `a log call did not pass one diagnostic line: ${call.map(String).join(", ")}`
    );
    this.call = call;
  }
}

/** 로그 호출마다의 진단. `diagnostic`이 남긴 줄이 아닌 호출이 섞여 있으면 던진다. */
export function loggedDiagnostics(
  calls: readonly (readonly unknown[])[]
): LoggedDiagnostic[] {
  return calls.map((call) => {
    const [line, ...rest] = call;
    const read =
      typeof line === "string" && rest.length === 0
        ? readDiagnostic(line)
        : undefined;
    if (!read) throw new NotOneDiagnosticLine(call);
    return read;
  });
}

/** 다른 프로그램의 출력에 든 진단. `[묶음.사건]`으로 시작하지 않는 줄(준비 줄, 다른 프로그램의 글)은 건너뛰고, 그렇게 시작하면서 진단 모양이 아닌 줄은 던진다. */
export const diagnosticsIn = (output: string): LoggedDiagnostic[] =>
  output.split(/\r?\n/).flatMap((line) => {
    const read = readDiagnostic(line);
    if (!read && /^\[[^\s[\]]+\.[^\s[\]]+\]/.test(line))
      throw new Error(`a printed line is not one diagnostic line: ${line}`);
    return read ?? [];
  });

type Level = "info" | "warn" | "error";

export type WatchedDiagnostics = {
  /** 지금까지 온 진단, 온 차례대로. 진단 줄 하나가 아닌 호출이 섞였으면 던진다. */
  seen: () => LoggedDiagnostic[];
  /** 지금까지 온 줄 그대로. 글에 없어야 할 값을 볼 때만 쓴다. `seen`이 던질 것이 섞였으면 같게 던진다. */
  text: () => string;
  /** 부른 뒤 처음 오는 진단까지. 그 진단을 일으킬 일보다 먼저 부르고, 소유자의 `wait`로 기다린다. */
  next: () => ReturnType<TieredOwner["signal"]>["arrived"];
};

/** 이 시험이 이미 지켜보는 단계다: 겹치면 먼저 것이 아무것도 받지 못한 채 "진단이 없었다"로 통과한다. */
export class DiagnosticsAlreadyWatched extends Error {
  override readonly name = "DiagnosticsAlreadyWatched";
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
  for (const level of levels) {
    const before = console[level];
    if (watching.has(before)) throw new DiagnosticsAlreadyWatched(level);
    owner.restore(() => {
      console[level] = before;
    }, `watching console.${level}`);
    const watch = (...call: unknown[]) => record(...call);
    watching.add(watch);
    console[level] = watch;
  }
  return {
    seen: () => loggedDiagnostics(calls),
    text: () => {
      loggedDiagnostics(calls);
      return calls.flat().join("\n");
    },
    next: () => {
      const { fire, arrived } = owner.signal();
      awaited.push(fire);
      return arrived;
    },
  };
}
