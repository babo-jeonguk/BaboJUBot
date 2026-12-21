import type { Acquiring } from "./acquire-types.ts";
import type { TieredOwner } from "./tiered-owner-support.ts";

/** 쓰는 쪽의 끝(`usersMs`)과 호출 전체의 끝(`endMs`)의 상한. 둘 다 정리가 멈춤 신호를 보낸 때부터 잰다. */
export type StagedLimits = { cap?: number; endMs: number; usersMs: number };

/**
 * 도움 파일 seam: 멈출 수 있는 호출 하나를 맡기되, 그 호출이 설비를 더 쓰지 않게 된 때(`handOver`로 넘긴 제품의 신호)부터
 * 정리가 다른 것을 놓기 시작한다. 호출 전체의 끝은 그 놓기 곁에서 확인해 판정·폴더 전에 합친다. 시험 파일은 쓰지 않는다.
 */
export function stagedCall<R>(
  owner: TieredOwner,
  start: (
    signal: AbortSignal,
    handOver: (usersEnded: Promise<unknown>) => void
  ) => Promise<R>,
  what: string,
  limits: StagedLimits
): Acquiring<R> {
  return owner.acquire(
    (signal: AbortSignal) => start(signal, () => {}),
    "ends by itself",
    what,
    { cap: limits.cap, cancel: { endMs: limits.endMs } }
  );
}
