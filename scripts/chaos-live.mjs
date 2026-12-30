import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { prepareSupervisor, realClock, runTree } from "@babojubot/process";
import { LaunchRefused, limits, parseLaunch } from "./live/chaos-budget.mjs";
import { exitCodeOf, runChaos, writeEvidence } from "./live/chaos-run.mjs";
import { preflight, readinessProgram } from "./live/chaos-preflight.ts";
import { scrubEnvironment } from "./live/chaos-server.mjs";
import { scenes } from "./live/chaos-scenes.mjs";
import { afterOutput } from "@babojubot/process/after-output";
import { installUserInterrupt } from "./live/chaos-interrupt.ts";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const usage = `Usage: node scripts/chaos-live.mjs --allow-live [--scenes=a,d,e,f,b,c,g]

Runs real OpenCode chaos scenes. Needs explicit permission to use model quota and is refused in CI.
  BABOJUBOT_CHAOS_MAX_LIVE_RUNS  live run budget, 1-${limits.maxLiveRuns} (default ${limits.maxLiveRuns})
  Models: the product's free-model choice only (a run starts only while a free model is confirmed)`;

let launch;
try {
  launch = parseLaunch(
    process.argv.slice(2),
    process.env,
    scenes.map((s) => s.id)
  );
} catch (error) {
  if (!(error instanceof LaunchRefused)) throw error;
  console.error(error.message);
  console.error(usage);
  process.exit(await afterOutput(2));
}

// 실제 호출 전 확인과 서버가 개인 설정·자격 증명(PASS_ENV 등)을 읽지 않게 한다.
scrubEnvironment(process.env);

const stop = new AbortController();
installUserInterrupt(stop);

const evidenceDir = path.join(
  repoRoot,
  ".scratch/chaos",
  new Date().toISOString().replace(/[:.]/g, "-")
);
console.log(
  JSON.stringify({
    plan: {
      connection: "opencode",
      model: "product-default-free",
      scenes: launch.scenes,
      maxLiveRuns: launch.maxLiveRuns,
      totalMinutes: limits.totalMs / 60_000,
    },
  })
);
const startedAt = realClock.now();
await prepareSupervisor({ clock: realClock });
const checked = await preflight({
  home: await mkdtemp(path.join(tmpdir(), "babojubot-chaos-preflight-")),
  signal: stop.signal,
  program: readinessProgram,
  run: runTree,
});
let summary, secrets;
if ("problem" in checked) {
  summary = {
    outcome: "incomplete",
    connection: "opencode",
    reason: checked.problem,
    liveRuns: 0,
    scenes: scenes.map((s) => ({
      id: s.id,
      title: s.title,
      optional: !!s.optional,
      outcome: "not_run",
      code: "PREFLIGHT_UNREADY",
      what: null,
      reason: checked.problem,
      checks: [],
    })),
  };
  secrets = new Set();
} else
  ({ summary, secrets } = await runChaos({
    launch,
    connection: "opencode",
    scenes,
    signal: stop.signal,
    timers: realClock,
    startedAt,
    log: (line) => console.log(line),
  }));
if (stop.signal.aborted) summary = { ...summary, interrupted: true };
const { file, evidence } = await writeEvidence(evidenceDir, summary, secrets);
for (const scene of evidence.scenes)
  console.log(
    `${scene.id} ${scene.title}: ${scene.outcome}${scene.reason ? ` (${scene.reason})` : ""}`
  );
console.log(
  JSON.stringify({
    outcome: evidence.outcome,
    liveRuns: evidence.liveRuns,
    evidence: path.relative(repoRoot, file),
  })
);
process.exit(
  await afterOutput(stop.signal.aborted ? 130 : exitCodeOf(evidence.outcome))
);
