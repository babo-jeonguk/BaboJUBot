import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import "@babojubot/process/launcher-setup-node";
import { ownedTest } from "@babojubot/process/owned-test";
import {
  ownedTreeRun,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";
import { field } from "../.agents/scripts/json-field.ts";
import {
  addedJavaScript,
  annotation,
  isJavaScript,
  refusal,
} from "./javascript-files.ts";

const script = fileURLToPath(new URL("./javascript-files.ts", import.meta.url));
const workflow = fileURLToPath(
  new URL("../.github/workflows/scaffold.yml", import.meta.url)
);

/** `git diff -z --name-status --find-renames`의 출력 모양: 상태와 경로(이름 바꾸기·복사는 원래 경로와 새 경로)를 NUL로 잇는다. */
const diff = (...entries: string[][]) =>
  entries.map((fields) => `${fields.join("\0")}\0`).join("");

const check = (input: string) => {
  const result = spawnSync(process.execPath, [script], {
    input,
    encoding: "utf8",
    timeout: stageTierMs.step,
    killSignal: "SIGKILL",
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  return result;
};

test("JavaScript is every format TypeScript reads as JavaScript", () => {
  assert.deepEqual(
    [
      "a.js",
      "a.jsx",
      "a.mjs",
      "a.cjs",
      "a.ts",
      "a.tsx",
      "a.mts",
      "a.cts",
      "a.d.ts",
      "a.json",
      "a.md",
    ].filter(isJavaScript),
    ["a.js", "a.jsx", "a.mjs", "a.cjs"]
  );
});

test("a JavaScript file that is added, copied or renamed from another format is new JavaScript", () => {
  assert.deepEqual(
    addedJavaScript(
      diff(
        ["A", "scripts/new.mjs"],
        ["C75", "scripts/old.mjs", "scripts/copy.mjs"],
        ["R90", "scripts/typed.ts", "scripts/back.mjs"],
        ["A", "apps/web/e2e/support/server.cjs"],
        ["A", "scripts/new.ts"]
      )
    ),
    [
      "scripts/new.mjs",
      "scripts/copy.mjs",
      "scripts/back.mjs",
      "apps/web/e2e/support/server.cjs",
    ]
  );
});

test("moving JavaScript to TypeScript and editing, moving or deleting existing JavaScript add none", () => {
  assert.deepEqual(
    addedJavaScript(
      diff(
        [
          "R080",
          ".agents/scripts/run-worker.mjs",
          ".agents/scripts/run-worker.ts",
        ],
        ["M", "scripts/gh-post.mjs"],
        ["R100", "scripts/a.mjs", "scripts/live/a.mjs"],
        ["D", "scripts/old.mjs"],
        ["T", "scripts/link.mjs"]
      )
    ),
    []
  );
  assert.deepEqual(addedJavaScript(""), []);
});

test("the command names each new JavaScript file and fails, and passes when there is none", () => {
  const refused = check(
    diff(["A", "scripts/new.mjs"], ["A", "a folder/b.cjs"], ["A", "c.ts"])
  );
  assert.deepEqual(
    { status: refused.status, stdout: refused.stdout, stderr: refused.stderr },
    {
      status: 1,
      stdout:
        ["scripts/new.mjs", "a folder/b.cjs"].map(annotation).join("\n") + "\n",
      stderr: "",
    }
  );

  const passed = check(diff(["M", "scripts/gh-post.mjs"], ["A", "c.ts"]));
  assert.deepEqual(
    { status: passed.status, stdout: passed.stdout, stderr: passed.stderr },
    { status: 0, stdout: "", stderr: "" }
  );
});

test("names a new JavaScript file and its error annotation", () => {
  const file = "scripts/new.mjs";
  const text =
    "scripts/new.mjs: a new JavaScript file. Write scripts, tests and tools in TypeScript; Node runs .ts directly (CODING_STANDARDS.md).";
  assert.equal(refusal(file), text);
  assert.equal(annotation(file), `::error file=${file}::${text}`);
});

// changes job은 타입을 지우고 .ts를 바로 돌리는 Node 24를 준비한다.
const changesJob = () => {
  const jobs = field(parse(readFileSync(workflow, "utf8")), "jobs");
  return field(jobs, "changes");
};

test("the job that picks the changes prepares Node 24", () => {
  const steps = field(changesJob(), "steps");
  assert.ok(Array.isArray(steps), "no changes steps");
  assert.ok(
    steps.some(
      (step) =>
        /^actions\/setup-node@/.test(String(field(step, "uses"))) &&
        field(field(step, "with"), "node-version") === "24"
    ),
    "the changes job does not set up Node 24"
  );
});

function diffStep() {
  const steps = field(changesJob(), "steps");
  assert.ok(Array.isArray(steps), "no changes steps");
  const step = steps.find((each) => field(each, "id") === "diff");
  const run = field(step, "run");
  assert.equal(typeof run, "string", "no diff step");
  return String(run);
}

async function changesRepository(
  owner: TieredOwner,
  { main }: { main: boolean }
) {
  const cwd = await owner.within(
    owner.make("babojubot-changes-step-"),
    "SCRIPT_TEST_FOLDER"
  );
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: stageTierMs.step,
      killSignal: "SIGKILL",
      env: gitEnvironment,
    }).trim();
  mkdirSync(path.join(cwd, "scripts"));
  for (const file of [
    "ci-changes.mjs",
    "javascript-files.ts",
    "test-files.mjs",
  ])
    copyFileSync(
      fileURLToPath(new URL(`./${file}`, import.meta.url)),
      path.join(cwd, "scripts", file)
    );
  writeFileSync(path.join(cwd, "package.json"), '{ "type": "module" }\n');
  git("init", "-q");
  const commit = (message: string) => {
    git("add", "--all");
    git(
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-qm",
      message
    );
    return git("rev-parse", "HEAD");
  };
  const base = commit("base");
  if (main) git("update-ref", "refs/remotes/origin/main", base);
  return {
    cwd,
    base,
    add: (file: string) => {
      writeFileSync(path.join(cwd, file), "export const a = 1;\n");
      return commit(`add ${file}`);
    },
  };
}

// Git hook이 GIT_DIR 같은 변수를 두면 임시 저장소 대신 실제 저장소를 본다.
const gitEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))
);

/** 단계를 GitHub처럼(bash --noprofile --norc -eo pipefail) 돌린다. 단계는 git·node를 띄우므로 트리로 끝까지 돌린다. */
async function runDiffStep(
  owner: TieredOwner,
  cwd: string,
  base: string | undefined
) {
  const output = path.join(cwd, "github-output");
  writeFileSync(output, "");
  const result = await ownedTreeRun(
    owner,
    {
      command: ["bash"],
      args: ["--noprofile", "--norc", "-eo", "pipefail", "-c", diffStep()],
      cwd,
      env: {
        ...gitEnvironment,
        GITHUB_OUTPUT: output,
        ...(base === undefined ? {} : { BASE: base }),
      },
      limitMs: stageTierMs.step,
    },
    "the changes step"
  );
  return {
    status: result.code,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
    outputs: readFileSync(output, "utf8"),
  };
}

const bashOnly =
  process.platform === "win32" ? "the CI step is a bash script" : false;

ownedTest(
  "the changes step refuses new JavaScript against the base the event gives",
  "process",
  async (owner) => {
    assert.match(
      diffStep(),
      /git diff -z --name-only "\$BASE" HEAD \| node scripts\/ci-changes\.mjs/
    );
    const repo = await changesRepository(owner, { main: false });
    repo.add("typed.ts");
    const passed = await runDiffStep(owner, repo.cwd, repo.base);
    assert.deepEqual(passed, {
      status: 0,
      signal: null,
      stdout: "code=true\nfiles=false\n",
      stderr: "",
      outputs: "code=true\nfiles=false\n",
    });

    repo.add("new.mjs");
    const refused = await runDiffStep(owner, repo.cwd, repo.base);
    assert.deepEqual(refused, {
      status: 1,
      signal: null,
      stdout: `code=true\nfiles=false\n${annotation("new.mjs")}\n`,
      stderr: "",
      outputs: "code=true\nfiles=false\n",
    });
  },
  { skip: bashOnly }
);

ownedTest(
  "the changes step compares a run without a base (manual, first push) with main",
  "process",
  async (owner) => {
    const repo = await changesRepository(owner, { main: true });
    repo.add("new.mjs");
    for (const base of [
      undefined,
      "",
      "0000000000000000000000000000000000000000",
      "1234567890123456789012345678901234567890",
    ]) {
      const refused = await runDiffStep(owner, repo.cwd, base);
      assert.deepEqual(
        refused,
        {
          status: 1,
          signal: null,
          stdout: `code=true\nfiles=true\n${annotation("new.mjs")}\n`,
          stderr: "",
          outputs: "code=true\nfiles=true\n",
        },
        `${base}`
      );
    }
  },
  { skip: bashOnly }
);

ownedTest(
  "the changes step fails when a run without a base has no main to compare with",
  "process",
  async (owner) => {
    const repo = await changesRepository(owner, { main: false });
    repo.add("typed.ts");
    const result = await runDiffStep(owner, repo.cwd, undefined);
    assert.deepEqual(result, {
      status: 1,
      signal: null,
      stdout:
        "code=true\nfiles=true\n::error title=missing JavaScript base::no base to check new JavaScript files against (origin/main is missing)\n",
      stderr: "",
      outputs: "code=true\nfiles=true\n",
    });
  },
  { skip: bashOnly }
);
