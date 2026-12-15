import type { AcquiredWithin, Acquiring } from "./acquire-types.ts";
import { TestResourceMisuse } from "./resource-owner-failure.ts";
import type { TieredOwner } from "./tiered-owner-support.ts";

type FailingWithin = <T>(
  acquired: Acquiring<T>,
  ms: number,
  failure: string,
  expired?: () => Error
) => Promise<T>;
/** 끝을 `startMs` 안에 확인할 획득을 본문이 `ms` 동안 기다릴 수 없으면 그 거절이다. */
type RefusedBeforeStart = (
  ms: number,
  failure: string,
  acquisition: string,
  startMs: number
) => Promise<never> | undefined;
/** 띄우기 전 판정: 소유자의 기본 끝 확인 시한과 그것으로 거절을 정하는 함수. */
type StartJudgement = { defaultStartMs: number; refused: RefusedBeforeStart };
/** 소유자의 출처. 옛 소유자만 시한에 낼 실패를 받는 기다림을 둔다. */
type Seam =
  | { origin: "untiered"; failing: FailingWithin; beforeStart: StartJudgement }
  | { origin: "tiered" };
const seams = new WeakMap<object, Seam>();

/** 소유자의 `within`을 시한에 낼 실패를 받는 기다림(`failing`)으로 만든다. 그 기다림은 여기서 만든 `within`으로만 찾을 수 있다. */
export function ownerWithin(
  failing: FailingWithin,
  beforeStart: StartJudgement
) {
  function within<T>(
    acquired: Acquiring<T>,
    ms: number,
    failure: string
  ): Promise<T> {
    return failing(acquired, ms, failure);
  }
  seams.set(within, { origin: "untiered", failing, beforeStart });
  return within;
}

/** 패키지 안 seam: 티어 소유자가 자기 `within`을 등록한다. 펼친 사본도 같은 함수를 가지므로 같은 출처다. */
export function tieredWithin<W extends object>(within: W): W {
  seams.set(within, { origin: "tiered" });
  return within;
}

/** 두 얼굴을 받는 도움이 갈래를 정하는 한 곳. 소유자를 만든 곳이 등록하지 않은 `within`(손으로 만든 소유자)은 거절한다. */
export function ownerOrigin(owner: object): Seam["origin"] {
  const seam =
    "within" in owner && typeof owner.within === "function"
      ? seams.get(owner.within)
      : undefined;
  if (!seam) throw new TestResourceMisuse({ code: "NOT_OWNER" });
  return seam.origin;
}

/**
 * 두 얼굴을 받는 도움의 인수 묶음에서 티어 쪽을 고른다. overload가 소유자의 얼굴과 나머지 인수를 짝으로 묶으므로 소유자의 출처가 묶음
 * 전체를 가른다.
 */
export const isTieredCall = <A extends readonly [object, ...unknown[]]>(
  args: A
): args is Extract<
  A,
  readonly [{ within: TieredOwner["within"] }, ...unknown[]]
> => ownerOrigin(args[0]) === "tiered";

const untieredSeam = (owner: { within: AcquiredWithin }) => {
  const seam = seams.get(owner.within);
  return seam?.origin === "untiered" ? seam : undefined;
};

const notOwner = () =>
  Promise.reject(new TestResourceMisuse({ code: "NOT_OWNER" }));

/** 패키지 안 seam: 소유자의 상한 있는 기다림이 시한에 낼 실패를 부른 도움이 만든다. 패키지 exports에 넣지 않는다. */
export function ownerWithinFailing<T>(
  owner: { within: AcquiredWithin },
  acquired: Acquiring<T>,
  ms: number,
  failure: string,
  expired: () => Error
): Promise<T> {
  const seam = untieredSeam(owner);
  if (!seam) return notOwner();
  return seam.failing(acquired, ms, failure, expired);
}

/**
 * `ownerWithinFailing`과 같되, 끝 확인 시한(`startMs`, 없으면 소유자의 기본값)으로 얻을 획득을 기다릴 수 없으면 `start`를 부르지 않고 거절한다.
 * 판정한 그 시한을 `start`에 넘긴다: 획득은 그 값을 `startMs`로 쓴다. 띄운 뒤에 거절하면 정리가 짧은 시한 안에 실제 프로그램의 끝을 확인해야 한다.
 */
export function ownerStartWithin<T>(
  owner: { within: AcquiredWithin },
  start: (startMs: number) => Acquiring<T>,
  wait: {
    acquisition: string;
    startMs?: number;
    ms: number;
    failure: string;
    expired: () => Error;
  }
): Promise<T> {
  const seam = untieredSeam(owner);
  if (!seam) return notOwner();
  const { acquisition, ms, failure, expired } = wait;
  const startMs = wait.startMs ?? seam.beforeStart.defaultStartMs;
  return (
    seam.beforeStart.refused(ms, failure, acquisition, startMs) ??
    seam.failing(start(startMs), ms, failure, expired)
  );
}
