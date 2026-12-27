// 생명선 감시의 날 도착: 정리 안의 기다림은 본문의 관찰이 아니라 정리 기한으로 재므로, 감시를 만든 곳이 날 도착을 여기 두고
// 정리 도움(`lifelineHolder`·`lifelineClosed`)만 읽는다. 패키지 exports에 넣지 않는다.
import { TestResourceMisuse } from "./resource-owner-failure-support.ts";

/** 이름이 연결하기까지, 그 프로그램이 끝나기까지(연결이 온 적이 없으면 그것부터), 그 프로그램에 끝내라고 말하기. */
export type LifelineArrivals = {
  connected: (name: string) => Promise<void>;
  closed: (name: string) => Promise<void>;
  stop: (name: string) => void;
};

const arrivals = new WeakMap<object, LifelineArrivals>();

/** 감시로 돌려주는 그 객체를 등록한다: 펼친 사본이나 옮겨 담은 객체는 등록되지 않은 감시다. */
export function registerArrivals<W extends object>(
  watch: W,
  arrived: LifelineArrivals
): W {
  arrivals.set(watch, arrived);
  return watch;
}

/** 등록된 감시의 날 도착. 등록되지 않은 감시는 `name`의 끝을 확인할 길이 없어 거절한다. */
export function arrivalsFor(watch: object, name: string): LifelineArrivals {
  const arrived = arrivals.get(watch);
  if (!arrived) throw new TestResourceMisuse({ code: "HOLDER_MISMATCH", name });
  return arrived;
}
