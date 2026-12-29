import type { Workspaces } from "./workspace.ts";
import type { RunRequest } from "@babojubot/contracts";
import { invariantBroken } from "@babojubot/contracts";
import { sessionIn, type Placement } from "./isolation.ts";
import { loadRunContext, type ClaimedRun, type Database } from "@babojubot/db";

/** 실행 시도가 사라졌으면 throw한다. */
export type RunRequestAssembler = (
  claimed: ClaimedRun,
  token: string,
  progress?: (text: string) => void
) => Promise<RunRequest>;

/** 도구 주소와 실행 환경은 부를 때 정한다. workspace는 조직·자기·동료 폴더를 준비한 뒤 넘긴다. */
export function createRunRequestAssembler({
  db,
  place,
  workspaces,
}: {
  db: Database;
  place: (provider: string, waiting?: () => void) => Promise<Placement>;
  workspaces: Workspaces;
}): RunRequestAssembler {
  return async ({ run, wakeReasons, instructions }, token, progress) => {
    const loaded = await loadRunContext(db, run.id);
    if (!loaded) invariantBroken(`run ${run.id} disappeared`);
    const placement = await place(run.provider, () =>
      progress?.("격리 실행 환경이 안전한지 확인하고 있습니다.")
    );
    const previousSession = sessionIn(placement.execution, run.sessionBefore);
    if (run.sessionBefore && !previousSession)
      progress?.(
        "실행 환경이 달라 새 프로그램 세션으로 시작합니다. 이전 연구 기록과 작업 파일은 그대로입니다."
      );
    return {
      identity: loaded.identity,
      access: { toolsBaseUrl: placement.toolsBaseUrl, token },
      wakeReasons,
      context: loaded.context,
      instructionsBundleVersion: run.instructionsBundleVersion,
      instructions,
      workspace: await workspaces.forRun(run.organizationId, run.agentId),
      model: run.model,
      previousSession,
      execution: placement.execution,
    };
  };
}
