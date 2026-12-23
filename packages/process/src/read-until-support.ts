import { realClock } from "./clock.ts";
import { pollFor } from "./script-wait.ts";
import { stageTierMs } from "./test-tiers.ts";
import type { TieredOwner } from "./tiered-owner-support.ts";

/**
 * 사건으로 알리지 않는 상태를 `read`로 되풀이해 읽어 `settled`인 값이 나오면 돌려준다(`stage` 단계 하나). 아직 아닌 값만 다시 읽고,
 * 읽기의 실패는 다시 읽지 않고 그 원인으로 바로 끝난다.
 */
export function readUntil<T>(
  owner: Pick<TieredOwner, "step">,
  stage: Parameters<TieredOwner["step"]>[0],
  read: () => Promise<T>,
  settled: (value: T) => boolean
) {
  const reading = async (signal: AbortSignal): Promise<{ value: T }> =>
    pollFor(
      async () => {
        const value = await read();
        return settled(value) ? { value } : undefined;
      },
      { timers: realClock, intervalMs: 50, signal }
    );
  return owner
    .step(stage, reading, { cancel: { endMs: stageTierMs.step } })
    .then(({ value }) => value);
}
