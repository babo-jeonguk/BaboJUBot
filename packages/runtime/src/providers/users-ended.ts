import type { RelayGrant } from "./credential-relay.ts";
import type { OpenRelay } from "./relay.ts";

// 패키지 안에서만 읽는다. 공개 입구로 내보내면 내부 신호가 공개 결과·형에 섞인다.
const grants = new WeakMap<RelayGrant, Promise<void>>();
const relays = new WeakMap<OpenRelay, Promise<RelayEnd>>();

/** `unknown`이면 끝을 알 수 없는 일이 남았을 수 있어, 그 중계를 쓴 쪽은 끝남을 앞당기지 않는다. */
export type RelayEnd = "drained" | "unknown";

export function recordGrantDrained(grant: RelayGrant, drained: Promise<void>) {
  grants.set(grant, drained);
}

export function recordRelayDrained(relay: OpenRelay, end: Promise<RelayEnd>) {
  relays.set(relay, end);
}

/** 거둔 권한으로 시작된 요청의 일(원본 읽기·상류 답 넘기기)이 다 끝난 때. 거두기 전에는 끝나지 않는다. */
export function grantDrained(grant: RelayGrant): Promise<void> {
  const drained = grants.get(grant);
  if (!drained) throw new TypeError("not a grant issued by a credential relay");
  return drained;
}

/** 닫기가 끝난 뒤, 중계가 시작한 조회와 도구 요청의 일까지 끝난 때. 닫기 전에는 끝나지 않는다. */
export function relayDrained(relay: OpenRelay): Promise<RelayEnd> {
  const end = relays.get(relay);
  if (!end) throw new TypeError("not a relay opened by a relay hub");
  return end;
}
