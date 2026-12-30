import { failureMessage } from "@babojubot/contracts/failure";
import { diagnosticLimits, type TierName } from "./test-tiers.ts";
import type { StageCode, StageCodes } from "./within-support.ts";

type CodedStage = { code: StageCode; what?: string };

/** 기한이 지날 때 기다리던 단계. 진행을 알리는 단계는 그때 하던 일(`doing`)이나, 그것을 읽지 못한 원인(`progressFailure`)을 함께 둔다. */
export type WaitingCoded =
  | CodedStage
  | (CodedStage & { doing: string })
  | (CodedStage & { progressFailure: unknown });

/** 소유자 등록부에서 아직 끝나지 않은 것. `capMs`는 선언한 상한, `elapsedMs`는 시작 뒤 소유자 시계로 지난 시간이다. */
export type InProgress = {
  kind:
    | "acquisition"
    | "step"
    | "release"
    | "judgement"
    | "release after the end"
    | "folder removal";
  what: string;
  stage: StageCode | undefined;
  capMs: number;
  elapsedMs: number;
  cancelled: boolean;
};

type StageBudget<C extends StageCode> = {
  budget: "stage";
  stage: C;
  subject: StageCodes[C];
  ms: number;
  what?: string;
  waiting?: readonly WaitingCoded[];
  inProgress?: readonly InProgress[];
};

type TestBudget = {
  budget: "test";
  tier: TierName;
  ms: number;
  waiting: readonly WaitingCoded[];
  inProgress: readonly InProgress[];
};

/** 구조 필드가 없는 단계 code. 한 형으로 묶어야 code가 늘어도 상세의 합집합이 code 수만큼 커지지 않는다. */
type BareCode = {
  [C in StageCode]: StageCodes[C] extends Record<string, never> ? C : never;
}[StageCode];
type FieldedCode = Exclude<StageCode, BareCode>;

export type StageTimeoutDetail =
  | StageBudget<BareCode>
  | { [C in FieldedCode]: StageBudget<C> }[FieldedCode]
  | TestBudget;

const summaryOf = (detail: StageTimeoutDetail) =>
  detail.budget === "test"
    ? `the test did not end within its ${detail.tier} tier of ${detail.ms} ms`
    : `${detail.stage}${detail.what === undefined ? "" : ` (${detail.what})`} did not end within ${detail.ms} ms`;

const waitingNamed = (waiting: WaitingCoded) => {
  const named =
    waiting.what === undefined
      ? waiting.code
      : `${waiting.code} (${waiting.what})`;
  if ("doing" in waiting) return `${named}: ${waiting.doing}`;
  if ("progressFailure" in waiting) {
    const failure = waiting.progressFailure;
    return `${named}: its progress could not be read: ${failureMessage(failure)}`;
  }
  return named;
};

const entryNamed = (entry: InProgress) =>
  `- ${entry.kind} ${entry.what}${entry.stage === undefined ? "" : ` [${entry.stage}]`}, cap ${entry.capMs} ms, ${entry.elapsedMs} ms in${entry.cancelled ? ", cancelled" : ""}`;

/** 글에는 가장 오래 돈 것부터 정한 수만 싣고 항목마다 자른다. 같은 시간이면 등록한 차례다. */
function messageOf(detail: StageTimeoutDetail) {
  const waiting = detail.waiting ?? [];
  const inProgress = detail.inProgress ?? [];
  const longest = inProgress
    .map((entry, at) => ({ entry, at }))
    .sort((a, b) => b.entry.elapsedMs - a.entry.elapsedMs || a.at - b.at)
    .slice(0, diagnosticLimits.items)
    .map(({ entry }) => entryNamed(entry).slice(0, diagnosticLimits.chars));
  const more = inProgress.length - longest.length;
  return [
    summaryOf(detail),
    ...(waiting.length
      ? [`waiting: ${waiting.map(waitingNamed).join("; ")}`]
      : []),
    ...(inProgress.length
      ? [
          "in progress, longest first:",
          ...longest,
          ...(more > 0 ? [`- and ${more} more`] : []),
        ]
      : []),
  ].join("\n");
}

/**
 * 시한에 걸린 단계(`budget: "stage"`)나 본문 티어(`budget: "test"`). 시험은 code·`subject`·`tier`·`ms`로 가린다.
 * 부른 쪽이 준 글(`what`)은 필드로 두지 않아 형이 그 비교를 막는다.
 */
export class StageTimeout extends Error {
  override readonly name = "StageTimeout";
  readonly budget: "stage" | "test";
  readonly stage: StageCode | undefined;
  readonly subject: StageCodes[StageCode] | undefined;
  readonly tier: TierName | undefined;
  readonly ms: number;
  readonly waiting: readonly WaitingCoded[];
  readonly inProgress: readonly InProgress[];
  /** 글의 첫 줄. 함께 알리는 실패와 늦은 실패의 글에 쓴다. */
  readonly summary: string;
  constructor(detail: StageTimeoutDetail, options?: ErrorOptions) {
    super(messageOf(detail), options);
    this.budget = detail.budget;
    this.stage = detail.budget === "stage" ? detail.stage : undefined;
    this.subject = detail.budget === "stage" ? detail.subject : undefined;
    this.tier = detail.budget === "test" ? detail.tier : undefined;
    this.ms = detail.ms;
    this.waiting = detail.waiting ?? [];
    this.inProgress = detail.inProgress ?? [];
    this.summary = summaryOf(detail);
  }
}

/** 기다림을 시작한 자리의 프레임만 쥔다. 글은 시한이 지나 읽을 때 만들어진다. */
export type CallSite = { readonly stack?: string };

/** `entrance`는 지금 돌고 있는 입구 함수다: 그 안쪽 프레임을 빼 부른 쪽의 줄부터 남긴다. */
export function callSiteOf(entrance: (...args: never[]) => unknown): CallSite {
  const site = {};
  Error.captureStackTrace(site, entrance);
  return site;
}

/** 시한 실패의 스택을 기다림을 시작한 자리의 것으로 바꾼다. 읽을 프레임이 없으면 그대로 둔다. */
export function timedOutAt<F extends Error>(failure: F, site: CallSite): F {
  const frames = /^ +at [^]*/m.exec(site.stack ?? "")?.[0];
  if (frames !== undefined)
    failure.stack = `${failure.name}: ${failure.message}\n${frames}`;
  return failure;
}

/** 폴더 지우기의 시한 실패. 소유자의 지우기와 `removeFolderWithin`이 같은 모양으로 낸다. */
export const folderRemoveTimeout = (
  folder: string,
  ms: number,
  diagnostics: Pick<
    StageBudget<"FOLDER_REMOVE">,
    "what" | "waiting" | "inProgress"
  > = {},
  options?: ErrorOptions
) =>
  new StageTimeout(
    {
      budget: "stage",
      stage: "FOLDER_REMOVE",
      subject: { folder },
      ms,
      ...diagnostics,
    },
    options
  );

/** 시험 본문 기한의 실패면 다른 프로세스로 옮길 그 구조 값, 아니면 `undefined`. 자식 시험이 받은 실패가 그 기한의 실패였는지 가린다. */
export function testBudgetOf(
  failure: unknown
): Pick<StageTimeout, "budget" | "tier" | "ms"> | undefined {
  if (!(failure instanceof StageTimeout) || failure.budget !== "test")
    return undefined;
  return { budget: failure.budget, tier: failure.tier, ms: failure.ms };
}

/**
 * 진단 필드에서 시간 값과 글을 뺀 투영. 시험은 이 결과 전체를 차례까지 비교한다. 구조 필드만 읽어 다른 프로세스에서 건너온
 * 실패(class가 `Error`로 바뀐 것)에도 쓴다.
 */
export function stagesOf(failure: {
  waiting: readonly { code: string }[];
  inProgress: readonly { kind: string; stage?: string; cancelled: boolean }[];
}) {
  return {
    waiting: failure.waiting.map((waiting) => ({
      code: waiting.code,
      progress:
        "doing" in waiting
          ? ("read" as const)
          : "progressFailure" in waiting
            ? ("unread" as const)
            : ("none" as const),
    })),
    inProgress: failure.inProgress.map(({ kind, stage, cancelled }) => ({
      kind,
      stage,
      cancelled,
    })),
  };
}
