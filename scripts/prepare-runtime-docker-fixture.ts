// runtime Docker 시험 이미지 준비와 회수. 시험 hook 밖에서 돈다: 이미지 받기·빌드는 시험의 정리 상한과 따로 끝을 가진다.
//   prepare --invocation <id> --out <file>  이미지를 만들고 엔진에서 확인한 인계물을 <file>에 쓴다(시험은 BABOJUBOT_DOCKER_FIXTURE로 받는다).
//   remove --invocation <id>                그 준비가 만든 이미지만 지운다(인계물을 쓰기 전에 멈춘 준비의 것도).
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { attemptAll } from "@babojubot/contracts";
import { realClock } from "@babojubot/process";
import { removeFolder } from "@babojubot/process/remove-folder";
import {
  defaultFixtureBase,
  prepareDockerFixture,
  removeDockerFixture,
} from "@babojubot/runtime/docker-fixture";
import { afterOutput } from "@babojubot/process/after-output";
import { StoppedBySignal } from "./stopped-by-signal.ts";

const usage =
  "usage: prepare-runtime-docker-fixture.ts prepare --invocation <id> --out <file> | remove --invocation <id>";

class FixtureUsage extends Error {
  override readonly name = "FixtureUsage";
  readonly code = "USAGE";
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { invocation: { type: "string" }, out: { type: "string" } },
});
const [mode] = positionals;
const { invocation, out } = values;
const docker = ["docker"];
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => stop.abort(new StoppedBySignal(signal)));

async function main() {
  if (invocation === undefined || positionals.length !== 1)
    throw new FixtureUsage(usage);
  if (mode === "remove") {
    const removed = await removeDockerFixture({
      docker,
      signal: stop.signal,
      invocation,
    });
    console.log(`removed ${removed.length} image(s) of ${invocation}`);
    return;
  }
  if (mode !== "prepare" || out === undefined) throw new FixtureUsage(usage);
  const workDir = await mkdtemp(path.join(tmpdir(), "babojubot-fixture-"));
  // 준비가 실패해도 임시 폴더를 지우고, 두 실패를 함께 알린다.
  await attemptAll(
    [
      async () => {
        const fixture = await prepareDockerFixture({
          docker,
          signal: stop.signal,
          base: process.env.BABOJUBOT_TEST_CONTAINER_BASE || defaultFixtureBase,
          invocation,
          workDir,
          out: path.resolve(out),
        });
        console.log(`prepared ${fixture.imageId} for ${invocation}`);
      },
      () => removeFolder(workDir, { clock: realClock }),
    ],
    "the Docker test image could not be prepared"
  );
}

let code = 0;
try {
  await main();
} catch (error) {
  console.error(error);
  code = 1;
}
process.exit(await afterOutput(code));
