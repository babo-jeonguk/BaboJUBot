// 사전 확인의 자식 프로그램: `node chaos-readiness.ts <임시 홈> <시한(ms)>`. 실제 OpenCode의 준비를 확인해 표준 출력에 JSON 한 줄로 답한다.
import { invariantBroken } from "@babojubot/contracts";
import {
  createOpenCodeProvider,
  prepareRunSupervisor,
} from "@babojubot/runtime";
import { realClock } from "@babojubot/process";
import { afterOutput } from "@babojubot/process/after-output";

const [home, limitMs] = process.argv.slice(2);
if (home === undefined || limitMs === undefined)
  invariantBroken("usage: chaos-readiness <home> <limit in ms>");
await prepareRunSupervisor(realClock);
const readiness = await createOpenCodeProvider({
  dataDir: home,
  clock: realClock,
}).adapter.checkReadiness(AbortSignal.timeout(Number(limitMs)));
console.log(JSON.stringify(readiness));
process.exit(await afterOutput(0));
