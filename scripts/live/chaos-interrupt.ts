import { realClock } from "@babojubot/process";
import { afterOutput } from "@babojubot/process/after-output";
import { StoppedBySignal } from "../stopped-by-signal.ts";

/** 비상 종료: 사용자가 바로 끝내라고 했으므로 출력이 다 닿기를 끝까지 기다리지 않는다. */
const quit = async () =>
  process.exit(await afterOutput(130, { urgent: realClock }));

export function installUserInterrupt(stop: AbortController) {
  process.on("SIGINT", () => {
    if (stop.signal.aborted) return void quit();
    console.error(
      "Stopping: cancelling runs and cleaning up. Press Ctrl-C again to quit now."
    );
    stop.abort(new StoppedBySignal("SIGINT"));
  });
}
