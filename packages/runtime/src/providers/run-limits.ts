import { withinOn, type Clock } from "@babojubot/process";
import type { OpenRelay } from "./relay.ts";
import { RuntimeFailure } from "./runtime-failure.ts";

/** 중계 닫기는 이 컴퓨터의 소켓을 닫을 뿐이라 곧 끝난다. */
export const relayCloseLimitMs = 10_000;
/** 컨테이너가 역방향 연결을 내줄 때까지. 넘기면 그 연결만 닫는다. */
export const reverseConnectionLimitMs = 15_000;
/** 프로그램이 끝난 뒤 받은 프레임을 모두 처리하기까지. 넘기면 남은 프레임을 버린다. */
export const frameHandlingLimitMs = 10_000;

/** 닫기가 멈춰도 부른 쪽은 이 실패를 남기고 다음 정리로 간다. */
export const relayClosed = (
  relay: Pick<OpenRelay, "close">,
  timers: Pick<Clock, "setTimeout" | "clearTimeout">
) =>
  withinOn(
    timers,
    relay.close(),
    relayCloseLimitMs,
    () =>
      new RuntimeFailure(
        "RELAY_NOT_CLOSED",
        `the relay did not close within ${relayCloseLimitMs} ms`
      )
  );
