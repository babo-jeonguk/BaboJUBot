// 장면이 모델에게 시키는 긴 명령: `node busy.mjs <초> [<port> <이름>]`. port와 이름을 주면 그 장면에 연결해 끝까지 쥐고, 장면이 물으면 답한다.
import { setTimeout as delay } from "node:timers/promises";
import { hold } from "@babojubot/process/lifeline-holder";
import { afterOutput } from "@babojubot/process/after-output";

const busyDefaultSeconds = 25;
const [seconds = busyDefaultSeconds, port, name] = process.argv.slice(2);
async function work() {
  await delay(Number(seconds) * 1000);
  console.log("done");
  process.exit(await afterOutput(0));
}
if (port === undefined) await work();
else hold(Number(port), name, work);
