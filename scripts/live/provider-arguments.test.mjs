// 일반 객체를 허용 목록으로 두고 `이름 in 객체`로 확인하면 모든 객체가 물려받는 이름(constructor·toString)도 통과한다.
// PATH를 비워 어떤 프로바이더 CLI도 띄울 수 없게 한다(실제 모델은 부르지 않는다).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { ownedTest } from "@babojubot/process/owned-test";
import { entryState, stageTierMs } from "@babojubot/process/test-support";

const root = fileURLToPath(new URL("../..", import.meta.url));
const scripts = [
  {
    script: "scripts/live/make-stdio-fixture.mjs",
    args: (name, folder) => [name, path.join(folder, "fixture.json")],
    stderr:
      "Usage: node scripts/live/make-stdio-fixture.mjs <claude|claude-background|codex-app-server|codex-exec|antigravity> <output file> <recording folder...>\n",
  },
  {
    script: "scripts/provider-live.mjs",
    args: (name) => [name, "--allow-live"],
    stderr:
      "Usage: BABOJUBOT_HOME=/absolute/product/home node scripts/provider-live.mjs <claude|codex|opencode|antigravity|kiro|grok|cursor> --allow-live [--record] [--scenes=a,b]\n",
  },
  {
    script: "scripts/provider-smoke.mjs",
    args: (name) => [name, "--allow-live"],
    stderr:
      "Usage: BABOJUBOT_HOME=/absolute/product/home node scripts/provider-smoke.mjs <claude|codex|opencode|antigravity|kiro|grok|cursor> --allow-live\nRequires product login and explicit permission to use subscription/model quota.\n",
  },
];

/** @param {string} script @param {string[]} args @param {string} home 제품 홈으로 줄 시험 폴더. */
const runScript = (script, args, home) =>
  spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: stageTierMs.step,
    killSignal: "SIGKILL",
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([variable]) => !variable.startsWith("BABOJUBOT_")
        )
      ),
      BABOJUBOT_HOME: home,
      PATH: "",
    },
  });

for (const { script, args, stderr: expected } of scripts)
  for (const name of ["constructor", "toString"])
    ownedTest(
      `${script} answers "${name}" with its usage`,
      "quick",
      async (owner) => {
        const folder = await owner.within(
          owner.make("provider-arguments-"),
          "SCRIPT_TEST_FOLDER"
        );
        const result = runScript(script, args(name, folder), folder);
        if (result.error) throw result.error;
        assert.equal(result.signal, null, result.stderr);
        assert.equal(result.status, 2, result.stderr);
        assert.equal(result.stdout, "");
        // 최상위 스크립트는 렌더 함수가 없어 사람이 읽는 사용법 글을 stderr 전체로 비교한다.
        assert.equal(result.stderr, expected);
        assert.equal(entryState(path.join(folder, "fixture.json")), "absent");
      }
    );

// 띄울 준비가 되지 않은 도구는 프로그램을 찾아보지도 못하고 `check_failed`로 답한다.
const missing = { status: "not_ready", reason: "program_missing" };
for (const { script, args, status, stdout } of [
  {
    script: "scripts/provider-live.mjs",
    args: () => ["claude", "--allow-live"],
    status: 1,
    stdout: `${JSON.stringify({ readiness: missing })}\n`,
  },
  {
    script: "scripts/provider-smoke.mjs",
    args: () => ["claude", "--allow-live"],
    status: 1,
    stdout: `readiness: ${inspect(missing)}\n`,
  },
  {
    script: "scripts/live/chaos-readiness.ts",
    args: (home) => [home, String(stageTierMs.step)],
    status: 0,
    stdout: `${JSON.stringify(missing)}\n`,
  },
])
  ownedTest(
    `${script} can launch programs when it checks the provider, and says which is missing`,
    "quick",
    async (owner) => {
      const home = await owner.within(
        owner.make("provider-readiness-"),
        "SCRIPT_TEST_FOLDER"
      );
      const result = runScript(script, args(home), home);
      if (result.error) throw result.error;
      assert.deepEqual(
        {
          status: result.status,
          signal: result.signal,
          stdout: result.stdout,
          stderr: result.stderr,
        },
        { status, signal: null, stdout, stderr: "" }
      );
    }
  );
