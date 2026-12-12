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

export class ScenesRefused extends Error {}

export function parseScenes(flags, capabilities) {
  const sceneFlags = flags.filter((flag) => flag.startsWith("--scenes="));
  for (const flag of flags)
    if (flag !== "--record" && !flag.startsWith("--scenes="))
      throw new ScenesRefused(`unknown argument ${flag}`);
  if (sceneFlags.length > 1) throw new ScenesRefused("give --scenes= once");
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
  if (chosen.length === 0) throw new ScenesRefused("no scene selected");
  for (const id of chosen) {
    const scene = liveScenes.find((each) => each.id === id);
    if (!scene)
      throw new ScenesRefused(
        `unknown scene "${id}" (one of ${liveScenes.map((each) => each.id).join(", ")})`
      );
    if (!supported(scene))
      throw new ScenesRefused(
        `scene "${id}" needs the connection's ${scene.needs} capability`
      );
  }
  return { record: flags.includes("--record"), scenes: chosen };
}

export function verdict(results, scenes) {
  const ran = new Map(results.map((result) => [result.scene, result]));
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
