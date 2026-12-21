import type { RelayGrant } from "./credential-relay.ts";

/** 패키지 안에서만 읽는다. 공개 입구로 내보내면 내부 신호가 공개 결과·형에 섞인다. */
const ends = new WeakMap<object, Promise<void>>();

export function recordUsersEnded(of: object, ended: Promise<void>): void {
  ends.set(of, ended);
}

/** 거둔 권한으로 시작된 요청의 일(원본 읽기·상류 답 넘기기)이 다 끝난 때. 거두기 전에는 끝나지 않는다. */
export function grantDrained(grant: RelayGrant): Promise<void> {
  const ended = ends.get(grant);
  if (!ended) throw new TypeError("not a grant issued by a credential relay");
  return ended;
}
