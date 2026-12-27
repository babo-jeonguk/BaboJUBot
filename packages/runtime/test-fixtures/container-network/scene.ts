import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { FakeFault } from "@babojubot/process/fake-end";
import { z } from "zod";

/** 장면 폴더의 `network.json`. */
const sceneSchema = z.object({
  /** 직접 연결의 정한 결과(`<주소>:<포트>` → `connected`, `silent`, 오류 코드). 낸 결과는 `direct-answered.log`에 한 줄씩 남는다. */
  direct: z.record(z.string(), z.string()),
  /** 중계 포트가 실제 중계 대신 답할 글자(포트 → 글자). */
  answers: z.record(z.string(), z.string()),
});
export type NetworkScene = z.infer<typeof sceneSchema>;

let folder: string | undefined;
export function useSceneIn(given: string) {
  folder = given;
}
const inFolder = (name: string) => {
  if (!folder)
    throw new FakeFault({ code: "SETTING_MISSING", setting: "the scene" });
  return path.join(folder, name);
};

export const networkScene = () =>
  sceneSchema.parse(JSON.parse(readFileSync(inFolder("network.json"), "utf8")));
export const recordAnswered = (line: string) =>
  appendFileSync(inFolder("direct-answered.log"), `${line}\n`);

const mountsSchema = z.array(
  z.object({ target: z.string(), source: z.string() })
);
/** 가짜 docker가 붙인 실제 중계의 폴더. */
export function mountedRelay() {
  const mounts = mountsSchema.parse(
    JSON.parse(process.env.FAKE_DOCKER_MOUNTS ?? "[]")
  );
  const relay = mounts.find(({ target }) => target === "/run/babojubot");
  if (!relay)
    throw new FakeFault({ code: "SETTING_MISSING", setting: "/run/babojubot" });
  return relay.source;
}
