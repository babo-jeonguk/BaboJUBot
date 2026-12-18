import type { TreeLaunch } from "@babojubot/process";

export type PreparedLaunchSteps<T> = {
  prepare: () => Promise<unknown>;
  launch: (options: TreeLaunch) => T | Promise<T>;
};

/** 취소할 수 없는 준비 뒤 이미 멈췄으면 띄우지 않고 그 사유로 거절한다. 띄운 트리는 부른 쪽이 등록·정리한다. */
export async function launchAfterPrepare<T>(
  steps: PreparedLaunchSteps<T>,
  options: TreeLaunch,
  signal: AbortSignal
): Promise<T> {
  signal.throwIfAborted();
  await steps.prepare();
  signal.throwIfAborted();
  return steps.launch(options);
}
