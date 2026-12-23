import { attemptEach } from "@babojubot/contracts";
import type { LaunchedTree, TreeExit } from "@babojubot/process";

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

/** 볼륨 실행 하나의 끝. */
export type VolumeRunEnd = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  failures: string[];
};

/**
 * 시작·끝 결과를 먼저 받고, 남은 자손 끄기는 어느 길에서나 부른다. 끄기의 실패는 앞 결과를 덮지 않고 함께 적는다.
 * 성공은 `failures`가 비고 `exitCode`가 0일 때뿐이다. 신호로 끝났으면 그 신호도 실패로 적는다.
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
        throw new Error(start.reason, { cause: start.error });
    },
    () => tree.stop(),
  ]);
  return {
    exitCode: exit.code,
    signal: exit.signal,
    failures: [
      ...failures.map(String),
      ...(exit.signal === null ? [] : [`tests ended by ${exit.signal}`]),
    ],
  };
}
