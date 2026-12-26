// 실행 시도의 임시 자리는 실행이 끝나면 지워지므로, 가짜 컨테이너 안에서 실행 중에 붙인 자리(FAKE_DOCKER_MOUNTS)를 훑어 `needle`을 담은 파일을 `record`에 남긴다.
// 훑지 못하면 던져 기록이 남지 않으므로 기록을 기대한 시험이 실패한다.
// 사용: `node mount-scan.ts <기록 파일> <찾을 글자>`, 또는 다른 시험 프로그램이 `scanMounts(record, needle)`로 부른다.
import { appendFileSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FakeFault } from "@babojubot/process/fake-end";

const isMount = (value: unknown): value is { source: string } =>
  typeof value === "object" &&
  value !== null &&
  "source" in value &&
  typeof value.source === "string";

export function scanMounts(record: string, needle: string) {
  const mounts: unknown = JSON.parse(process.env.FAKE_DOCKER_MOUNTS ?? "");
  if (!Array.isArray(mounts) || !mounts.every(isMount))
    throw new FakeFault({
      code: "SCENE_INVALID",
      scene: "FAKE_DOCKER_MOUNTS is not a list of mounts",
    });
  const sources = mounts.map((mount) => mount.source);
  const holding: string[] = [];
  const look = (at: string) => {
    const info = lstatSync(at);
    if (info.isDirectory())
      for (const name of readdirSync(at)) look(path.join(at, name));
    else if (info.isFile() && readFileSync(at, "utf8").includes(needle))
      holding.push(at);
  };
  for (const source of sources) look(source);
  appendFileSync(record, JSON.stringify({ sources, holding }) + "\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [record, needle] = process.argv.slice(2);
  if (record === undefined || needle === undefined)
    throw new FakeFault({
      code: "BAD_USAGE",
      usage: "mount-scan.ts <record file> <needle>",
    });
  scanMounts(record, needle);
}
