import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  findLocalOnlyReferences,
  loadContext,
  postToGitHub,
} from "./gh-post.mjs";
import { ownedTest } from "@babojubot/process/owned-test";
import { stageTierMs } from "@babojubot/process/test-support";

const repository = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

const unknownRef =
  "a link to a GitHub branch or commit not known here (write it with a full commit SHA or an origin branch name)";
const ambiguousRef =
  "a link to a GitHub ref that splits the path more than one way (write it with a full commit SHA or an origin branch name)";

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

async function createFixture(owner) {
  const fixture = await owner.within(
    owner.make("babojubot-gh-post-"),
    "SCRIPT_TEST_FOLDER"
  );
  for (const relative of [
    ".gitignore",
    "scripts/gh-post.mjs",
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

async function withFixture(owner, run) {
  return run(await createFixture(owner));
}

ownedTest(
  "published text rejects references readers cannot open",
  "quick",
  async (owner) => {
    await withFixture(owner, (fixture) => {
      const context = loadContext(fixture);
      const rejected = [
        "근거는 `.scratch/reference-cache/issue-1/`에 있다.",
        "증거는 .scratch/chaos/<timestamp>/ 에 남긴다",
        `원문은 ${fixture}/.scratch/run/log.md 에 있다`,
        "[보고서](playwright-report/index.html)",
        "[trace](./test-results/a/trace.zip)",
        "https://github.com/acme/demo/blob/main/test-results/a/trace.zip",
        "[캐시](https://github.com/Acme/Demo/tree/main/.scratch/reference-cache/issue-1)",
        "[브랜치 파일](https://github.com/acme/demo/blob/fix/1-x/data/a.md)",
        // 참조식 링크 정의(CommonMark §4.7)도 링크다.
        "[보고서][r]\n\n[r]: playwright-report/index.html",
        "[trace]: ./test-results/a/trace.zip",
        '<a href="playwright-report/index.html">보고서</a>',
      ];
      for (const text of rejected)
        assert.notEqual(
          findLocalOnlyReferences(text, context).length,
          0,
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
        { line: 3, reference: "playwright-report/index.html" },
      ]);
    });
  }
);

ownedTest(
  "each finding names the line and the reference",
  "quick",
  async (owner) => {
    await withFixture(owner, (fixture) => {
      const [finding] = findLocalOnlyReferences(
        "첫 줄\n자세한 건 `.scratch/x.md` 참고",
        loadContext(fixture)
      );
      assert.ok(finding && "reference" in finding, "no path finding");
      assert.equal(finding.line, 2);
      assert.match(finding.reference, /\.scratch/);
    });
  }
);

function post(fixture, args, { stdin = "" } = {}) {
  const calls = [];
  const errors = [];
  const status = postToGitHub(args, {
    context: loadContext(fixture),
    cwd: fixture,
    readStdin: () => stdin,
    runGh: (ghArgs, input) => {
      calls.push({ args: ghArgs, input });
      return 0;
    },
    report: (message) => errors.push(message),
  });
  return { status, calls, errors: errors.join("\n") };
}

ownedTest("a clean body is passed to gh unchanged", "quick", async (owner) => {
  await withFixture(owner, (fixture) => {
    fs.writeFileSync(path.join(fixture, "body.md"), "결과를 요약했다.\n");
    const args = ["issue", "comment", "12", "--body-file", "body.md"];
    const { status, calls } = post(fixture, args);
    assert.equal(status, 0);
    assert.deepEqual(calls, [{ args, input: undefined }]);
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
      const { status, calls, errors } = post(fixture, [
        "issue",
        "comment",
        "12",
        "--body-file",
        "body.md",
      ]);
      assert.equal(status, 1);
      assert.deepEqual(calls, []);
      assert.match(errors, /body\.md:3/);
      assert.match(errors, /\.scratch/);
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
          "a link path with space at either end",
          " playwright-report/index.html",
        ],
        [
          "[trace](test-results/a%09trace.zip)",
          "a link path with a control character",
          "test-results/a%09trace.zip",
        ],
        [
          "[trace](test-results\\a\\trace.zip)",
          "a link path with a backslash",
          "test-results\\a\\trace.zip",
        ],
        [
          "[trace](//github.com/acme/demo/blob/main/test-results/a/trace.zip)",
          "a link path that starts with //",
          "//github.com/acme/demo/blob/main/test-results/a/trace.zip",
        ],
        [
          "[보고서](docs/../playwright-report/index.html)",
          "a link path with a .. segment",
          "docs/../playwright-report/index.html",
        ],
        [
          "[밖](../../outside.md)",
          "a link path with a .. segment",
          "../../outside.md",
        ],
        [
          "[trace](./test-results:a/trace.zip)",
          "a link path with a colon",
          "./test-results:a/trace.zip",
        ],
        [
          "https://github.com/acme/demo/blob/main/test-results%5Ca%5Ctrace.zip",
          "a link path with a backslash",
          "https://github.com/acme/demo/blob/main/test-results%5Ca%5Ctrace.zip",
        ],
        [
          "[문서](docs/%E0%A4%A.md)",
          "a link path with invalid percent-encoding",
          "docs/%E0%A4%A.md",
        ],
        [
          "https://github.com/acme/demo/blob/main/docs/%E0%A4%A.md",
          "a link path with invalid percent-encoding",
          "https://github.com/acme/demo/blob/main/docs/%E0%A4%A.md",
        ],
        [
          "https://github.com/acme/demo/blob/no-such-ref/docs/a.md",
          unknownRef,
          "https://github.com/acme/demo/blob/no-such-ref/docs/a.md",
        ],
        [
          "[주소](<https://[github.com/acme/demo>)",
          "a link address the URL parser cannot read",
          "https://[github.com/acme/demo",
        ],
      ];
      for (const [text, reason, url] of cases)
        assert.deepEqual(
          findLocalOnlyReferences(text, context),
          [{ line: 1, undecidable: `${reason}: ${url}` }],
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
      for (const [url, reason] of [
        [file("origin/main", "docs/a.md"), unknownRef],
        [file("refs/remotes/origin/main", "docs/a.md"), unknownRef],
        [file("ORIG_HEAD", "docs/a.md"), unknownRef],
        [file("HEAD", "docs/a.md"), unknownRef],
        [file("local-only", "docs/a.md"), unknownRef],
        [file(head.slice(0, 7), "docs/a.md"), unknownRef],
        [file(unpushed, "docs/a.md"), unknownRef],
        [file(head, "x/docs/a.md"), ambiguousRef],
      ])
        assert.deepEqual(
          findLocalOnlyReferences(url, context),
          [{ line: 1, undecidable: `${reason}: ${url}` }],
          url
        );
      // 태그 fix는 ref가 아니므로 origin 브랜치 fix/1-x로 경로(data/a.md)를 정한다.
      for (const url of [
        file("fix/1-x", "data/a.md"),
        file(head, "test-results/a/trace.zip"),
      ])
        assert.deepEqual(
          findLocalOnlyReferences(url, context),
          [{ line: 1, reference: url }],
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
          line: 1,
          undecidable: `a link to GitHub while this checkout has no GitHub origin: ${url}`,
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
      const { status, calls, errors } = post(fixture, [
        "issue",
        "comment",
        "12",
        "--body-file",
        "body.md",
      ]);
      assert.equal(status, 1);
      assert.deepEqual(calls, []);
      assert.match(
        errors,
        /Cannot tell where a link points in published text body\.md:3: href in raw HTML \(write the link in Markdown\)$/m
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
      const cases = [
        ["issue", "comment", "1", "--body", "see .scratch/x"],
        ["issue", "comment", "1", "-b", "see .scratch/x"],
        ["issue", "comment", "1", "--body=see .scratch/x"],
        ["issue", "create", "--title", "fix .scratch/x", "--body", "ok"],
        ["pr", "create", "-t", "fix .scratch/x", "-b", "ok"],
        ["pr", "edit", "3", "-F", "bad.md"],
        ["pr", "review", "3", "--comment", "--body-file=bad.md"],
        ["issue", "close", "1", "--comment", "see .scratch/x"],
        ["pr", "close", "1", "-c", "see .scratch/x"],
        ["pr", "merge", "1", "--subject", "fix .scratch/x"],
      ];
      for (const args of cases) {
        const { status, calls } = post(fixture, args);
        assert.equal(status, 1, `expected rejection: ${args.join(" ")}`);
        assert.deepEqual(calls, []);
      }
    });
  }
);

ownedTest(
  "a body read from stdin is checked and handed to gh",
  "quick",
  async (owner) => {
    await withFixture(owner, (fixture) => {
      const args = ["pr", "comment", "3", "--body-file", "-"];
      const clean = post(fixture, args, { stdin: "요약만 남긴다.\n" });
      assert.equal(clean.status, 0);
      assert.deepEqual(clean.calls, [{ args, input: "요약만 남긴다.\n" }]);

      const dirty = post(fixture, args, { stdin: "원문은 .scratch/x\n" });
      assert.equal(dirty.status, 1);
      assert.deepEqual(dirty.calls, []);
    });
  }
);

ownedTest("usage errors do not reach gh", "quick", async (owner) => {
  await withFixture(owner, (fixture) => {
    for (const args of [
      [],
      ["api", "repos/acme/demo/issues/1/comments", "-f", "body=x"],
      ["issue", "comment", "1", "--body-file", "missing.md"],
      ["issue", "comment", "1", "--body"],
    ]) {
      const { status, calls } = post(fixture, args);
      assert.equal(status, 2, `expected usage error: ${args.join(" ")}`);
      assert.deepEqual(calls, []);
    }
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
      assert.ifError(result.error);
      assert.equal(result.signal, null, result.stderr);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /\.scratch/);
      assert.doesNotMatch(result.stderr, /ENOENT/);
    });
  }
);
