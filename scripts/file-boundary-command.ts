import { attemptEach } from "@babojubot/contracts";
import type { LaunchedTree, StartFailure, TreeExit } from "@babojubot/process";

/** 볼륨 하나를 도는 server 파일 시험 명령의 pnpm 인수. `file-boundary-run.mjs`가 띄우고 CI 시한 판정이 그 스위트를 읽는다. */
export const volumeTestArgs = [
  "--filter",
  "@babojubot/server",
  "exec",
  "vitest",
  "run",
  "--config",
  "vitest.files.config.ts",
] as const;

/** 볼륨 시험 나무가 시작하지 못함. `failure`가 어느 단계에서 왜 못 띄웠는지 가린다. */
export class VolumeNotStarted extends Error {
  readonly failure: StartFailure;
  constructor(reason: string, failure: StartFailure, cause: unknown) {
    super(reason, { cause });
    this.name = "VolumeNotStarted";
    this.failure = failure;
  }
}

/** 볼륨 실행 하나의 끝. `failures`는 받은 실패 그대로다(cause·묶인 실패를 잃지 않게). */
export type VolumeRunEnd = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  failures: unknown[];
};

/**
 * 시작·끝 결과를 먼저 받고, 남은 자손 끄기는 어느 길에서나 부른다. 끄기의 실패는 앞 결과를 덮지 않고 함께 적는다.
 * 성공은 `failures`가 비고 `exitCode`가 0일 때뿐이다. 신호로 끝났으면 `exitCode`가 null이라 성공이 아니다.
 */
export async function volumeRunEnd(
  tree: Pick<LaunchedTree, "started" | "exited" | "stop">
): Promise<VolumeRunEnd> {
  let exit: TreeExit = { code: null, signal: null };
  const failures = await attemptEach([
    async () => {
      const start = await tree.started;
      exit = await tree.exited;
      if (start.kind === "failed")
        throw new VolumeNotStarted(start.reason, start.failure, start.error);
    },
    () => tree.stop(),
  ]);
  return { exitCode: exit.code, signal: exit.signal, failures };
}
