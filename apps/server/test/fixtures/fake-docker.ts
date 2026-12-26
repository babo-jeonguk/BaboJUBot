#!/usr/bin/env node
// 서버 시험의 가짜 docker(BABOJUBOT_DOCKER_COMMAND): 남은 컨테이너 정리의 목록 명령 하나만 받고 남은 것이 없다고 답해 이 컴퓨터의 Docker와 상관없이 같은 결과를 낸다.
// 서버는 Docker 설정 폴더(DOCKER_CONFIG)만 넘기므로, 시험이 서버마다 그 폴더에 기대하는 주인(`fake-docker.json`)을 적고 이 가짜는 받은 인수를 `calls.jsonl`에 남긴다.
// 기대와 다른 명령이나 기대를 적은 파일이 없는 폴더면 실패한다. 실제 Docker는 runtime의 실제 Docker 묶음만 쓴다.
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterOutput } from "../../../../scripts/exit-after-output.ts";

const args = process.argv.slice(2);
const folder = process.env.DOCKER_CONFIG;
if (folder === undefined) {
  process.stderr.write("fake docker: DOCKER_CONFIG is not set\n");
  process.exit(await afterOutput(2));
} else {
  const expected: unknown = JSON.parse(
    readFileSync(path.join(folder, "fake-docker.json"), "utf8")
  );
  const owner =
    typeof expected === "object" && expected !== null && "owner" in expected
      ? expected.owner
      : undefined;
  if (typeof owner !== "string" || owner === "")
    throw new Error(
      `fake docker: fake-docker.json gives no owner: ${JSON.stringify(expected)}`
    );
  appendFileSync(path.join(folder, "calls.jsonl"), `${JSON.stringify(args)}\n`);
  const listing = ["ps", "-aq", "--filter", `label=babojubot.owner=${owner}`];
  // 남은 컨테이너 없음: 출력 없이 성공한다. 그 밖의 명령은 서버 시험이 부르지 않는다.
  if (JSON.stringify(args) !== JSON.stringify(listing)) {
    process.stderr.write(
      `fake docker: ${JSON.stringify(args)} is not expected in server tests (expected ${JSON.stringify(listing)})\n`
    );
    process.exit(await afterOutput(1));
  }
}
