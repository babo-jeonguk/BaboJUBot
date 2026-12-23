// --case·--nfd는 준비한 설정이다. 시험이 실제 동작을 관찰해 다르면 실패한다(준비가 틀렸다).
import { spawnSync } from "node:child_process";
import { mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchTree, prepareSupervisor } from "@babojubot/process";
import { afterOutput } from "./exit-after-output.ts";
import { volumeTestArgs } from "./file-boundary-command.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const reports = path.join(root, "file-boundary-reports");

function option(name) {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
}
const volume = option("volume");
const fileSystem = option("fs");
const dir = option("dir");
if (!volume || !/^[\w.-]+$/.test(volume) || !fileSystem) {
  console.error(
    "usage: --volume <name> --fs <type> --dir <folder> [--case sensitive|insensitive] [--nfd sensitive|insensitive]"
  );
  process.exit(await afterOutput(2));
}
mkdirSync(reports, { recursive: true });
// 수동 실행은 지정한 commit을 checkout하므로 GITHUB_SHA가 아니라 실제로 받은 commit을 남긴다.
const head = spawnSync("git", ["rev-parse", "HEAD"], {
  cwd: root,
  encoding: "utf8",
  timeout: 30_000,
  killSignal: "SIGKILL",
});
const meta = {
  volume,
  fileSystem,
  dir: dir ?? "",
  sha:
    head.status === 0
      ? head.stdout.trim()
      : `unknown (git rev-parse HEAD: ${head.error?.message ?? head.stderr.trim()})`,
};
const finish = async (fields, code) => {
  writeFileSync(
    path.join(reports, `${volume}.meta.json`),
    JSON.stringify({ ...meta, ...fields }, null, 2)
  );
  process.exit(await afterOutput(code));
};

let ready = "";
try {
  if (!dir) ready = "no --dir";
  else if (!statSync(dir).isDirectory()) ready = `${dir} is not a folder`;
} catch (error) {
  const code =
    error instanceof Error && "code" in error ? error.code : undefined;
  ready = `${dir}: ${code ?? error}`;
}
if (ready) {
  console.error(`volume ${volume} is not prepared: ${ready}`);
  await finish({ exitCode: null, error: `not prepared: ${ready}` }, 1);
}

const expect = {};
const caseSetting = option("case");
if (caseSetting) expect.caseSensitive = caseSetting === "sensitive";
const nfd = option("nfd");
if (nfd) expect.normalizationInsensitive = nfd === "insensitive";
// 시험 보고서는 설정의 보고기(vitest.reports.ts suiteTest)가 이 볼륨의 폴더에 `server-files.json`으로 남기고, 끝나면 `<볼륨>.json`으로
// 옮긴다. 명령줄 보고기를 따로 주지 않는다: 보고 방법을 둘로 두면 하나가 다른 하나를 가린다(run 44670627223).
const report = path.join(reports, `${volume}.json`);
const vitestReports = path.join(reports, `${volume}.vitest`);
mkdirSync(vitestReports, { recursive: true });
const args = [...volumeTestArgs];
const started = Date.now();
// 시한은 따로 두지 않는다: 시험마다 티어 시한이 있고, 멈춘 실행은 CI 단계의 식 시한이 끊는다(그때는 보고 모으기가 "no test report"로
// 실패한다). 끝나면 남은 자손까지 끈 것을 확인한다.
const result = await (async () => {
  try {
    // 준비하지 못하면 launchTree가 그 이유로 거절한다.
    await prepareSupervisor();
    const tree = launchTree({
      command: ["pnpm"],
      args,
      cwd: root,
      env: {
        ...process.env,
        BABOJUBOT_FILES_TMPDIR: dir,
        BABOJUBOT_FILES_VOLUME: volume,
        BABOJUBOT_FILES_FS: fileSystem,
        BABOJUBOT_FILES_EXPECT: JSON.stringify(expect),
        BABOJUBOT_TEST_REPORTS: vitestReports,
      },
      stdio: ["ignore", 1, 2],
    });
    const start = await tree.started;
    const exit = await tree.exited;
    await tree.stop();
    return start.kind === "failed"
      ? { error: start.reason, status: null }
      : { error: undefined, status: exit.code };
  } catch (error) {
    return { error, status: null };
  }
})();
// 시험이 보고서를 남기지 못했으면(시작 실패 등) 옮기지 않는다. 결과 모으기가 "no test report"로 실패한다.
const written = path.join(vitestReports, "server-files.json");
if (statSync(written, { throwIfNoEntry: false })) renameSync(written, report);
const seconds = Math.round((Date.now() - started) / 1000);
const command = `pnpm ${args.join(" ")}`;
if (result.error) {
  console.error(result.error);
  await finish(
    { exitCode: null, seconds, command, error: String(result.error) },
    1
  );
}
await finish(
  { exitCode: result.status, seconds, command, expect },
  result.status ?? 1
);
