// 실모델 장애 검사(scripts/chaos-live.mjs)의 실행 허용·예산·기록. 실제 모델을 부르지 않는 순수 부분이라 자동 검사가 직접 부른다.
// 예산은 서버 프로세스 안의 실행 관문(gateConnection)이 실제 실행을 시작하기 전에 확인한다. 시작한 뒤 세지 않는다.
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

/**
 * 이슈 #154에서 합의한 상한. 여기보다 크게 실행하지 않는다. 시험은 더 짧은 시한을 넘기므로 값은 숫자로 둔다.
 * 시간 칸(`totalMs`·`sceneMs`·`serverReadyMs`·`cleanupMs`·`minSceneMs`)은 실행기(`runChaos`)가 받는 `limits`의 라이브 값이다. 자동 검사는
 * 시간 칸만 그 시험의 정상 길로 센 값으로 바꿔 넘긴다(`chaosTestRun`, chaos-run.mjs).
 * @typedef {Readonly<{ maxLiveRuns: number, totalMs: number, sceneMs: number, serverReadyMs: number, cleanupMs: number, minSceneMs: number, longCommandSeconds: number, inputTokenAdvisory: number, sceneRuns: Readonly<Record<string, number> & { default: number }> }>} ChaosLimits
 * @type {ChaosLimits}
 */
export const limits = Object.freeze({
  /** 전체 실제 모델 실행 수(자동 재실행·실패·서버 복구로 시작한 실행 포함). */
  maxLiveRuns: 24,
  /** 전체 벽시계. */
  totalMs: 35 * 60_000,
  /** 장면 하나의 시한. */
  sceneMs: 480_000,
  /** 장면 서버 하나가 준비되기를 기다리는 상한. 넘기면 시작 실패다. */
  serverReadyMs: 180_000,
  /** 전체 시간 안에 마지막 장면의 정리(서버 정지·DB 정지·홈 삭제)까지 끝내도록 남겨 두는 시간. */
  cleanupMs: 90_000,
  /** 남은 시간이 이보다 적으면 새 장면을 시작하지 않는다. */
  minSceneMs: 60_000,
  /** 시험용 긴 명령의 최대 길이(초). */
  longCommandSeconds: 90,
  /** 입력 토큰 권고 기준. 넘어도 막지 않고 보고한다. */
  inputTokenAdvisory: 200_000,
  /** 장면별 실제 실행 수. 동시 실행 제한 검사만 10회다. */
  sceneRuns: Object.freeze({ d: 10, default: 4 }),
});

export const sceneRunCap = (sceneId) =>
  limits.sceneRuns[sceneId] ?? limits.sceneRuns.default;

/** 실행 관문이 준비됨 결과를 다시 쓰는 시간. 지나면 준비를 새로 확인한다. */
const readyReuseMs = 60_000;

export class LaunchRefused extends Error {}

/** CI 환경인지. 값이 비었거나 false·0이면 아니다. */
export function inCi(env) {
  return ["CI", "GITHUB_ACTIONS", "BUILDKITE", "GITLAB_CI"].some((name) => {
    const value = env[name];
    return (
      value !== undefined && value !== "" && !/^(false|0)$/i.test(value.trim())
    );
  });
}

/** `BABOJUBOT_CHAOS_MAX_LIVE_RUNS`: 기본 24. 24 이하 양의 정수만 받는다. */
export function readMaxLiveRuns(value) {
  if (value === undefined || value === "") return limits.maxLiveRuns;
  if (!/^\d+$/.test(value.trim()))
    throw new LaunchRefused(
      `BABOJUBOT_CHAOS_MAX_LIVE_RUNS must be a whole number from 1 to ${limits.maxLiveRuns}, got "${value}"`
    );
  const n = Number(value.trim());
  if (n < 1 || n > limits.maxLiveRuns)
    throw new LaunchRefused(
      `BABOJUBOT_CHAOS_MAX_LIVE_RUNS must be from 1 to ${limits.maxLiveRuns}, got ${n}`
    );
  return n;
}

/**
 * 실행 허용을 확인한다. 실제 호출 전에 부르며, 거절하면 `LaunchRefused`를 던진다.
 * `--allow-live`가 없거나 CI이거나 입력값이 틀리면 거절한다.
 */
export function parseLaunch(argv, env, knownScenes) {
  const flags = new Set(argv.filter((arg) => !arg.startsWith("--scenes=")));
  for (const flag of flags)
    if (flag !== "--allow-live")
      throw new LaunchRefused(
        flag === "--record"
          ? "--record is not allowed: the chaos harness keeps metadata only"
          : `unknown argument ${flag}`
      );
  if (!flags.has("--allow-live"))
    throw new LaunchRefused(
      "Live model calls need --allow-live. They use subscription quota or cost."
    );
  if (inCi(env))
    throw new LaunchRefused(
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
      throw new LaunchRefused(`unknown scene "${id}"`);
  if (!scenes.length) throw new LaunchRefused("no scene selected");
  for (const name of ["BABOJUBOT_CHAOS_MODEL", "BABOJUBOT_CHAOS_ALT_MODEL"])
    if (env[name]?.trim())
      throw new LaunchRefused(
        `${name} is not supported: the harness cannot confirm that a chosen model is free, so it uses the product's free-model choice only`
      );
  return {
    scenes: knownScenes.filter((id) => scenes.includes(id)),
    maxLiveRuns: readMaxLiveRuns(env.BABOJUBOT_CHAOS_MAX_LIVE_RUNS),
  };
}

/**
 * 실행 기록(JSON Lines). 서버 프로세스는 장면마다 하나씩만 뜨므로 한 프로세스가 쓴다. 읽기는 검사 쪽도 한다.
 * - `claim`: 실제 실행을 시작했다. `refused`: 예산·시간 때문에 시작하지 않았다. `end`: 실행이 돌아왔다.
 * - `steer`: 끼워 넣기 결과(`injected`면 주입한 거절).
 * 비밀값·모델 원문·세션 내용은 남기지 않는다. 세션은 ID의 짧은 해시만 남긴다.
 */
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

/**
 * 서버 프로세스가 실행마다 읽는 예산. 파일이 없거나(ENOENT) 내용을 해석할 수 없으면 예산이 없는 것(null)이고, 그러면 실제 실행을
 * 시작하지 않는다. 그 밖의 읽기 오류(권한·디스크)는 "예산 없음"으로 숨기지 않고 던진다. 읽기와 해석을 따로 감싼다.
 */
export function readBudget(file) {
  const text = orIfMissing(
    () => readFileSync(file, "utf8"),
    hasErrorCode("ENOENT"),
    null
  );
  return text === null ? null : orIfUnreadable(() => JSON.parse(text), null);
}

/** 지금 실제 실행 하나를 시작해도 되는지. 시작 전에 확인하고, 되면 기록까지 한 번에 한다. */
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

/** 세션의 짧은 지문. 내용은 남기지 않고 같은 세션인지만 본다. */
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

/**
 * 0600으로 새 파일을 만든다. 있으면 실패한다. 토큰·설정처럼 남이 읽으면 안 되는 값에 쓴다.
 * `replace`면 옆에 새로 쓴 뒤 이름을 바꿔 한 번에 바꾼다. 다른 프로세스가 읽는 도중에도 이전 내용이나 새 내용만 보이고,
 * 지운 사이의 빈 자리나 쓰는 중인 내용은 보이지 않는다.
 */
export function writeSecretFile(file, content, { replace = false } = {}) {
  if (!replace) return writeNewSecretFile(file, content);
  const next = `${file}.${process.pid}.next`;
  rmSync(next, { force: true });
  writeNewSecretFile(next, content);
  renameSync(next, file);
}

/** 쓰기가 실패하면 만든 파일을 닫고 지운 뒤(각 실패는 따로 알림) 원래 실패를 던진다. 반쯤 쓴 비밀 파일을 남기지 않는다. */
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

const refusal = (reason) => ({
  stopReason: "failed",
  error: `Chaos harness did not start the live run (${reason.replaceAll("_", " ")}).`,
  summary: null,
  usage: null,
  nextSession: null,
});

/**
 * 연결의 adapter를 감싼다. 서버 프로세스 안에서 쓴다.
 * - `live`면 실행 전 예산을 확인하고(넘으면 실제 프로그램을 띄우지 않고 실패로 끝냄), 실행 시도 토큰을 0600 파일로 둔다(끝나면 지움).
 * - 지침을 시험용 지침 하나로 바꾼다(지침 bundle 버전은 그대로라 세션 재개 규칙은 제품 그대로다).
 * - 제어 파일(`control`)에 따라 끼워 넣기 거절을 주입하거나 이번 실행의 지난 대화 맥락을 비운다.
 * - 시작·끝·세션 지문·사용량·끼워 넣기 결과를 실행 기록에 남긴다.
 */
export function gateConnection(
  connection,
  { live, ledgerFile, budgetFile, tokenDir, controlFile, brief }
) {
  const ledger = createLedger(ledgerFile);
  // 제어 파일이 아직 없으면 주입할 것이 없다. 깨진 제어 파일은 검사를 잘못 이끌므로 드러낸다.
  const control = () =>
    orIfMissing(
      () => JSON.parse(readFileSync(controlFile, "utf8")),
      hasErrorCode("ENOENT"),
      {}
    );
  const inner = connection.adapter;
  let readyUntil = 0;
  const adapter = {
    ...inner,
    async execute(request, ctl) {
      const runId = request.identity.runId;
      // 예산이 없거나 깨졌으면 아래에서 실제 실행을 시작하지 않는다. 읽기 오류는 그대로 드러난다.
      const budget = readBudget(budgetFile);
      if (live) {
        // 준비됨 결과는 `readyReuseMs` 동안 다시 쓴다. 지난 결과가 없거나 오래됐으면 새로 확인한다.
        let ready = { status: "ready", reason: null };
        if (Date.now() >= readyUntil) {
          // 확인이 실패하면 그 원인을 남기고 준비되지 않은 것으로 본다. 아래에서 시작하지 않는다.
          ready = await continueAfterFailure(
            () => inner.checkReadiness(ctl.signal),
            (error) =>
              console.error(
                `[chaos] readiness check failed (${failureCode(error)}); the live run is not started`
              )
          );
          if (ready?.status === "ready") readyUntil = Date.now() + readyReuseMs;
        }
        // 취소된 실행은 시작하지 않고 취소로 끝낸다. 준비 확인을 새로 했든 지난 결과를 썼든 같고, 비용 경계의 거절도 아니다.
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
        if (ready?.status !== "ready") {
          ledger.append({
            kind: "refused",
            scene: budget?.scene ?? null,
            runId,
            reason: "no_free_model",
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
      if (live) writeSecretFile(tokenFile, request.access.token);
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
  if (inner.steer)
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
      let outcome = "thrown";
      try {
        outcome = await inner.steer(message);
        return outcome;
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

/** 구간 목록에서 동시에 열린 최대 개수. 끝이 없으면 아직 열려 있다. 같은 시각의 끝은 시작보다 먼저 센다. */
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
