import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { failureCode } from "@babojubot/contracts";
import { realClock } from "@babojubot/process";
import {
  createOpenCodeProvider,
  processRecordPids,
  recoverProviderProcesses,
} from "@babojubot/runtime";
import { LaunchRefused, limits, parseLaunch } from "./live/chaos-budget.mjs";
import { exitCodeOf, runChaos, writeEvidence } from "./live/chaos-run.mjs";
import { removeEndedFolder, scrubEnvironment } from "./live/chaos-server.mjs";
import { scenes } from "./live/chaos-scenes.mjs";
import { afterOutput } from "./exit-after-output.ts";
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

/**
 * `runProbe`가 끝을 확인하지 못하면 `check_failed`라 그 밖의 이유는 끝남이다. `check_failed`(끝난 실패도 접힘)와 OpenCode가 내지 않는 이유는 확인 못 함이다.
 * @param {import("@babojubot/contracts").ProviderReadinessCheck} readiness
 * @returns {{ probe: "ended" | "unconfirmed", free: boolean }}
 */
function readinessOf(readiness) {
  const reason = readiness.reason;
  switch (reason) {
    case null:
      return { probe: "ended", free: true };
    case "credentials_unverified":
    case "program_missing":
      return { probe: "ended", free: false };
    case "check_failed":
    case "check_timeout":
    case "not_checked":
    case "product_login_missing":
    case "credentials_invalid":
    case "isolation_unavailable":
    case "isolation_unsafe":
    case "credential_relay_unverified":
    case "credential_relay_failed":
      return { probe: "unconfirmed", free: false };
    default: {
      /** @type {never} */
      const unknown = reason;
      throw new Error(`unknown readiness reason ${String(unknown)}`);
    }
  }
}

const checkInMs = 60_000;

/**
 * 서버의 끝은 제품 복구 뒤 남은 복구 기록이 없는 것으로 본다(제품은 트리가 멈춘 것을 확인했을 때만 기록을 지운다).
 * 제품이 기록을 저장하지 못한 길과, 트리는 멈췄지만 출력을 쥔 자손이 남은 길은 이 판정이 보지 못한다.
 */
async function checkIn(home) {
  const connection = createOpenCodeProvider({ dataDir: home });
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(checkInMs)]);
  const readiness = await connection.adapter.checkReadiness(signal);
  await recoverProviderProcesses(home);
  return {
    readiness,
    ...readinessOf(readiness),
    recordsLeft: processRecordPids(home).length,
  };
}

async function preflight() {
  const home = await mkdtemp(path.join(tmpdir(), "babojubot-chaos-preflight-"));
  let checked;
  try {
    checked = await checkIn(home);
  } catch (error) {
    console.error(
      `[chaos] the preflight failed (${failureCode(error)}); kept ${home}`
    );
    throw error;
  }
  const { readiness } = checked;
  const problems = [];
  if (!checked.free)
    problems.push(
      `무료 모델을 확인하지 못함(${readiness.status}, ${readiness.reason})`
    );
  if (checked.probe !== "ended" || checked.recordsLeft !== 0) {
    console.error(
      `[chaos] the preflight could not confirm that the programs it started ended (readiness ${readiness.status}/${readiness.reason}, process records left ${checked.recordsLeft}); kept ${home}`
    );
    problems.push(
      `확인이 띄운 프로그램의 끝을 확인하지 못함, 임시 홈을 남김(${home})`
    );
  } else {
    // 지우기를 확인하지 못하면 확인 결과를 버리지 않고 문제로 더한다(증거 파일에 남는다). 남긴 것이 아니다: 지우기는 그 뒤에도 돌 수 있다.
    const removal = await removeEndedFolder(home).reported;
    if (removal.end === "unconfirmed")
      problems.push(
        `임시 홈 지우기를 확인하지 못함(${failureCode(removal.failure)}): ${home}`
      );
  }
  return problems.length > 0
    ? { problem: problems.join("; ") }
    : { readiness: readiness.status };
}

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
const checked = await preflight();
let summary, secrets;
if (checked.problem) {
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
