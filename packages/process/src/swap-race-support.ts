import { readFile } from "node:fs/promises";
import { attemptAll } from "@babojubot/contracts/failure";
import {
  isEither,
  isMaybe,
  isNumber,
  isObjectOf,
  isOneOf,
  isText,
  readJson,
  type Is,
} from "./json-read-support.ts";
import type {
  FileOperation,
  plannedFileActions,
} from "./swap-race-run/operations.ts";

export type SwapRacePlan = {
  /** 바꿔치는 단계와 되돌리는 단계(1부터). 프로그램이 그 전에 끝나면 닿지 않은 것으로 남는다. */
  swapAt: number;
  restoreAt: number;
  from: string;
  to: string;
  /** `move`는 `to`를 그 자리로 옮기고, 나머지는 `to`로 가는 링크를 그 자리에 둔다. */
  kind: "dir" | "file" | "move";
  /** 단계로 셀 파일 작업. */
  watched: readonly FileOperation[];
  record: string;
};
export type SwapRaceStep =
  | { state: "not_reached" | "done" }
  | {
      state: "failed";
      /** 실패 전에 끝난 파일 작업 수. 0이면 아무것도 바뀌지 않았다. */
      completed: number;
      code?: string;
      message: string;
    };
export type SwapRaceRecord = {
  steps: number;
  swap: SwapRaceStep;
  restore: SwapRaceStep;
};

const isRaceStep: Is<SwapRaceStep> = isEither(
  isObjectOf({ state: isOneOf("not_reached", "done") }),
  isObjectOf({
    state: isOneOf("failed"),
    completed: isNumber,
    code: isMaybe(isText),
    message: isText,
  })
);
const isRaceRecord: Is<SwapRaceRecord> = isObjectOf({
  steps: isNumber,
  swap: isRaceStep,
  restore: isRaceStep,
});

/** `--import`에 줄 module의 주소. 계획은 그 프로그램의 환경 `PLAN`에 JSON으로 넘긴다. */
export const swapRacePreload = new URL(
  "./swap-race-run/preload.ts",
  import.meta.url
).href;

/** 파일 작업 사이에 하는 일 하나와 그 인수. */
export type PlannedAction =
  | ["exec", program: string, ...args: string[]]
  | [(typeof plannedFileActions)[number], ...args: string[]];
/** 정한 파일 작업 하나의 앞이나 뒤에서 하는 단계. */
export type PlannedStep = {
  on: readonly FileOperation[];
  when: "before" | "after";
  /** 작업이 받은 경로가 이것일 때만 센다. 없으면 모두 센다. */
  name?: string;
  /** 작업이 받은 경로가 이 정규식에 맞을 때만 센다. */
  matching?: string;
  /** 센 것 가운데 몇 번째에 하는지(1부터). 없으면 처음이다. */
  nth?: number;
  /** 한 번이 아니라 센 것마다 한다. */
  every?: true;
  actions?: readonly PlannedAction[];
  /** 그 작업을 이 오류 코드로 실패시킨다. */
  fails?: string;
};

/** `--import`에 줄 module의 주소. 단계(`PlannedStep`)의 목록은 그 프로그램의 환경 `PLAN`에 JSON으로 넘긴다. */
export const plannedStepsPreload = new URL(
  "./swap-race-run/planned.ts",
  import.meta.url
).href;

type SwapRaceDetail =
  | { code: "NO_RECORD"; round: number }
  | {
      code: "STEP_FAILED";
      round: number;
      step: "swap" | "restore";
      completed: number;
      reason: string | undefined;
    }
  | { code: "NEVER_SWAPPED"; rounds: number };

function swapRaceMessage(detail: SwapRaceDetail) {
  switch (detail.code) {
    case "NO_RECORD":
      return `race round ${detail.round} left no readable record of its swap`;
    case "STEP_FAILED":
      return `race round ${detail.round} could not ${detail.step} after ${detail.completed} file operation(s): ${detail.reason}`;
    case "NEVER_SWAPPED":
      return `none of the ${detail.rounds} race round(s) swapped anything`;
  }
}
export class SwapRaceFailure extends Error {
  override readonly name = "SwapRaceFailure";
  readonly code: SwapRaceDetail["code"];
  readonly detail: SwapRaceDetail;
  constructor(detail: SwapRaceDetail, options?: ErrorOptions) {
    super(swapRaceMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * Windows는 다른 프로그램이 쥔 폴더·파일을 옮기지 못하게 한다. 바꿔치기의 첫 작업이 그렇게 거절되면 그 순간에는 이 경쟁이 일어날 수 없다.
 * 되돌리기의 첫 작업이 거절되면 바꾼 자리가 끝까지 남는다: 바꿔치기는 일어났고 제품에 더 불리한 장면이라 회차로 받는다.
 */
function heldOnWindows(code: string | undefined) {
  switch (code) {
    case "EACCES":
    case "EBUSY":
    case "EPERM":
      return true;
    default:
      return false;
  }
}

/** 회차마다 바꿔치기가 어떻게 끝났는지 읽는다. 실패한 바꿔치기, 기록 없는 회차, 한 번도 바꿔치지 못한 묶음은 던진다. */
export async function swapRaceRounds(
  records: readonly string[],
  platform: NodeJS.Platform = process.platform
): Promise<SwapRaceRecord[]> {
  const rounds: SwapRaceRecord[] = [];
  await attemptAll(
    records.map((file, round) => async () => {
      try {
        rounds[round] = readJson(
          await readFile(file, "utf8"),
          isRaceRecord,
          file
        );
      } catch (cause) {
        throw new SwapRaceFailure({ code: "NO_RECORD", round }, { cause });
      }
      for (const step of ["swap", "restore"] as const) {
        const ended = rounds[round][step];
        if (ended.state !== "failed") continue;
        // 첫 작업 뒤의 실패는 자리가 비거나 반만 바뀐 장면이라 어느 OS에서도 계획한 경쟁이 아니다.
        if (
          platform === "win32" &&
          ended.completed === 0 &&
          heldOnWindows(ended.code)
        )
          continue;
        throw new SwapRaceFailure(
          {
            code: "STEP_FAILED",
            round,
            step,
            completed: ended.completed,
            reason: ended.code ?? ended.message,
          },
          { cause: ended }
        );
      }
    }),
    "race rounds did not run as planned"
  );
  if (!rounds.some(({ swap }) => swap.state === "done"))
    throw new SwapRaceFailure({
      code: "NEVER_SWAPPED",
      rounds: rounds.length,
    });
  return rounds;
}
