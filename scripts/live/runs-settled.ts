import { listAgentsWithPendingWakes, type Database } from "@babojubot/db";
import type { ServerWork } from "@babojubot/server";
import { LiveCheckFailure } from "./live-check-failure.ts";

/**
 * 서버가 깨운 실행이 모두 끝날 때까지 기다린다. 대신 깨우지 않는다: 깨우기가 남았으면 서버가 처리하지 못한 것이라 실패한다.
 * 실행과, 깨우기를 저장한 뒤 촉진하는 일을 기다린다. 열린 응답은 새 실행을 시작하지 않으므로 기다리지 않는다.
 */
export async function runsSettled(
  work: ServerWork,
  db: Database
): Promise<void> {
  await work.idle(
    ({ kind }) =>
      kind === "agent" ||
      kind === "wake_lookup" ||
      kind === "run_activity" ||
      kind === "request" ||
      kind === "periodic_check" ||
      kind === "compaction"
  );
  const agentIds = await listAgentsWithPendingWakes(db);
  if (agentIds.length > 0)
    throw new LiveCheckFailure({ code: "WAKES_LEFT", agents: agentIds.length });
}
