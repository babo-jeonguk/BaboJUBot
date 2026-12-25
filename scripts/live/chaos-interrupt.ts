import { StoppedBySignal } from "../stopped-by-signal.ts";

export function installUserInterrupt(stop: AbortController) {
  process.on("SIGINT", () => {
    if (stop.signal.aborted) {
      // 비상 종료: 출력이 다 닿기를 기다리지 않는다(afterOutput을 쓰지 않는다). 사용자가 바로 끝내라고 했고, 표준 출력을 아무도
      // 읽지 않으면 출력은 영영 닿지 않아 기다리면 끝날 길이 없다. 정상 종료와 사용법 오류는 출력을 다 보낸 뒤 끝낸다.
      process.exit(130);
    }
    console.error(
      "Stopping: cancelling runs and cleaning up. Press Ctrl-C again to quit now."
    );
    stop.abort(new StoppedBySignal("SIGINT"));
  });
}
