import type { ServerWork, WorkName } from "@babojubot/server";
import { LiveCheckFailure } from "./live-check-failure.ts";

/** 실행과, 깨우기를 저장한 뒤 촉진하는 일. 열린 응답은 새 실행을 시작하지 않는다. */
const mayRun = ({ kind }: WorkName) =>
  kind === "agent" ||
  kind === "wake_lookup" ||
  kind === "run_activity" ||
  kind === "request" ||
  kind === "periodic_check" ||
  kind === "compaction";

/**
 * 서버가 깨운 실행이 모두 끝날 때까지 기다린다. 대신 깨우지 않는다: 아무 일도 돌지 않는데 깨우기가 남았으면 서버가 처리하지 못한
 * 것이라 실패한다. 읽는 사이 시작한 일이 돌고 있으면 처음부터 다시 본다.
 */
export async function runsSettled(
  work: ServerWork,
  agentsWithPendingWakes: () => Promise<readonly string[]>
): Promise<void> {
  for (;;) {
    await work.idle(mayRun);
    const agentIds = await agentsWithPendingWakes();
    if (work.pending().some(mayRun)) continue;
    if (agentIds.length === 0) return;
    throw new LiveCheckFailure({ code: "WAKES_LEFT", agents: agentIds.length });
  }
}
