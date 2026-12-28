import { createHash } from "node:crypto";
import {
  appendFileSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
  closeSync,
} from "node:fs";
import path from "node:path";
import {
  continueAfterFailure,
  failureCode,
  hasErrorCode,
  orIfMissing,
  orIfUnreadable,
} from "@babojubot/contracts";

/** @typedef {Readonly<{ maxLiveRuns: number, totalMs: number, sceneMs: number, serverReadyMs: number, cleanupMs: number, minSceneMs: number, longCommandSeconds: number, inputTokenAdvisory: number, sceneRuns: Readonly<Record<string, number> & { default: number }> }>} ChaosLimits */

/** @type {ChaosLimits} */
export const limits = Object.freeze({
  /** 자동 재실행·실패·서버 복구로 시작한 실행도 센다. */
  maxLiveRuns: 24,
  totalMs: 35 * 60_000,
  sceneMs: 480_000,
  serverReadyMs: 180_000,
  /** 전체 시간 안에 마지막 장면의 정리(서버 정지·DB 정지·홈 삭제)까지 끝내도록 남겨 두는 시간. */
  cleanupMs: 90_000,
  /** 남은 시간이 이보다 적으면 새 장면을 시작하지 않는다. */
  minSceneMs: 60_000,
  longCommandSeconds: 90,
  /** 입력 토큰 권고 기준. 넘어도 막지 않고 보고한다. */
  inputTokenAdvisory: 200_000,
  sceneRuns: Object.freeze({ d: 10, default: 4 }),
});

export const sceneRunCap = (sceneId) =>
  limits.sceneRuns[sceneId] ?? limits.sceneRuns.default;

const readyReuseMs = 60_000;

/**
 * @typedef {{ code: "LIVE_PERMISSION_REQUIRED" | "LIVE_IN_CI" | "RECORD_FORBIDDEN" | "NO_SCENES" } | BudgetRefusal
 *   | { code: "UNKNOWN_FLAG", flag: string } | { code: "UNKNOWN_SCENE", scene: string }
 *   | { code: "MODEL_OVERRIDE_FORBIDDEN", variable: string }} LaunchRefusal
 */

export class LaunchRefused extends Error {
  name = "LaunchRefused";
  /** @param {LaunchRefusal} detail @param {string} message */
  constructor(detail, message) {
    super(message);
    this.code = detail.code;
    this.detail = detail;
  }
}

export function inCi(env) {
  return ["CI", "GITHUB_ACTIONS", "BUILDKITE", "GITLAB_CI"].some((name) => {
    const value = env[name];
    return (
      value !== undefined && value !== "" && !/^(false|0)$/i.test(value.trim())
    );
  });
}

/** @typedef {{ code: "BUDGET_NOT_INTEGER", value: string } | { code: "BUDGET_OUT_OF_RANGE", value: number, min: number, max: number }} BudgetRefusal */

function readMaxLiveRuns(value) {
  if (value === undefined || value === "") return limits.maxLiveRuns;
  if (!/^\d+$/.test(value.trim()))
    throw new LaunchRefused(
      { code: "BUDGET_NOT_INTEGER", value },
      `BABOJUBOT_CHAOS_MAX_LIVE_RUNS must be a whole number from 1 to ${limits.maxLiveRuns}, got "${value}"`
    );
  const n = Number(value.trim());
  if (n < 1 || n > limits.maxLiveRuns)
    throw new LaunchRefused(
      {
        code: "BUDGET_OUT_OF_RANGE",
        value: n,
        min: 1,
        max: limits.maxLiveRuns,
      },
      `BABOJUBOT_CHAOS_MAX_LIVE_RUNS must be from 1 to ${limits.maxLiveRuns}, got ${n}`
    );
  return n;
}

export function parseLaunch(argv, env, knownScenes) {
  const flags = new Set(argv.filter((arg) => !arg.startsWith("--scenes=")));
  for (const flag of flags)
    if (flag !== "--allow-live")
      throw flag === "--record"
        ? new LaunchRefused(
            { code: "RECORD_FORBIDDEN" },
            "--record is not allowed: the chaos harness keeps metadata only"
          )
        : new LaunchRefused(
            { code: "UNKNOWN_FLAG", flag },
            `unknown argument ${flag}`
          );
  if (!flags.has("--allow-live"))
    throw new LaunchRefused(
      { code: "LIVE_PERMISSION_REQUIRED" },
      "Live model calls need --allow-live. They use subscription quota or cost."
    );
  if (inCi(env))
    throw new LaunchRefused(
      { code: "LIVE_IN_CI" },
      "Live model calls are refused in CI even with --allow-live."
    );
  const sceneArg = argv.find((arg) => arg.startsWith("--scenes="));
  const scenes = sceneArg
    ? sceneArg
        .slice("--scenes=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [...knownScenes];
  for (const id of scenes)
    if (!knownScenes.includes(id))
      throw new LaunchRefused(
        { code: "UNKNOWN_SCENE", scene: id },
        `unknown scene "${id}"`
      );
  if (!scenes.length)
    throw new LaunchRefused({ code: "NO_SCENES" }, "no scene selected");
  for (const name of ["BABOJUBOT_CHAOS_MODEL", "BABOJUBOT_CHAOS_ALT_MODEL"])
    if (env[name]?.trim())
      throw new LaunchRefused(
        { code: "MODEL_OVERRIDE_FORBIDDEN", variable: name },
        `${name} is not supported: the harness cannot confirm that a chosen model is free, so it uses the product's free-model choice only`
      );
  return {
    scenes: knownScenes.filter((id) => scenes.includes(id)),
    maxLiveRuns: readMaxLiveRuns(env.BABOJUBOT_CHAOS_MAX_LIVE_RUNS),
  };
}

/** 서버 프로세스는 장면마다 하나만 떠 한 프로세스가 쓴다. 비밀값·모델 원문·세션 내용은 남기지 않고 세션은 ID의 짧은 해시만 남긴다. */
export function createLedger(file) {
  return {
    file,
    append(entry) {
      appendFileSync(
        file,
        JSON.stringify({ at: Date.now(), ...entry }) + "\n",
        {
          mode: 0o600,
        }
      );
    },
    read() {
      // 아직 아무것도 적지 않았으면 기록이 없다.
      return orIfMissing(
        () => readFileSync(file, "utf8"),
        hasErrorCode("ENOENT"),
        ""
      )
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
  };
}

/** 예산 상태: 장면을 시작할 때 검사 쪽이 쓰고 서버 프로세스가 실행마다 읽는다. */
export function writeBudget(file, budget) {
  writeSecretFile(file, JSON.stringify(budget), { replace: true });
}

export function readBudget(file) {
  const text = orIfMissing(
    () => readFileSync(file, "utf8"),
    hasErrorCode("ENOENT"),
    null
  );
  return text === null ? null : orIfUnreadable(() => JSON.parse(text), null);
}

/** @returns {{ ok: true } | { ok: false, reason: string }} */
export function claimLiveRun(ledger, budget, { runId, connection, now }) {
  if (!budget) {
    ledger.append({ kind: "refused", scene: null, runId, reason: "no_budget" });
    return { ok: false, reason: "no_budget" };
  }
  const claims = ledger.read().filter((e) => e.kind === "claim");
  const sceneClaims = claims.filter((e) => e.scene === budget.scene).length;
  const reason =
    now >= budget.deadlineAt
      ? "time_limit"
      : claims.length >= budget.maxLiveRuns
        ? "run_limit"
        : sceneClaims >= budget.sceneMaxRuns
          ? "scene_run_limit"
          : null;
  if (reason) {
    ledger.append({ kind: "refused", scene: budget.scene, runId, reason });
    return { ok: false, reason };
  }
  ledger.append({ kind: "claim", scene: budget.scene, runId, connection });
  return { ok: true };
}

export function sessionFingerprint(session) {
  if (!session || typeof session !== "object") return null;
  const id = typeof session.id === "string" ? session.id : stableJson(session);
  return createHash("sha256").update(id).digest("hex").slice(0, 12);
}

const stableJson = (value) =>
  JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => a.localeCompare(b))
        )
      : v
  );

/** `replace`면 옆에 새로 쓴 뒤 이름을 바꿔, 다른 프로세스가 읽는 도중에도 이전 내용이나 새 내용만 보이게 한다. */
export function writeSecretFile(file, content, { replace = false } = {}) {
  if (!replace) return writeNewSecretFile(file, content);
  const next = `${file}.${process.pid}.next`;
  rmSync(next, { force: true });
  writeNewSecretFile(next, content);
  renameSync(next, file);
}

function writeNewSecretFile(file, content) {
  const fd = openSync(file, "wx", 0o600);
  try {
    writeSync(fd, content);
  } catch (error) {
    const report = (what) => (cleanupError) =>
      console.error(
        `[chaos] ${what} a half-written secret file failed (${failureCode(cleanupError)})`
      );
    continueAfterFailure(() => closeSync(fd), report("closing"));
    continueAfterFailure(
      () => rmSync(file, { force: true }),
      report("removing")
    );
    throw error;
  }
  closeSync(fd);
}

/** 확인이 실패했거나(없음) 준비를 모르면 시작하지 않는다. @param {import("@babojubot/contracts").ProviderReadinessCheck | undefined} check */
function isReady(check) {
  switch (check?.status) {
    case "ready":
      return true;
    case "unknown":
    case "not_ready":
    case undefined:
      return false;
  }
}

/** @param {string} reason @returns {import("@babojubot/contracts").RunResult} */
const refusal = (reason) => ({
  stopReason: "failed",
  error: `Chaos harness did not start the live run (${reason.replaceAll("_", " ")}).`,
  summary: null,
  usage: null,
  nextSession: null,
});

/**
 * 지침은 시험용 지침 하나로 바꾸지만 지침 bundle 버전은 그대로라 세션 재개 규칙은 제품 그대로다.
 * @param {import("@babojubot/contracts").ProviderConnection} connection
 * @returns {import("@babojubot/contracts").ProviderConnection}
 */
export function gateConnection(
  connection,
  { live, ledgerFile, budgetFile, tokenDir, controlFile, brief, wrote }
) {
  const file = createLedger(ledgerFile);
  /** 기록을 쓴 뒤 `wrote`로 알린다. 무엇을 썼는지는 싣지 않는다: 받은 쪽이 다시 읽는다. */
  const ledger = {
    ...file,
    append(entry) {
      file.append(entry);
      wrote();
    },
  };
  // 제어 파일이 아직 없으면 주입할 것이 없다. 깨진 제어 파일은 검사를 잘못 이끌므로 드러낸다.
  const control = () =>
    orIfMissing(
      () => JSON.parse(readFileSync(controlFile, "utf8")),
      hasErrorCode("ENOENT"),
      {}
    );
  const inner = connection.adapter;
  let readyUntil = 0;
  /** @type {import("@babojubot/contracts").RuntimeAdapter} */
  const adapter = {
    ...inner,
    async execute(request, ctl) {
      const runId = request.identity.runId;
      const budget = readBudget(budgetFile);
      if (live) {
        /** @type {import("@babojubot/contracts").ProviderReadinessCheck | undefined} */
        let ready = { status: "ready", reason: null };
        /** 준비 확인이 던진 실패의 code. 거절 기록에 남겨 실행 뒤에도 원인을 읽는다. */
        let readinessFailure = null;
        if (Date.now() >= readyUntil) {
          // 확인이 실패하면 그 원인을 남기고 준비되지 않은 것으로 본다. 아래에서 시작하지 않는다.
          ready = await continueAfterFailure(
            () => inner.checkReadiness(ctl.signal),
            (error) => {
              readinessFailure = failureCode(error);
              console.error(
                `[chaos] readiness check failed (${readinessFailure}); the live run is not started`
              );
            }
          );
          if (isReady(ready)) readyUntil = Date.now() + readyReuseMs;
        }
        if (ctl.signal.aborted) {
          ledger.append({
            kind: "cancelled_before_start",
            scene: budget?.scene ?? null,
            runId,
          });
          return {
            stopReason: "cancelled",
            error: null,
            summary: null,
            usage: null,
            nextSession: request.previousSession ?? null,
          };
        }
        // OpenCode의 준비됨은 무료 모델이 있다는 뜻이다. 모델을 정하지 않은 실행은 그 무료 모델을 고른다.
        if (!isReady(ready)) {
          ledger.append({
            kind: "refused",
            scene: budget?.scene ?? null,
            runId,
            reason: "no_free_model",
            readinessFailure,
          });
          return refusal("no_free_model");
        }
        const claim = claimLiveRun(ledger, budget, {
          runId,
          connection: connection.id,
          now: Date.now(),
        });
        if (!claim.ok) return refusal(claim.reason);
      } else {
        ledger.append({
          kind: "fake_run",
          scene: budget?.scene ?? null,
          runId,
          connection: connection.id,
        });
      }
      // 실패할 수 있는 준비(제어 파일 읽기, 입력 조립)는 토큰을 쓰기 전에 끝낸다. 토큰을 쓴 바로 다음부터 정리가 지킨다.
      const settings = control();
      const input = {
        ...request,
        instructions: brief
          ? [{ path: "AGENTS.md", content: brief }]
          : request.instructions,
        ...(settings.stripConversation
          ? { context: { ...request.context, conversation: [] } }
          : {}),
      };
      const tokenFile = path.join(tokenDir, `${runId}.token`);
      if (live) {
        writeSecretFile(tokenFile, request.access.token);
        wrote();
      }
      let result;
      try {
        result = await inner.execute(input, ctl);
        return result;
      } finally {
        // 토큰을 지우지 못해도 실행 기록은 남긴다. 토큰 폴더는 장면 정리가 통째로 지운다.
        continueAfterFailure(
          () => rmSync(tokenFile, { force: true }),
          (error) =>
            console.error(
              `[chaos] run token was not removed (${failureCode(error)})`
            )
        );
        ledger.append({
          kind: "end",
          scene: budget?.scene ?? null,
          runId,
          connection: connection.id,
          live: !!live,
          stopReason: result?.stopReason ?? "thrown",
          inputTokens: result?.usage?.inputTokens ?? null,
          outputTokens: result?.usage?.outputTokens ?? null,
          resumedFrom: sessionFingerprint(request.previousSession),
          sessionAfter: sessionFingerprint(result?.nextSession),
          model: request.model,
        });
      }
    },
  };
  const steer = inner.steer;
  if (steer)
    adapter.steer = async (message) => {
      if (control().injectSteerRejection) {
        ledger.append({
          kind: "steer",
          runId: message.runId,
          outcome: "rejected",
          injected: true,
        });
        return "rejected";
      }
      // 강제 종료를 끼워 넣기가 가는 중에 맞춘다: 서버가 끝날 때까지 결과를 내지 않는다.
      if (control().holdSteer) {
        ledger.append({ kind: "steer_held", runId: message.runId });
        await new Promise(() => {});
      }
      let outcome = "thrown";
      try {
        const given = await steer(message);
        outcome = given;
        return given;
      } finally {
        ledger.append({
          kind: "steer",
          runId: message.runId,
          outcome,
          injected: false,
        });
      }
    };
  return { ...connection, adapter };
}

/** 끝이 없으면 아직 열려 있다. 같은 시각의 끝은 시작보다 먼저 센다. */
export function maxOverlap(intervals) {
  const points = [];
  for (const { start, end } of intervals) {
    points.push([start, 1]);
    points.push([end ?? Number.POSITIVE_INFINITY, -1]);
  }
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let open = 0,
    max = 0;
  for (const [, delta] of points) {
    open += delta;
    max = Math.max(max, open);
  }
  return max;
}
