import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import "@babojubot/process/launcher-setup-node";
import { ownedTest } from "@babojubot/process/owned-test";
import { ownedTreeRun } from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";
import { gitEnvironment, gitRepository } from "./git-fixture.ts";
import { ProjectCheckFailure, renderFailure } from "./check-project.mjs";

/** @import { TieredOwner } from "@babojubot/process/test-cleanup" */

const repository = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

function copyFromRepository(relative, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(path.join(repository, relative), destination);
}

/** @param {import("@babojubot/process/test-cleanup").TieredOwner} owner */
function runCheckerOnce(owner, fixture, env = {}) {
  return ownedTreeRun(
    owner,
    {
      command: [process.execPath, "scripts/check-project.mjs"],
      args: [],
      cwd: fixture,
      env: { ...gitEnvironment, ...env },
      limitMs: stageTierMs.step,
    },
    "check-project.mjs"
  );
}

/** @param {TieredOwner} owner */
async function runChecker(owner, fixture, markdownFiles) {
  const result = await runCheckerOnce(owner, fixture);
  assert.deepEqual(result, {
    code: 0,
    signal: null,
    stdout: `Checked local links in ${markdownFiles} Markdown files and the documents that code comments point to. No product functionality was tested.\n`,
    stderr: "",
  });
}

/** @param {TieredOwner} owner */
async function runCheckerFailure(owner, fixture) {
  const result = await runCheckerOnce(owner, fixture);
  return { code: result.code, stdout: result.stdout, stderr: result.stderr };
}

/** @param {TieredOwner} owner */
async function createFixture(owner) {
  const fixture = await owner.within(
    owner.make("babojubot-check-project-"),
    "SCRIPT_TEST_FOLDER"
  );
  for (const relative of [
    "scripts/check-project.mjs",
    "scripts/comment-scanners.ts",
    "scripts/document-links.ts",
    "scripts/git.ts",
    "scripts/ignored-dot-folders.mjs",
    "scripts/markdown.mjs",
    "scripts/test-files.mjs",
    ".agents/scripts/json-field.ts",
    ".agents/scripts/worker-permissions.ts",
    ".opencode/agents/dev-worker.md",
  ])
    copyFromRepository(relative, path.join(fixture, relative));
  // 복사한 스크립트가 저장소의 Markdown 파서를 가져가도록 node_modules를 잇는다.
  fs.symlinkSync(
    path.join(repository, "node_modules"),
    path.join(fixture, "node_modules"),
    "junction"
  );
  fs.writeFileSync(
    path.join(fixture, ".gitignore"),
    ".worktrees/\nnode_modules\n"
  );
  fs.writeFileSync(path.join(fixture, "AGENTS.md"), "# AGENTS\n");
  fs.writeFileSync(path.join(fixture, "GLOSSARY.md"), "# GLOSSARY\n");
  fs.mkdirSync(path.join(fixture, "docs"), { recursive: true });
  fs.writeFileSync(path.join(fixture, "docs/operations.md"), "# Operations\n");
  return fixture;
}

ownedTest(
  "check-project checks Git's file list without scanning ignored worktrees",
  "process",
  async (owner) => {
    const fixture = await createFixture(owner);

    fs.mkdirSync(path.join(fixture, ".worktrees/other"), { recursive: true });
    fs.writeFileSync(
      path.join(fixture, ".worktrees/other/broken.md"),
      "[missing](./missing.md)\n\n이 폴더는 `.worktrees/other/`에 있다.\n"
    );

    const git = gitRepository(fixture);
    git.add();

    await runChecker(owner, fixture, 4);

    // 무시되지 않은 untracked 문서(공백 있는 이름)도 검사한다.
    fs.writeFileSync(
      path.join(fixture, "broken link.md"),
      "[missing](./missing.md)\n"
    );
    assert.deepEqual(await runCheckerFailure(owner, fixture), {
      code: 1,
      stdout: "",
      stderr: renderFailure({
        code: "BROKEN_LOCAL_LINK",
        file: path.join(fs.realpathSync(fixture), "broken link.md"),
        line: 1,
        url: "./missing.md",
      }),
    });

    fs.rmSync(path.join(fixture, "broken link.md"));
    // index에 든 문서를 깨진 링크로 바꾸면 unstaged 수정도 읽어 실패한다.
    fs.writeFileSync(path.join(fixture, "docs/tracked.md"), "# Tracked\n");
    git.add("docs/tracked.md");
    fs.writeFileSync(
      path.join(fixture, "docs/tracked.md"),
      "[missing](./missing.md)\n"
    );
    assert.deepEqual(await runCheckerFailure(owner, fixture), {
      code: 1,
      stdout: "",
      stderr: renderFailure({
        code: "BROKEN_LOCAL_LINK",
        file: path.join(fs.realpathSync(fixture), "docs/tracked.md"),
        line: 1,
        url: "./missing.md",
      }),
    });
  }
);

ownedTest(
  "check-project reads links by CommonMark: reference definitions count, code does not",
  "process",
  async (owner) => {
    const fixture = await createFixture(owner);
    gitRepository(fixture);

    fs.writeFileSync(
      path.join(fixture, "docs/code.md"),
      "```md\n[예시](./missing.md)\n```\n\n`[예시](./missing.md)`\n"
    );
    await runChecker(owner, fixture, 5);

    fs.writeFileSync(
      path.join(fixture, "docs/reference.md"),
      "[예시][r]\n\n[r]: ./missing.md\n"
    );
    assert.deepEqual(await runCheckerFailure(owner, fixture), {
      code: 1,
      stdout: "",
      stderr: renderFailure({
        code: "BROKEN_LOCAL_LINK",
        file: path.join(fs.realpathSync(fixture), "docs/reference.md"),
        line: 3,
        url: "./missing.md",
      }),
    });
  }
);

// Markdown 파서가 태그로 읽지 못하는 `<a/href=…>`도 브라우저는 링크로 연다.
ownedTest(
  "check-project fails on an HTML link it cannot read",
  "process",
  async (owner) => {
    const fixture = await createFixture(owner);
    gitRepository(fixture);
    fs.writeFileSync(
      path.join(fixture, "docs/html.md"),
      '<div>\n<a/href="./missing.md">예시</a>\n</div>\n'
    );
    assert.deepEqual(await runCheckerFailure(owner, fixture), {
      code: 1,
      stdout: "",
      stderr: renderFailure({
        code: "HTML_LINK_UNDECIDABLE",
        file: path.join(fs.realpathSync(fixture), "docs/html.md"),
        line: 2,
        why: "RAW_HTML_HREF",
      }),
    });
  }
);

ownedTest(
  "check-project fails on a section or document that a comment or a link names and the repository does not have",
  "process",
  async (owner) => {
    const fixture = await createFixture(owner);
    gitRepository(fixture);
    fs.writeFileSync(
      path.join(fixture, "docs/operations.md"),
      "# Operations\n\n## Saved Runs\n\n[위](#operations) [절](operations.md#saved-runs)\n"
    );
    fs.writeFileSync(
      path.join(fixture, "code.ts"),
      "// docs/operations.md#saved-runs, docs/operations.md의 차례, docs/operations.md.\n// docs/operations.md#saved-runs.\nexport const text = 'docs/gone.md#gone';\n"
    );
    await runChecker(owner, fixture, 4);

    const section = "BROKEN_SECTION_LINK";
    /** @type {{ file: string, link: string, url?: string, code: "BROKEN_SECTION_LINK" | "SECTION_BY_TITLE" | "BROKEN_LOCAL_LINK" }[]} */
    const cases = [
      { file: "code.ts", link: "docs/operations.md#gone", code: section },
      {
        file: "code.ts",
        link: "docs/operations.md#saved-runs의",
        code: section,
      },
      {
        file: "code.ts",
        link: "docs/operations.md#saved-runs%2Dgone",
        code: section,
      },
      { file: "code.ts", link: "docs/operations.md#%EA%B0%80", code: section },
      { file: "code.ts", link: "docs/operations.md#", code: section },
      {
        file: "code.ts",
        link: "docs/operations.md › Saved Runs",
        url: "docs/operations.md",
        code: "SECTION_BY_TITLE",
      },
      { file: "code.ts", link: "docs/gone.md", code: "BROKEN_LOCAL_LINK" },
      { file: "run.sh", link: "docs/operations.md#gone", code: section },
      { file: "a.md", link: "docs/operations.md#gone", code: section },
      { file: "b.md", link: "#gone", code: section },
      { file: "c.md", link: "docs/operations.md#saved-runs을", code: section },
    ];
    /** @type {Record<string, (link: string) => string>} */
    const written = {
      ".ts": (link) => `// ${link}\n`,
      ".sh": (link) => `# ${link}\n`,
      ".md": (link) => `[절](${link})\n`,
    };
    for (const { file, link, url = link, code } of cases) {
      const target = path.join(fixture, file);
      const before = file === "code.ts" ? fs.readFileSync(target) : undefined;
      const text = written[path.extname(file)]?.(link) ?? "";
      fs.writeFileSync(target, text);
      const detail = {
        file: path.join(fs.realpathSync(fixture), file),
        line: 1,
        url,
      };
      assert.deepEqual(
        await runCheckerFailure(owner, fixture),
        {
          code: 1,
          stdout: "",
          stderr: renderFailure({ code, ...detail }),
        },
        text
      );
      if (before) fs.writeFileSync(target, before);
      else fs.rmSync(target);
    }
  }
);

ownedTest(
  "check-project fails on a worker definition that lifts a limit, however it is written",
  "process",
  async (owner) => {
    const fixture = await createFixture(owner);
    gitRepository(fixture);
    const definition = path.join(fixture, ".opencode/agents/dev-worker.md");
    const real = fs.readFileSync(definition, "utf8");
    /** @type {(rule: string) => string} */
    const adding = (rule) => real.replace(/\n---\n/, `\n  - ${rule}\n---\n`);
    /** @type {{ text: string, detail: ProjectCheckDetail }[]} */
    const cases = [
      { text: "# no limits\n", detail: { code: "WORKER_NO_PERMISSIONS" } },
      {
        text: real.replace(/^steps: \d+$/m, "steps: 0"),
        detail: { code: "WORKER_STEPS_UNSET" },
      },
      {
        text: adding(
          "{ action: webfetch, resource: a.example, effect: allow }"
        ),
        detail: { code: "WORKER_ACTION_ALLOWED", action: "webfetch" },
      },
      {
        text: adding('{ action: "*", resource: "*", effect: allow }'),
        detail: { code: "WORKER_ACTION_ALLOWED", action: "subagent" },
      },
      {
        text: adding("{ action: edit, resource: package.json, effect: allow }"),
        detail: { code: "WORKER_FILE_EDITABLE", file: "package.json" },
      },
    ];
    for (const { text, detail } of cases) {
      fs.writeFileSync(definition, text);
      assert.deepEqual(
        await runCheckerFailure(owner, fixture),
        { code: 1, stdout: "", stderr: renderFailure(detail) },
        detail.code
      );
    }
    fs.writeFileSync(
      definition,
      adding('{ effect: deny, resource: "*", action: webfetch }')
    );
    await runChecker(owner, fixture, 4);
  }
);

ownedTest(
  "reports the first problem of a document in the order of its links, also when Git refuses a later one",
  "process",
  async (owner) => {
    const fixture = await createFixture(owner);
    fs.appendFileSync(path.join(fixture, ".gitignore"), "hidden/\n");
    fs.mkdirSync(path.join(fixture, "docs/hidden"));
    fs.writeFileSync(path.join(fixture, "docs/hidden/a.md"), "# A\n");
    gitRepository(fixture).add();
    const document = path.join(fs.realpathSync(fixture), "docs/links.md");
    /** Git이 무시하는 링크, 없는 절, 저장소 밖 링크를 앞뒤로 둔 문서와 먼저 알려야 할 문제. */
    /** @type {{ text: string, first: { code: "LINK_TO_IGNORED" | "BROKEN_SECTION_LINK" | "BROKEN_LOCAL_LINK", line: number, url: string } }[]} */
    const firstProblems = [
      {
        text: "[ignored](./hidden/a.md)\n\n[outside](../..)\n",
        first: { code: "LINK_TO_IGNORED", line: 1, url: "./hidden/a.md" },
      },
      {
        text: "[own](#gone)\n\n[outside](../..)\n",
        first: { code: "BROKEN_SECTION_LINK", line: 1, url: "#gone" },
      },
      {
        text: "[fine](./operations.md)\n\n[missing](./missing.md)\n\n[outside](../..)\n",
        first: { code: "BROKEN_LOCAL_LINK", line: 3, url: "./missing.md" },
      },
      {
        text: "[own](#gone)\n\n[ignored](./hidden/a.md)\n",
        first: { code: "BROKEN_SECTION_LINK", line: 1, url: "#gone" },
      },
    ];
    for (const { text, first } of firstProblems) {
      fs.writeFileSync(document, text);
      assert.deepEqual(await runCheckerFailure(owner, fixture), {
        code: 1,
        stdout: "",
        stderr: renderFailure({ ...first, file: document }),
      });
    }
    // 저장소 밖 링크는 Git이 답하지 못한다. 뒤의 깨진 링크보다 먼저 실패한다.
    fs.writeFileSync(document, "[outside](../..)\n\n[own](#gone)\n");
    const refused = await runCheckerFailure(owner, fixture);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /code: 'GIT_FAILED'/);
  }
);

ownedTest(
  "asks Git about the links of a document once",
  "process",
  async (owner) => {
    const fixture = await createFixture(owner);
    fs.writeFileSync(
      path.join(fixture, "docs/links.md"),
      "[a](../AGENTS.md)\n\n[b](../GLOSSARY.md)\n\n[c](./operations.md)\n"
    );
    gitRepository(fixture).add();
    const trace = path.join(fixture, ".git/trace.txt");
    const result = await runCheckerOnce(owner, fixture, { GIT_TRACE: trace });
    assert.equal(result.code, 0);
    assert.equal(
      fs.readFileSync(trace, "utf8").match(/built-in: git check-ignore /g)
        ?.length,
      1
    );
  }
);

/** @typedef {import("./check-project.mjs").ProjectCheckDetail} ProjectCheckDetail */
/** @type {{ [C in ProjectCheckDetail["code"]]: { detail: ProjectCheckDetail & { code: C }, text: string } }} */
const failureLines = {
  REQUIRED_MISSING: {
    detail: { code: "REQUIRED_MISSING", location: "AGENTS.md" },
    text: "Missing AGENTS.md",
  },
  IGNORED_FOLDER_PATH: {
    detail: { code: "IGNORED_FOLDER_PATH", file: "docs/a.md", line: 2 },
    text: "Path to Git-ignored folder docs/a.md:2",
  },
  HTML_LINK_UNDECIDABLE: {
    detail: {
      code: "HTML_LINK_UNDECIDABLE",
      file: "/repo/docs/html.md",
      line: 2,
      why: "RAW_HTML_HREF",
    },
    text: "Cannot tell where an HTML link points /repo/docs/html.md:2: href in raw HTML (write the link in Markdown). Write it as a Markdown link.",
  },
  BROKEN_LOCAL_LINK: {
    detail: {
      code: "BROKEN_LOCAL_LINK",
      file: "/repo/docs/a.md",
      line: 3,
      url: "./missing.md",
    },
    text: "Broken local link /repo/docs/a.md:3: ./missing.md",
  },
  BROKEN_SECTION_LINK: {
    detail: {
      code: "BROKEN_SECTION_LINK",
      file: "/repo/scripts/a.ts",
      line: 5,
      url: "docs/a.md#gone",
    },
    text: "Link to a section the document does not have /repo/scripts/a.ts:5: docs/a.md#gone",
  },
  SECTION_BY_TITLE: {
    detail: {
      code: "SECTION_BY_TITLE",
      file: "/repo/scripts/a.ts",
      line: 6,
      url: "docs/a.md",
    },
    text: "Section named by its title /repo/scripts/a.ts:6: docs/a.md › …. Write its anchor: docs/a.md#section.",
  },
  LINK_TO_IGNORED: {
    detail: {
      code: "LINK_TO_IGNORED",
      file: "/repo/docs/a.md",
      line: 4,
      url: "./ignored.md",
    },
    text: "Link to Git-ignored path /repo/docs/a.md:4: ./ignored.md",
  },
  WORKER_STEPS_UNSET: {
    detail: { code: "WORKER_STEPS_UNSET" },
    text: "dev-worker.md must set steps",
  },
  WORKER_ACTION_ALLOWED: {
    detail: { code: "WORKER_ACTION_ALLOWED", action: "webfetch" },
    text: "dev-worker.md must deny webfetch",
  },
  WORKER_NO_PERMISSIONS: {
    detail: { code: "WORKER_NO_PERMISSIONS" },
    text: "dev-worker.md has no permissions frontmatter",
  },
  WORKER_FILE_EDITABLE: {
    detail: { code: "WORKER_FILE_EDITABLE", file: "eslint.config.js" },
    text: "dev-worker.md must deny editing eslint.config.js",
  },
};

test("renders each project check failure and names its code", () => {
  const entries = Object.values(failureLines);
  for (const { detail, text } of entries) {
    assert.equal(renderFailure(detail), `${text}\n`, detail.code);
    const failure = new ProjectCheckFailure(detail);
    assert.equal(failure.name, "ProjectCheckFailure");
    assert.equal(failure.code, detail.code);
    assert.deepEqual(failure.detail, detail);
    assert.equal(failure.message, text);
  }
  const texts = entries.map(({ text }) => text);
  assert.equal(new Set(texts).size, texts.length);
});
