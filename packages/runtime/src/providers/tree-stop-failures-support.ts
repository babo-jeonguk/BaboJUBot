import { TreeStopFailure } from "@babojubot/process";

/** 우리 것으로 확인된 프로그램이 그 수만큼 남은 끄기의 실패. */
export const programsLeft = (group: number, outside: number) =>
  new TreeStopFailure("TREE_LEFT", "programs were left", {
    leftReason: "TREE_NOT_ENDED",
    programs: { group, outside, listed: [] },
    unchecked: 1,
  });

/** 우리 것인지 확인하지 못한 프로그램 하나만 남은 끄기의 실패. */
export const uncheckedLeft = () =>
  new TreeStopFailure("TREE_LEFT", "one could not be checked", {
    leftReason: "UNCHECKED",
    unchecked: 1,
  });

export const supervisorSilent = () =>
  new TreeStopFailure("SUPERVISOR_NO_ANSWER", "the supervisor did not answer");
