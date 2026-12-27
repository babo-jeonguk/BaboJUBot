// 이 저장소에서 `AsyncLocalStorage`를 쓰는 곳은 여기 하나다. 결함은 그 시험만의 경로로 고를 수 없을 때만 이것으로 고른다.
// `AsyncLocalStorage`는 그 호출이 일으킨 비동기 일에 같은 값을 이어 주므로 앞 시험의 늦은 일은 이 시험의 값에 걸리지 않는다.
import { AsyncLocalStorage } from "node:async_hooks";
import type { StagedRelease } from "./acquire-types-support.ts";
import type { TieredOwner } from "./tiered-owner-support.ts";

export type TieredArmingOwner = Pick<TieredOwner, "atClose" | "acquire">;

/** 대역은 불린 순간(첫 await 전) `current()`로 그 호출의 무장을 잡는다. 문맥은 호출이 남긴 늦은 일에도 이어지므로 무장의 끝은 그 시험의 소유자가 정한다. */
export function callArming<A extends object>() {
  type Slot = { arming: A; ended: boolean; owner: TieredArmingOwner };
  const calls = new AsyncLocalStorage<Slot>();
  return {
    run<T>(arming: A, call: () => T, owner: TieredArmingOwner): T {
      const slot: Slot = { arming, ended: false, owner };
      owner.atClose(() => {
        slot.ended = true;
      });
      return calls.run(slot, call);
    },
    current(): A | undefined {
      const slot = calls.getStore();
      return slot && !slot.ended ? slot.arming : undefined;
    },
    /**
     * 감싼 호출이 아니면 `start`를 부르지 않고 `undefined`를 돌려준다(대역은 진짜 함수를 부른다). 무장이 끝났으면 던진다.
     * 대역이 제품에 돌려줄 값이라, 획득의 표가 아니라 시작이 돌려준 것을 그대로 준다.
     */
    acquire<R>(
      start: (arming: A) => R,
      release: StagedRelease<Awaited<R>>,
      what?: string
    ): R | undefined {
      const slot = calls.getStore();
      if (!slot) return undefined;
      if (slot.ended) throw new CallArmingEnded();
      const started: { value?: R } = {};
      slot.owner.acquire(
        () => (started.value = start(slot.arming)),
        release,
        what
      );
      return started.value;
    },
  };
}

/** 귀속은 끝이 없다: 실행 시도가 돌아온 뒤에 그 일이 띄운 것도 그 실행 시도의 늦은 띄우기로 센다. */
export function callAttribution<O extends object>() {
  const calls = new AsyncLocalStorage<O>();
  return {
    run<T>(owner: O, work: () => T): T {
      return calls.run(owner, work);
    },
    current(): O | undefined {
      return calls.getStore();
    },
  };
}

/** 끝난 호출 무장 안에서 획득을 시작했다. */
export class CallArmingEnded extends Error {
  override readonly name = "CallArmingEnded";
  constructor() {
    super("an acquisition started in a call arming that already ended");
  }
}
