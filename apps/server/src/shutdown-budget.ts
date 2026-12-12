import { emergencyStopMs } from "@babojubot/db";

export const defaultShutdownDeadlineMs = 30_000;

/**
 * 시한은 프로세스가 끝나는 시각까지다. 비상 정지 몫은 내장 DB일 때만 두며 최대 `emergencyStopMs`, 시한의 절반 이하다.
 * 0이면 비상 정지를 보내지 않고 다음 시작이 남은 Postgres를 정리한다.
 */
export function shutdownBudget(deadlineMs: number, embedded: boolean) {
  const emergencyMs = embedded
    ? Math.min(emergencyStopMs, Math.floor(deadlineMs / 2))
    : 0;
  return { cleanupMs: deadlineMs - emergencyMs, emergencyMs };
}
