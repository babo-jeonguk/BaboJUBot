// 제품 진입점(run-worker.ts)에는 시계를 바꾸는 길을 두지 않아, 이 runner가 같은 `runWorker`를 시험이 IPC로 옮기는 시계로 돌린다
// (apps/server/test/clock-server.ts와 같은 방식).
import { FakeFault } from "@babojubot/process/fake-end";
import { manualClock } from "@babojubot/process/test-support";
import { runWorker } from "../run-worker.ts";

const clock = manualClock();
if (!process.send)
  throw new FakeFault({ code: "SETTING_MISSING", setting: "an IPC channel" });
process.on("message", (message: unknown) => {
  const ms =
    typeof message === "object" && message !== null && "advance" in message
      ? message.advance
      : undefined;
  if (typeof ms !== "number")
    throw new FakeFault({
      code: "UNEXPECTED_REQUEST",
      request: `the message ${JSON.stringify(message)}`,
    });
  clock.advance(ms);
});
await runWorker(process.argv.slice(2), clock);
