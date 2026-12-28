import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  exitCodeOf,
  findLocalOnlyReferences,
  ghOutcome,
  loadContext,
  postToGitHub,
  renderOutcome,
  undecidableText,
} from "./gh-post.mjs";
import { GitFailure } from "./git-failure.ts";
import { ownedTest } from "@babojubot/process/owned-test";
import { stageTierMs } from "@babojubot/process/test-support";

/** @import { TieredOwner } from "@babojubot/process/test-cleanup" */

const repository = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

function git(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
    {
      timeout: stageTierMs.step,
      killSignal: "SIGKILL",
      cwd,
      encoding: "utf8",
      stdio: "pipe",
    }
  );
}

/** @param {TieredOwner} owner */
async function createFixture(owner) {
  const fixture = await owner.within(
    owner.make("babojubot-gh-post-"),
    "SCRIPT_TEST_FOLDER"
  );
  for (const relative of [
    ".gitignore",
    "scripts/gh-post.mjs",
    "scripts/git-failure.ts",
    "scripts/ignored-dot-folders.mjs",
    "scripts/markdown.mjs",
  ]) {
    fs.mkdirSync(path.dirname(path.join(fixture, relative)), {
      recursive: true,
    });
    fs.copyFileSync(
      path.join(repository, relative),
      path.join(fixture, relative)
    );
  }
  fs.mkdirSync(path.join(fixture, "docs/research"), { recursive: true });
  fs.writeFileSync(
    path.join(fixture, "docs/research/issue-1-references.md"),
    "# refs\n"
  );
  git(fixture, "init", "-q", "-b", "main");
  git(fixture, "remote", "add", "origin", "https://github.com/acme/demo.git");
  git(fixture, "add", ".");
  git(fixture, "commit", "-q", "-m", "init");
  git(fixture, "branch", "fix/1-x");
  // 내려받은 origin처럼 원격 추적 ref를 둔다.
  git(fixture, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(fixture, "update-ref", "refs/remotes/origin/fix/1-x", "HEAD");
  git(
    fixture,
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main"
  );
  // 복사한 스크립트가 저장소의 Markdown 파서를 가져가도록 node_modules를 잇는다(커밋 뒤라 fixture의 Git에는 들지 않는다).
  fs.symlinkSync(
    path.join(repository, "node_modules"),
    path.join(fixture, "node_modules"),
    "junction"
  );
  return fixture;
}

/** @param {TieredOwner} owner */
async function withFixture(owner, run) {
  return run(await createFixture(owner));
}

ownedTest(
  "published text rejects references readers cannot open",
  "quick",
  async (owner) => {
    await withFixture(owner, (fixture) => {
      const context = loadContext(fixture);
      const found = (reference, line = 1) => [
        { code: "LOCAL_ONLY_PATH", line, reference },
      ];
      const rejected = [
        [
          "근거는 `.scratch/reference-cache/issue-1/`에 있다.",
          found(".scratch"),
        ],
        ["증거는 .scratch/chaos/<timestamp>/ 에 남긴다", found(".scratch")],
        [`원문은 ${fixture}/.scratch/run/log.md 에 있다`, found(".scratch")],
        [
          "[보고서](playwright-report/index.html)",
          found("playwright-report/index.html"),
        ],
        [
          "[trace](./test-results/a/trace.zip)",
          found("./test-results/a/trace.zip"),
        ],
        [
          "https://github.com/acme/demo/blob/main/test-results/a/trace.zip",
          found(
            "https://github.com/acme/demo/blob/main/test-results/a/trace.zip"
          ),
        ],
        [
          "[캐시](https://github.com/Acme/Demo/tree/main/.scratch/reference-cache/issue-1)",
          found(
            "https://github.com/Acme/Demo/tree/main/.scratch/reference-cache/issue-1"
          ),
        ],
        [
          "[브랜치 파일](https://github.com/acme/demo/blob/fix/1-x/data/a.md)",
          found("https://github.com/acme/demo/blob/fix/1-x/data/a.md"),
        ],
        // 참조식 링크 정의(CommonMark §4.7)도 링크다.
        [
          "[보고서][r]\n\n[r]: playwright-report/index.html",
          found("playwright-report/index.html", 3),
        ],
        [
          "[trace]: ./test-results/a/trace.zip",
          found("./test-results/a/trace.zip"),
        ],
        [
          '<a href="playwright-report/index.html">보고서</a>',
          [
            {
              code: "LINK_UNDECIDABLE",
              line: 1,
              undecidable: { code: "RAW_HTML_HREF" },
            },
          ],
        ],
      ];
      for (const [text, findings] of rejected)
        assert.deepEqual(
          findLocalOnlyReferences(text, context),
          findings,
          `expected rejection: ${text}`
        );
    });
  }
);

ownedTest(
  "published text allows names, product settings, prose and committed links",
  "quick",
  async (owner) => {
    await withFixture(owner, (fixture) => {
      const context = loadContext(fixture);
      const allowed = [
        "제품 데이터는 `BABOJUBOT_HOME` 아래에 둔다.",
        "Codex 로그인 파일 `auth.json`과 `postgres.log`, `.env`를 설명한다.",
        "미실행: test/typecheck/lint/build/E2E",
        "차트의 data/empty 전환을 확인했다.",
        "조직 공유 폴더 `shared/.venv/bin`이 PATH 앞에 놓인다.",
        "`~/.venv/bin`과 foo.scratch/x는 다른 것이다.",
        "[조사](https://github.com/acme/demo/blob/main/docs/research/issue-1-references.md)",
        "[다른 저장소](https://github.com/other/repo/blob/main/.scratch/x.md)",
        "::/0 같은 표기",
        "저장소 밖 임시 폴더에 남긴다.",
        // 코드 블록·코드 스팬 안 글은 링크가 아니다(CommonMark §4.5·§6.1). 점 폴더 경로는 코드 안도 따로 본다.
        "```\n[보고서](playwright-report/index.html)\n```",
        "`[보고서](playwright-report/index.html)`",
        "`https://github.com/acme/demo/blob/main/test-results/a/trace.zip`",
      ];
      for (const text of allowed)
        assert.deepEqual(
          findLocalOnlyReferences(text, context),
          [],
          `expected allowed: ${text}`
        );
    });
  }
);

ownedTest(
  "a reference definition finding names the definition's line",
  "quick",
  async (owner) => {
    await withFixture(owner, (fixture) => {
      const findings = findLocalOnlyReferences(
        "[보고서][r]를 본다.\n\n[r]: playwright-report/index.html",
        loadContext(fixture)
      );
      assert.deepEqual(findings, [
        {
          code: "LOCAL_ONLY_PATH",
          line: 3,
          reference: "playwright-report/index.html",
        },
      ]);
    });
  }
);

ownedTest(
  "each finding names the line and the reference",
  "quick",
  async (owner) => {
    await withFixture(owner, (fixture) => {
      assert.deepEqual(
        findLocalOnlyReferences(
          "첫 줄\n자세한 건 `.scratch/x.md` 참고",
          loadContext(fixture)
        ),
        [{ code: "LOCAL_ONLY_PATH", line: 2, reference: ".scratch" }]
      );
    });
  }
);

function post(fixture, args, { stdin = "" } = {}) {
  const calls = [];
  const outcome = postToGitHub(args, {
    context: loadContext(fixture),
    cwd: fixture,
    readStdin: () => stdin,
    runGh: (ghArgs, input) => {
      calls.push({ args: ghArgs, input });
      return { code: "GH_EXITED", status: 0, signal: null };
    },
  });
  return { outcome, calls };
}

ownedTest("a clean body is passed to gh unchanged", "quick", async (owner) => {
  await withFixture(owner, (fixture) => {
    fs.writeFileSync(path.join(fixture, "body.md"), "결과를 요약했다.\n");
    const args = ["issue", "comment", "12", "--body-file", "body.md"];
    assert.deepEqual(post(fixture, args), {
      outcome: { code: "GH_EXITED", status: 0, signal: null },
      calls: [{ args, input: undefined }],
    });
  });
});

ownedTest(
  "a body with a local-only path is not posted",
  "quick",
  async (owner) => {
    await withFixture(owner, (fixture) => {
      fs.writeFileSync(
        path.join(fixture, "body.md"),
        "요약\n\n원문은 `.scratch/reference-cache/issue-1/`\n"
      );
      assert.deepEqual(
        post(fixture, ["issue", "comment", "12", "--body-file", "body.md"]),
        {
          outcome: {
            code: "LOCAL_ONLY",
            findings: [
              {
                code: "LOCAL_ONLY_PATH",
                source: "body.md",
                line: 3,
                reference: ".scratch",
              },
            ],
          },
          calls: [],
        }
      );
    });
  }
);

ownedTest(
  "published text rejects a link path it cannot judge",
  "quick",
  async (owner) => {
    await withFixture(owner, (fixture) => {
      const context = loadContext(fixture);
      const cases = [
        [
          "[보고서](< playwright-report/index.html>)",
          "PATH_SPACE_AT_END",
          " playwright-report/index.html",
        ],
        [
          "[trace](test-results/a%09trace.zip)",
          "PATH_CONTROL_CHARACTER",
          "test-results/a%09trace.zip",
        ],
        [
          "[trace](test-results\\a\\trace.zip)",
          "PATH_BACKSLASH",
          "test-results\\a\\trace.zip",
        ],
        [
          "[trace](//github.com/acme/demo/blob/main/test-results/a/trace.zip)",
          "PATH_DOUBLE_SLASH",
          "//github.com/acme/demo/blob/main/test-results/a/trace.zip",
        ],
        [
          "[보고서](docs/../playwright-report/index.html)",
          "PATH_PARENT_SEGMENT",
          "docs/../playwright-report/index.html",
        ],
        ["[밖](../../outside.md)", "PATH_PARENT_SEGMENT", "../../outside.md"],
        [
          "[trace](./test-results:a/trace.zip)",
          "PATH_COLON",
          "./test-results:a/trace.zip",
        ],
        [
          "https://github.com/acme/demo/blob/main/test-results%5Ca%5Ctrace.zip",
          "PATH_BACKSLASH",
          "https://github.com/acme/demo/blob/main/test-results%5Ca%5Ctrace.zip",
        ],
        [
          "[문서](docs/%E0%A4%A.md)",
          "PATH_BAD_PERCENT_ENCODING",
          "docs/%E0%A4%A.md",
        ],
        [
          "https://github.com/acme/demo/blob/main/docs/%E0%A4%A.md",
          "PATH_BAD_PERCENT_ENCODING",
          "https://github.com/acme/demo/blob/main/docs/%E0%A4%A.md",
        ],
        [
          "https://github.com/acme/demo/blob/no-such-ref/docs/a.md",
          "REF_UNKNOWN",
          "https://github.com/acme/demo/blob/no-such-ref/docs/a.md",
        ],
        [
          "[주소](<https://[github.com/acme/demo>)",
          "URL_UNPARSEABLE",
          "https://[github.com/acme/demo",
        ],
      ];
      for (const [text, code, target] of cases)
        assert.deepEqual(
          findLocalOnlyReferences(text, context),
          [
            {
              code: "LINK_UNDECIDABLE",
              line: 1,
              undecidable: { code, target },
            },
          ],
          text
        );
    });
  }
);

ownedTest(
  "published text judges a GitHub file link only by an origin branch or a full commit SHA reachable from origin",
  "quick",
  async (owner) => {
    await withFixture(owner, (fixture) => {
      const head = git(fixture, "rev-parse", "HEAD").trim();
      git(fixture, "update-ref", "ORIG_HEAD", "HEAD");
      git(fixture, "branch", "local-only");
      git(fixture, "tag", "fix");
      const unpushed = git(
        fixture,
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "HEAD",
        "-m",
        "unpushed"
      ).trim();
      git(fixture, "update-ref", `refs/remotes/origin/${head}/x`, "HEAD");
      const context = loadContext(fixture);
      const file = (ref, rest) =>
        `https://github.com/acme/demo/blob/${ref}/${rest}`;
      for (const [url, code] of [
        [file("origin/main", "docs/a.md"), "REF_UNKNOWN"],
        [file("refs/remotes/origin/main", "docs/a.md"), "REF_UNKNOWN"],
        [file("ORIG_HEAD", "docs/a.md"), "REF_UNKNOWN"],
        [file("HEAD", "docs/a.md"), "REF_UNKNOWN"],
        [file("local-only", "docs/a.md"), "REF_UNKNOWN"],
        [file(head.slice(0, 7), "docs/a.md"), "REF_UNKNOWN"],
        [file(unpushed, "docs/a.md"), "REF_UNKNOWN"],
        [file(head, "x/docs/a.md"), "REF_AMBIGUOUS"],
      ])
        assert.deepEqual(
          findLocalOnlyReferences(url, context),
          [
            {
              code: "LINK_UNDECIDABLE",
              line: 1,
              undecidable: { code, target: url },
            },
          ],
          url
        );
      // 태그 fix는 ref가 아니므로 origin 브랜치 fix/1-x로 경로(data/a.md)를 정한다.
      for (const url of [
        file("fix/1-x", "data/a.md"),
        file(head, "test-results/a/trace.zip"),
      ])
        assert.deepEqual(
          findLocalOnlyReferences(url, context),
          [{ code: "LOCAL_ONLY_PATH", line: 1, reference: url }],
          url
        );
      for (const ref of ["main", head])
        assert.deepEqual(
          findLocalOnlyReferences(
            file(ref, "docs/research/issue-1-references.md"),
            context
          ),
          [],
          ref
        );
    });
  }
);

ownedTest(
  "published text rejects a GitHub link when the checkout has no GitHub origin",
  "quick",
  async (owner) => {
    await withFixture(owner, (fixture) => {
      git(fixture, "remote", "remove", "origin");
      const url = "https://github.com/acme/demo/blob/main/docs/a.md";
      assert.deepEqual(findLocalOnlyReferences(url, loadContext(fixture)), [
        {
          code: "LINK_UNDECIDABLE",
          line: 1,
          undecidable: { code: "NO_GITHUB_ORIGIN", target: url },
        },
      ]);
    });
  }
);

// 브라우저는 속성 값의 문자 참조를 풀어 `playwright-report/index.html`로 읽는다.
ownedTest(
  "a body with an HTML link that cannot be read is not posted",
  "quick",
  async (owner) => {
    await withFixture(owner, (fixture) => {
      fs.writeFileSync(
        path.join(fixture, "body.md"),
        '요약\n\n<a href="playwright-report&#47;index.html">보고서</a>\n'
      );
      assert.deepEqual(
        post(fixture, ["issue", "comment", "12", "--body-file", "body.md"]),
        {
          outcome: {
            code: "LOCAL_ONLY",
            findings: [
              {
                code: "LINK_UNDECIDABLE",
                source: "body.md",
                line: 3,
                undecidable: { code: "RAW_HTML_HREF" },
              },
            ],
          },
          calls: [],
        }
      );
    });
  }
);

ownedTest(
  "every text option of issue and pr commands is checked",
  "quick",
  async (owner) => {
    await withFixture(owner, (fixture) => {
      fs.writeFileSync(path.join(fixture, "bad.md"), "see .scratch/x\n");
      /** @type {[string[], string][]} */
      const cases = [
        [["issue", "comment", "1", "--body", "see .scratch/x"], "--body"],
        [["issue", "comment", "1", "-b", "see .scratch/x"], "-b"],
        [["issue", "comment", "1", "--body=see .scratch/x"], "--body"],
        [
          ["issue", "create", "--title", "fix .scratch/x", "--body", "ok"],
          "--title",
        ],
        [["pr", "create", "-t", "fix .scratch/x", "-b", "ok"], "-t"],
        [["pr", "edit", "3", "-F", "bad.md"], "bad.md"],
        [["pr", "review", "3", "--comment", "--body-file=bad.md"], "bad.md"],
        [["issue", "close", "1", "--comment", "see .scratch/x"], "--comment"],
        [["pr", "close", "1", "-c", "see .scratch/x"], "-c"],
        [["pr", "merge", "1", "--subject", "fix .scratch/x"], "--subject"],
      ];
      for (const [args, source] of cases)
        assert.deepEqual(
          post(fixture, args),
          {
            outcome: {
              code: "LOCAL_ONLY",
              findings: [
                {
                  code: "LOCAL_ONLY_PATH",
                  source,
                  line: 1,
                  reference: ".scratch",
                },
              ],
            },
            calls: [],
          },
          `expected rejection: ${args.join(" ")}`
        );
    });
  }
);

ownedTest(
  "a body read from stdin is checked and handed to gh",
  "quick",
  async (owner) => {
    await withFixture(owner, (fixture) => {
      const args = ["pr", "comment", "3", "--body-file", "-"];
      assert.deepEqual(post(fixture, args, { stdin: "요약만 남긴다.\n" }), {
        outcome: { code: "GH_EXITED", status: 0, signal: null },
        calls: [{ args, input: "요약만 남긴다.\n" }],
      });
      assert.deepEqual(post(fixture, args, { stdin: "원문은 .scratch/x\n" }), {
        outcome: {
          code: "LOCAL_ONLY",
          findings: [
            {
              code: "LOCAL_ONLY_PATH",
              source: "stdin",
              line: 1,
              reference: ".scratch",
            },
          ],
        },
        calls: [],
      });
    });
  }
);

ownedTest("usage errors do not reach gh", "quick", async (owner) => {
  await withFixture(owner, (fixture) => {
    let missing;
    assert.throws(
      () => fs.readFileSync(path.join(fixture, "missing.md"), "utf8"),
      (error) => {
        missing = error;
        return error instanceof Error && "code" in error;
      }
    );
    /** @type {[string[], PostUsage][]} */
    const refusals = [
      [[], { code: "UNSUPPORTED_COMMAND" }],
      [
        ["api", "repos/acme/demo/issues/1/comments", "-f", "body=x"],
        { code: "UNSUPPORTED_COMMAND" },
      ],
      [
        ["issue", "comment", "1", "--body-file", "missing.md"],
        { code: "BODY_UNREADABLE", file: "missing.md", cause: missing },
      ],
      [
        ["issue", "comment", "1", "--body"],
        { code: "OPTION_NEEDS_VALUE", name: "--body" },
      ],
    ];
    for (const [args, detail] of refusals)
      assert.deepEqual(
        post(fixture, args),
        { outcome: { code: "USAGE", usage: detail }, calls: [] },
        `expected usage error: ${args.join(" ")}`
      );
  });
});

ownedTest(
  "the command stops before gh when the body has a local-only path",
  "quick",
  async (owner) => {
    await withFixture(owner, (fixture) => {
      const result = spawnSync(
        process.execPath,
        [
          "scripts/gh-post.mjs",
          "issue",
          "comment",
          "1",
          "--body",
          "see .scratch/x",
        ],
        {
          killSignal: "SIGKILL",
          cwd: fixture,
          encoding: "utf8",
          timeout: stageTierMs.step,
          // gh가 불리면 실패하도록 PATH를 비운다.
          env: { ...process.env, PATH: "" },
        }
      );
      const { error, status, signal, stdout, stderr } = result;
      assert.deepEqual(
        { error, status, signal, stdout, stderr },
        {
          error: undefined,
          status: 1,
          signal: null,
          stdout: "",
          stderr: renderOutcome({
            code: "LOCAL_ONLY",
            findings: [
              {
                code: "LOCAL_ONLY_PATH",
                source: "--body",
                line: 1,
                reference: ".scratch",
              },
            ],
          }),
        }
      );
    });
  }
);

ownedTest(
  "reports that gh could not run when it is not on PATH",
  "quick",
  async (owner) => {
    await withFixture(owner, (fixture) => {
      /** @type {NodeJS.ProcessEnv} */
      const env = { ...process.env, PATH: "" };
      if (process.platform === "win32") env.Path = "";
      const result = spawnSync(
        process.execPath,
        ["scripts/gh-post.mjs", "issue", "comment", "1", "--body", "깨끗한글"],
        {
          killSignal: "SIGKILL",
          cwd: fixture,
          encoding: "utf8",
          timeout: stageTierMs.step,
          env,
        }
      );
      const { status, signal, stdout, stderr } = result;
      assert.deepEqual(
        { status, signal, stdout, stderr },
        {
          status: 2,
          signal: null,
          stdout: "",
          stderr: "Cannot run gh: spawnSync gh ENOENT\n",
        }
      );
    });
  }
);
/** @typedef {import("./gh-post.mjs").Undecidable} Undecidable */
/** @typedef {import("./gh-post.mjs").PostUsage} PostUsage */
/** @typedef {Parameters<typeof renderOutcome>[0]} PostOutcome */

/** @typedef {import("./gh-post.mjs").Finding} Finding */

// 글이 code에서 나오는지 보도록 code마다 같은 대상을 쓴다.
const target = "docs/a.md";
const refAdvice = "(write it with a full commit SHA or an origin branch name)";

/** @type {{ [C in Undecidable["code"]]: { undecidable: Extract<Undecidable, { code: C }>, text: string } }} */
const undecidableLines = {
  URL_UNPARSEABLE: {
    undecidable: { code: "URL_UNPARSEABLE", target },
    text: `a link address the URL parser cannot read: ${target}`,
  },
  NO_GITHUB_ORIGIN: {
    undecidable: { code: "NO_GITHUB_ORIGIN", target },
    text: `a link to GitHub while this checkout has no GitHub origin: ${target}`,
  },
  PATH_BAD_PERCENT_ENCODING: {
    undecidable: { code: "PATH_BAD_PERCENT_ENCODING", target },
    text: `a link path with invalid percent-encoding: ${target}`,
  },
  REF_UNKNOWN: {
    undecidable: { code: "REF_UNKNOWN", target },
    text: `a link to a GitHub branch or commit not known here ${refAdvice}: ${target}`,
  },
  REF_AMBIGUOUS: {
    undecidable: { code: "REF_AMBIGUOUS", target },
    text: `a link to a GitHub ref that splits the path more than one way ${refAdvice}: ${target}`,
  },
  PATH_SPACE_AT_END: {
    undecidable: { code: "PATH_SPACE_AT_END", target },
    text: `a link path with space at either end: ${target}`,
  },
  PATH_CONTROL_CHARACTER: {
    undecidable: { code: "PATH_CONTROL_CHARACTER", target },
    text: `a link path with a control character: ${target}`,
  },
  PATH_BACKSLASH: {
    undecidable: { code: "PATH_BACKSLASH", target },
    text: `a link path with a backslash: ${target}`,
  },
  PATH_DOUBLE_SLASH: {
    undecidable: { code: "PATH_DOUBLE_SLASH", target },
    text: `a link path that starts with //: ${target}`,
  },
  PATH_PARENT_SEGMENT: {
    undecidable: { code: "PATH_PARENT_SEGMENT", target },
    text: `a link path with a .. segment: ${target}`,
  },
  PATH_COLON: {
    undecidable: { code: "PATH_COLON", target },
    text: `a link path with a colon: ${target}`,
  },
  RAW_HTML_HREF: {
    undecidable: { code: "RAW_HTML_HREF" },
    text: "href in raw HTML (write the link in Markdown)",
  },
};

/** @type {{ [C in PostUsage["code"]]: { detail: Extract<PostUsage, { code: C }>, text: string } }} */
const usageLines = {
  UNSUPPORTED_COMMAND: {
    detail: { code: "UNSUPPORTED_COMMAND" },
    text: "Only `gh issue ...` and `gh pr ...` are supported.",
  },
  OPTION_NEEDS_VALUE: {
    detail: { code: "OPTION_NEEDS_VALUE", name: "--body" },
    text: "--body needs a value.",
  },
  BODY_UNREADABLE: {
    detail: {
      code: "BODY_UNREADABLE",
      file: "body.md",
      cause: new Error("gone"),
    },
    text: "Cannot read body.md: gone",
  },
};

/** @type {Finding} */
const local = {
  code: "LOCAL_ONLY_PATH",
  source: "body.md",
  line: 3,
  reference: ".scratch",
};
/** @type {Finding} */
const link = {
  code: "LINK_UNDECIDABLE",
  source: "body.md",
  line: 3,
  undecidable: undecidableLines.URL_UNPARSEABLE.undecidable,
};
const pathLine = "Local-only path in published text body.md:3: .scratch";
const linkLine = `Cannot tell where a link points in published text body.md:3: ${undecidableLines.URL_UNPARSEABLE.text}`;

/** @type {{ [C in PostOutcome["code"]]: { outcome: Extract<PostOutcome, { code: C }>, text: string }[] }} */
const outcomeLines = {
  USAGE: Object.values(usageLines).map(({ detail, text }) => ({
    outcome: { code: "USAGE", usage: detail },
    text: `${text}\nUsage: node scripts/gh-post.mjs <issue|pr> <subcommand> [gh arguments]\n`,
  })),
  LOCAL_ONLY: [
    {
      outcome: { code: "LOCAL_ONLY", findings: [local, link] },
      text: `${pathLine}\n${linkLine}\nNothing was posted. Readers cannot open Git-ignored paths: summarize the content in the text or link a committed file instead. Write a link that cannot be judged as a Markdown link with a plain repository path.\n`,
    },
  ],
  GH_NOT_RUN: [
    {
      outcome: {
        code: "GH_NOT_RUN",
        cause: Object.assign(new Error("spawnSync gh ENOENT"), {
          code: "ENOENT",
        }),
      },
      text: "Cannot run gh: spawnSync gh ENOENT\n",
    },
  ],
  GH_EXITED: [
    { outcome: { code: "GH_EXITED", status: 0, signal: null }, text: "" },
  ],
};

test("renders each undecidable link, usage refusal and finding as its text", () => {
  for (const { undecidable, text } of Object.values(undecidableLines))
    assert.equal(undecidableText(undecidable), text, undecidable.code);
  const reasons = Object.values(undecidableLines).map(({ text }) => text);
  assert.equal(new Set(reasons).size, reasons.length);

  for (const { outcome, text } of Object.values(outcomeLines).flat())
    assert.equal(renderOutcome(outcome), text, outcome.code);

  const usages = Object.values(usageLines).map(({ text }) => text);
  assert.equal(new Set(usages).size, usages.length);
  // 원인이 Error가 아닌 값이면 그 값의 글을 싣는다.
  assert.equal(
    renderOutcome({
      code: "USAGE",
      usage: { code: "BODY_UNREADABLE", file: "body.md", cause: "gone" },
    }),
    renderOutcome({
      code: "USAGE",
      usage: usageLines.BODY_UNREADABLE.detail,
    })
  );
});

test("maps a finished gh run to its outcome and exit code", () => {
  const error = Object.assign(new Error("spawnSync gh ENOENT"), {
    code: "ENOENT",
  });
  const notRun = ghOutcome({ error, status: null, signal: null });
  assert.deepEqual(notRun, { code: "GH_NOT_RUN", cause: error });
  assert.ok("cause" in notRun && notRun.cause === error);
  assert.equal(exitCodeOf(notRun), 2);

  const failed = ghOutcome({ status: 3, signal: null });
  assert.deepEqual(failed, { code: "GH_EXITED", status: 3, signal: null });
  assert.equal(exitCodeOf(failed), 3);

  const killed = ghOutcome({ status: null, signal: "SIGKILL" });
  assert.deepEqual(killed, {
    code: "GH_EXITED",
    status: null,
    signal: "SIGKILL",
  });
  assert.equal(exitCodeOf(killed), 1);

  const finished = ghOutcome({ status: 0, signal: null });
  assert.deepEqual(finished, { code: "GH_EXITED", status: 0, signal: null });
  assert.equal(exitCodeOf(finished), 0);

  assert.equal(
    exitCodeOf({ code: "USAGE", usage: { code: "UNSUPPORTED_COMMAND" } }),
    2
  );
  assert.equal(
    exitCodeOf({
      code: "LOCAL_ONLY",
      findings: [
        {
          code: "LOCAL_ONLY_PATH",
          source: "body.md",
          line: 1,
          reference: ".scratch",
        },
      ],
    }),
    1
  );
});

ownedTest("names a .git file without a gitdir line", "quick", async (owner) => {
  const dir = await owner.within(
    owner.make("babojubot-gh-post-"),
    "SCRIPT_TEST_FOLDER"
  );
  fs.writeFileSync(path.join(dir, ".git"), "not a pointer\n");
  assert.throws(
    () => loadContext(dir),
    (error) => {
      assert.ok(error instanceof GitFailure);
      assert.deepEqual(
        { name: error.name, code: error.code, detail: error.detail },
        {
          name: "GitFailure",
          code: "GITDIR_UNNAMED",
          detail: { code: "GITDIR_UNNAMED", file: path.join(dir, ".git") },
        }
      );
      return true;
    }
  );
});

ownedTest(
  "keeps a failed git command's exit and output",
  "quick",
  async (owner) => {
    const dir = await owner.within(
      owner.make("babojubot-gh-post-"),
      "SCRIPT_TEST_FOLDER"
    );
    fs.writeFileSync(path.join(dir, ".gitignore"), "");
    fs.mkdirSync(path.join(dir, ".git"));
    const gitArgs = [
      "for-each-ref",
      "--format=%(refname:lstrip=3)",
      "refs/remotes/origin",
    ];
    const direct = spawnSync(
      "git",
      ["for-each-ref", "--format=%(refname:lstrip=3)", "refs/remotes/origin"],
      {
        cwd: dir,
        encoding: "utf8",
        timeout: stageTierMs.step,
        killSignal: "SIGKILL",
      }
    );
    assert.deepEqual(
      { error: direct.error, signal: direct.signal },
      { error: undefined, signal: null }
    );
    assert.notEqual(direct.status, 0);
    assert.throws(
      () => loadContext(dir).knownRef("main"),
      (error) => {
        assert.ok(error instanceof GitFailure);
        assert.deepEqual(
          { name: error.name, code: error.code, detail: error.detail },
          {
            name: "GitFailure",
            code: "GIT_FAILED",
            detail: {
              code: "GIT_FAILED",
              args: gitArgs,
              status: direct.status,
              signal: direct.signal,
              stderr: direct.stderr.trim(),
            },
          }
        );
        return true;
      }
    );
  }
);

ownedTest(
  "keeps the exit and output of a git that could not judge an ignored path",
  "quick",
  async (owner) => {
    const dir = await owner.within(
      owner.make("babojubot-gh-post-"),
      "SCRIPT_TEST_FOLDER"
    );
    fs.writeFileSync(path.join(dir, ".gitignore"), "");
    fs.mkdirSync(path.join(dir, ".git"));
    const args = ["check-ignore", "--no-index", "-q", "docs"];
    const direct = spawnSync(
      "git",
      ["check-ignore", "--no-index", "-q", "docs"],
      {
        cwd: dir,
        encoding: "utf8",
        timeout: stageTierMs.step,
        killSignal: "SIGKILL",
      }
    );
    assert.deepEqual(
      { error: direct.error, signal: direct.signal },
      { error: undefined, signal: null }
    );
    assert.ok(direct.status !== 0 && direct.status !== 1, `${direct.status}`);
    assert.throws(
      () => loadContext(dir).isIgnored("docs"),
      (error) => {
        assert.ok(error instanceof GitFailure);
        assert.deepEqual(
          { name: error.name, code: error.code, detail: error.detail },
          {
            name: "GitFailure",
            code: "GIT_FAILED",
            detail: {
              code: "GIT_FAILED",
              args,
              status: direct.status,
              signal: null,
              stderr: direct.stderr.trim(),
            },
          }
        );
        return true;
      }
    );
  }
);
