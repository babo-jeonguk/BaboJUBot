// 지켜보기의 앞·도중·뒤에 진단을 하나씩 남긴다. 부모 시험이 이 프로그램의 출력에서 가린 것만 빠졌는지 본다.
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { watchDiagnostics } from "../src/diagnostic-watch-support.ts";
import { tieredRoundsOn } from "../src/tiered-owner-support.ts";
import { realMonotonicClock } from "../src/within-support.ts";

const levels = ["info", "warn", "error"] as const;

const rounds = tieredRoundsOn(realMonotonicClock, "quick");
rounds.open();
for (const level of levels) diagnostic(level, "watch.before", "it is shown");
const watched = watchDiagnostics(rounds.owner, ...levels);
for (const level of levels) diagnostic(level, "watch.during", "it is hidden");
await rounds.finish("passed");
for (const level of levels) diagnostic(level, "watch.after", "it is shown");
console.log(`received ${watched.seen().length}`);
