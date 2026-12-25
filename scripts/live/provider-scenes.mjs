import { combinedParts, failureMessage } from "@babojubot/contracts";
import { boundedBy } from "@babojubot/process/test-cleanup";
import { failurePart } from "./failure-parts.ts";

export const liveScenes = [
  { id: "finish" },
  { id: "background" },
  { id: "resume" },
  // 세션 유지 정보(토큰 수·유지 시간)는 미리 압축을 하는 연결만 남긴다.
  { id: "usage-and-transcript", needs: "precompact" },
  { id: "steer", needs: "steer" },
  { id: "cancel" },
  { id: "unusable-session" },
  { id: "precompact", needs: "precompact" },
];

/** 명령이 도는 것을 본 장면만 그 실행에 말을 건다(`act`). 실행이 먼저 끝났으면(`shown` 0) 장면의 실패다: 그 말은 새 실행을 깨운다. */
export const onCommandShown = async (shown, act) =>
  shown > 0 ? act(shown) : { ok: false, commandNotShown: true };

/** @typedef {"UNKNOWN_ARGUMENT" | "SCENES_GIVEN_TWICE" | "NO_SCENE_CHOSEN" | "UNKNOWN_SCENE" | "CAPABILITY_MISSING"} ScenesRefusal */

export class ScenesRefused extends Error {
  name = "ScenesRefused";
  /** @param {ScenesRefusal} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// 장면의 절대 기한 하나가 넘었을 때의 실패.
export class SceneDeadlineFailure extends Error {
  name = "SceneDeadlineFailure";
  /** @param {string} scene @param {number} ms */
  constructor(scene, ms) {
    super(`scene ${scene} did not finish within ${ms / 1000}s`);
    this.code = "SCENE_DEADLINE";
    this.scene = scene;
    this.ms = ms;
  }
}

export function parseScenes(flags, capabilities) {
  const sceneFlags = flags.filter((flag) => flag.startsWith("--scenes="));
  for (const flag of flags)
    if (flag !== "--record" && !flag.startsWith("--scenes="))
      throw new ScenesRefused("UNKNOWN_ARGUMENT", `unknown argument ${flag}`);
  if (sceneFlags.length > 1)
    throw new ScenesRefused("SCENES_GIVEN_TWICE", "give --scenes= once");
  const supported = (scene) =>
    !scene.needs || capabilities === null || !!capabilities[scene.needs];
  if (sceneFlags.length === 0)
    return {
      record: flags.includes("--record"),
      scenes: liveScenes.filter(supported).map((scene) => scene.id),
    };
  const chosen = sceneFlags[0]
    .slice("--scenes=".length)
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  if (chosen.length === 0)
    throw new ScenesRefused("NO_SCENE_CHOSEN", "no scene selected");
  for (const id of chosen) {
    const scene = liveScenes.find((each) => each.id === id);
    if (!scene)
      throw new ScenesRefused(
        "UNKNOWN_SCENE",
        `unknown scene "${id}" (one of ${liveScenes.map((each) => each.id).join(", ")})`
      );
    if (!supported(scene))
      throw new ScenesRefused(
        "CAPABILITY_MISSING",
        `scene "${id}" needs the connection's ${scene.needs} capability`
      );
  }
  return { record: flags.includes("--record"), scenes: chosen };
}

/**
 * 고른 장면을 차례로 돌린다. 장면마다 시한(`ms`) 하나를 그 본문에 신호로 넘기고, 본문이 거절로 끝나면(시한이든 다른 실패든) 앞 장면이
 * 서버에 남긴 일이 다음 장면에 섞일 수 있어 남은 장면은 본문을 부르지 않고 미실행(`PREVIOUS_SCENE_FAILED`)으로 남긴다.
 * @param {{ chosen: string[], timers: import("@babojubot/process").Clock }} options
 */
export function sceneRunner({ chosen, timers }) {
  /** @type {object[]} */ const results = [];
  /** @type {string | undefined} */ let failedScene;
  /** @param {string} name @param {number} ms @param {(signal: AbortSignal) => Promise<object>} body */
  async function attempt(name, ms, body) {
    if (!chosen.includes(name)) return undefined;
    const result =
      failedScene !== undefined
        ? {
            scene: name,
            notRun: true,
            failures: [{ code: "PREVIOUS_SCENE_FAILED", scene: failedScene }],
          }
        : await boundedBy(body, {
            ms,
            expired: () => new SceneDeadlineFailure(name, ms),
            timers,
          }).then(
            (outcome) => ({ scene: name, ...outcome }),
            (error) => {
              failedScene = name;
              return {
                scene: name,
                failed: failureMessage(error),
                failures: combinedParts(error).map(failurePart),
              };
            }
          );
    results.push(result);
    return result;
  }
  return { results, attempt };
}

export function verdict(results, scenes) {
  const ran = new Map(
    results
      .filter((result) => !result.notRun)
      .map((result) => [result.scene, result])
  );
  const missing = scenes.filter((id) => !ran.has(id));
  const passed = scenes.filter((id) => ran.get(id)?.ok === true);
  const failed = scenes.filter((id) => ran.has(id) && ran.get(id).ok !== true);
  return {
    passed,
    failed,
    missing,
    ok: scenes.length > 0 && passed.length === scenes.length,
  };
}

export function usageFacts(row, now = Date.now()) {
  const maintenance = row?.maintenance;
  const facts = maintenance
    ? {
        tokens: maintenance.tokens,
        ttlMs: maintenance.ttlMs,
        lastRequestAgeSeconds:
          (now - Date.parse(maintenance.lastRequestAt)) / 1000,
        tools: maintenance.tools?.length ?? 0,
      }
    : null;
  return {
    ok:
      typeof row?.state?.id === "string" &&
      facts !== null &&
      Number.isFinite(facts.tokens) &&
      facts.tokens > 0 &&
      Number.isFinite(facts.ttlMs) &&
      facts.ttlMs > 0 &&
      Number.isFinite(facts.lastRequestAgeSeconds) &&
      facts.lastRequestAgeSeconds >= 0,
    noSession: !row,
    maintenance: facts,
    sessionKeys: Object.keys(row?.state ?? {}),
  };
}

export const movedToFreshSession = ({ previousId, fake, after }) =>
  typeof after === "string" && after !== fake && after !== previousId;

export const sameSession = (beforeId, afterId) =>
  typeof beforeId === "string" && beforeId === afterId;
