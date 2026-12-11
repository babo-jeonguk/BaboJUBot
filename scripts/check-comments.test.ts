import assert from "node:assert/strict";
import { test } from "node:test";
import {
  annotations,
  checkComments,
  withoutDeleted,
} from "./check-comments.ts";
import {
  type CaseLine,
  historyLikeTexts,
  historyTexts,
  longRuns,
  separatorLikeTexts,
  separatorTexts,
  shortRuns,
} from "./comment-cases.ts";
import {
  CommentScanFailure,
  commentsIn,
  fileFormat,
} from "./comment-scanners.ts";

const repository = "babo-jeonguk/BaboJUBot";

/** `git ls-files -s -z`의 모양: `<mode> <oid> <stage>\t<path>`를 NUL로 잇는다. */
const listing = (...entries: [mode: string, path: string][]) =>
  entries
    .map(([mode, path]) => `${mode} ${"0".repeat(40)} 0\t${path}\0`)
    .join("");

const failureOf = (scan: () => unknown) => {
  try {
    scan();
  } catch (error) {
    if (error instanceof CommentScanFailure)
      return { code: error.code, path: error.path, line: error.line };
    throw error;
  }
  return assert.fail("the scan did not fail");
};

test("every tracked kind of file has a format, and an unknown one has none", () => {
  assert.deepEqual(
    [
      "packages/process/supervisor/src/main.rs",
      "packages/db/drizzle/0001_x.sql",
      "scripts/files/setup.sh",
      ".husky/pre-commit",
      "scripts/files/setup.ps1",
      "apps/web/src/index.css",
      "apps/web/index.html",
      "docker/runner/Dockerfile",
      "packages/process/supervisor/Cargo.toml",
      "packages/process/supervisor/Cargo.lock",
      ".gitignore",
      ".gitattributes",
      ".prettierignore",
      "packages/process/supervisor/protocol-vectors.txt",
      ".editorconfig",
      ".npmrc",
      "tsconfig.json",
      "package.json",
      ".lintstagedrc",
      ".prettierrc",
      ".github/workflows/scaffold.yml",
      "pnpm-lock.yaml",
      "scripts/a.ts",
      "apps/web/src/a.tsx",
      "eslint.config.js",
      "README.md",
      "LICENSE",
      "patches/embedded-postgres@18.6.0-beta.19.patch",
      "image.png",
      "Makefile",
    ].map((path) => [path, fileFormat(path)]),
    [
      ["packages/process/supervisor/src/main.rs", "rust"],
      ["packages/db/drizzle/0001_x.sql", "sql"],
      ["scripts/files/setup.sh", "shell"],
      [".husky/pre-commit", "shell"],
      ["scripts/files/setup.ps1", "powershell"],
      ["apps/web/src/index.css", "css"],
      ["apps/web/index.html", "html"],
      ["docker/runner/Dockerfile", "dockerfile"],
      ["packages/process/supervisor/Cargo.toml", "toml"],
      ["packages/process/supervisor/Cargo.lock", "toml"],
      [".gitignore", "hashline"],
      [".gitattributes", "hashline"],
      [".prettierignore", "hashline"],
      ["packages/process/supervisor/protocol-vectors.txt", "hashline"],
      [".editorconfig", "ini"],
      [".npmrc", "ini"],
      ["tsconfig.json", "jsonc"],
      ["package.json", "jsonc"],
      [".lintstagedrc", "jsonc"],
      [".prettierrc", "jsonc"],
      [".github/workflows/scaffold.yml", "yaml"],
      ["pnpm-lock.yaml", "yaml"],
      ["scripts/a.ts", "code"],
      ["apps/web/src/a.tsx", "code"],
      ["eslint.config.js", "code"],
      ["README.md", "no-comments"],
      ["LICENSE", "no-comments"],
      ["patches/embedded-postgres@18.6.0-beta.19.patch", "no-comments"],
      ["image.png", undefined],
      ["Makefile", undefined],
    ]
  );
});

/** 형식마다 공용 판정 표를 그 형식의 주석 표시로 적는다. `first`는 표의 첫 줄이 놓이는 파일 줄이다. */
const formats: {
  path: string;
  comment: (text: string) => string;
  code: string;
  wrap?: (body: string) => string;
  first: number;
}[] = [
  { path: "a.rs", comment: (t) => `// ${t}`, code: "let b = 1;", first: 1 },
  { path: "a.sql", comment: (t) => `-- ${t}`, code: "SELECT 1;", first: 1 },
  { path: "a.sh", comment: (t) => `# ${t}`, code: "echo b", first: 1 },
  { path: "a.ps1", comment: (t) => `# ${t}`, code: "$b = 1", first: 1 },
  {
    path: "a.css",
    comment: (t) => `/* ${t} */`,
    code: "a { color: red; }",
    first: 1,
  },
  {
    path: "Dockerfile",
    comment: (t) => `# ${t}`,
    code: "RUN true",
    wrap: (body) => `FROM alpine\n${body}`,
    first: 2,
  },
  { path: "a.toml", comment: (t) => `# ${t}`, code: "b = 1", first: 1 },
  { path: ".gitignore", comment: (t) => `# ${t}`, code: "dist/", first: 1 },
  { path: ".editorconfig", comment: (t) => `; ${t}`, code: "b = 1", first: 1 },
  {
    path: "tsconfig.json",
    comment: (t) => `// ${t}`,
    code: '"b": 1,',
    wrap: (body) => `{\n${body}\n"z": 0\n}`,
    first: 2,
  },
  { path: "a.yml", comment: (t) => `# ${t}`, code: "b: 1", first: 1 },
  {
    path: ".github/workflows/a.yml",
    comment: (t) => `# ${t}`,
    code: "echo b",
    wrap: (body) =>
      `jobs:\n  a:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: |\n${body.replace(/^/gm, "          ")}\n`,
    first: 6,
  },
];

const render = (
  format: (typeof formats)[number],
  lines: CaseLine[]
): string => {
  const body = lines
    .map((line) =>
      typeof line === "string"
        ? format.comment(line)
        : "code" in line
          ? format.code
          : ""
    )
    .join("\n");
  return format.wrap ? format.wrap(body) : `${body}\n`;
};

const findingsOf = (path: string, text: string) => {
  const { problems, failures } = checkComments(
    listing(["100644", path]),
    () => text,
    repository
  );
  assert.deepEqual(failures, [], path);
  return problems;
};

test("every format reports work history in a comment and passes look-alikes", () => {
  for (const format of formats) {
    for (const [shape, text] of Object.entries(historyTexts))
      assert.deepEqual(
        findingsOf(format.path, render(format, [text])),
        [{ path: format.path, line: format.first, kind: "history" }],
        `${format.path}: ${shape}`
      );
    for (const [shape, text] of Object.entries(historyLikeTexts))
      assert.deepEqual(
        findingsOf(format.path, render(format, [text])),
        [],
        `${format.path}: ${shape}`
      );
  }
});

test("every format reports a separator comment and passes arrows, negative values and flags", () => {
  for (const format of formats) {
    for (const [shape, text] of Object.entries(separatorTexts))
      assert.deepEqual(
        findingsOf(format.path, render(format, [text])),
        [{ path: format.path, line: format.first, kind: "separator" }],
        `${format.path}: ${shape}`
      );
    for (const [shape, text] of Object.entries(separatorLikeTexts))
      assert.deepEqual(
        findingsOf(format.path, render(format, [text])),
        [],
        `${format.path}: ${shape}`
      );
  }
});

test("every format counts a run of comments by lines of 120 characters, up to three", () => {
  for (const format of formats) {
    for (const [shape, run] of Object.entries(longRuns))
      assert.deepEqual(
        findingsOf(format.path, render(format, run.lines)),
        [
          {
            path: format.path,
            line: format.first,
            kind: "tooLong",
            count: run.count,
          },
        ],
        `${format.path}: ${shape}`
      );
    for (const [shape, lines] of Object.entries(shortRuns))
      assert.deepEqual(
        findingsOf(format.path, render(format, lines)),
        [],
        `${format.path}: ${shape}`
      );
  }
});

const scan = (path: string, lines: string[]) =>
  commentsIn(path, `${lines.join("\n")}\n`);

test("shell: a # starts a comment only after a blank or an operator, and never in quotes, ${#…}, $# or a heredoc", () => {
  assert.deepEqual(
    scan("a.sh", [
      "#!/bin/sh",
      'echo "#1" # real',
      "echo '#' ${#arr[@]} $# x#y",
      "cat <<EOF",
      "# not a comment",
      "EOF",
      "cat <<-'END'",
      "\t# not either",
      "\tEND",
      "a=1;# after an operator",
      "# last",
    ]),
    [
      { line: 2, endLine: 2, lines: [" real"] },
      { line: 10, endLine: 10, lines: [" after an operator"] },
      { line: 11, endLine: 11, lines: [" last"] },
    ]
  );
});

test("shell: substitutions, arithmetic and quoted or escaped heredoc tags are read as the shell reads them", () => {
  assert.deepEqual(
    scan("a.sh", [
      'x="$(echo "a # b")"',
      "y=$((1 << n))",
      "cat <<'END.TXT'",
      "# not a comment",
      "END.TXT",
      "cat <<\\EOF",
      "# not either",
      "EOF",
      "z=$(echo a # inside a substitution",
      ")",
      "w=`echo b`  # after backticks",
    ]),
    [
      { line: 9, endLine: 9, lines: [" inside a substitution"] },
      { line: 11, endLine: 11, lines: [" after backticks"] },
    ]
  );
});

test("a comment written against its marker is judged with the marker", () => {
  const cases: [path: string, text: string, line: number, kind: string][] = [
    ["a.sh", "#270 fix\n", 1, "history"],
    ["a.sh", "###\n", 1, "separator"],
    ["a.ps1", "#270 fix\n", 1, "history"],
    ["a.toml", "###\n", 1, "separator"],
    [".gitignore", "#270 fix\n", 1, "history"],
    [".editorconfig", "#270 fix\n", 1, "history"],
    ["a.yml", "###\n", 1, "separator"],
    ["Dockerfile", "FROM alpine\n#270 fix\n", 2, "history"],
    ["a.sql", "----\n", 1, "separator"],
    [
      ".github/workflows/a.yml",
      "jobs:\n  a:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: |\n          #270 fix\n",
      6,
      "history",
    ],
  ];
  for (const [path, text, line, kind] of cases)
    assert.deepEqual(findingsOf(path, text), [{ path, line, kind }], path);
});

test("Rust: comments outside raw strings, strings and char literals, nested blocks and doc comments", () => {
  assert.deepEqual(
    scan("a.rs", [
      'let s = r#"// not "quoted""#;',
      "fn f<'a>(x: &'a str) {} // after lifetimes",
      "let c = '\\''; let b = b'#'; let q = '\"';",
      "/* outer /* inner */ still */ let x = 1;",
      "/// doc",
      "//! inner doc",
      'let u = "a // b \\" // c";',
    ]),
    [
      { line: 2, endLine: 2, lines: [" after lifetimes"] },
      { line: 4, endLine: 4, lines: ["outer /* inner */ still "] },
      { line: 5, endLine: 5, lines: [" doc"] },
      { line: 6, endLine: 6, lines: [" inner doc"] },
    ]
  );
});

test("SQL: comments outside quotes, E-strings and dollar quotes and nested blocks; only the exact migration breakpoint is the migrator's", () => {
  assert.deepEqual(
    scan("a.sql", [
      "SELECT '--not', \"a--b\" FROM t; -- real",
      "SELECT $$ -- not $$, $tag$ -- not $tag$, E'it\\'s -- no';",
      "SELECT 1;--> statement-breakpoint",
      "/* a /* b */ c */ SELECT 1;",
      "--> statement-breakpoint and a note",
    ]),
    [
      { line: 1, endLine: 1, lines: [" real"] },
      { line: 4, endLine: 4, lines: ["a /* b */ c "] },
      { line: 5, endLine: 5, lines: ["--> statement-breakpoint and a note"] },
    ]
  );
});

test("PowerShell: line and block comments outside quotes, here-strings and backtick escapes", () => {
  assert.deepEqual(
    scan("a.ps1", [
      '$a = "x # not" # real',
      "$b = 'it''s # not'",
      '$c = @"',
      "# not in a here-string",
      '"@',
      "<# block",
      "   comment #>",
      '$d = "a`"b # not"',
      'Write-Host a`" # after an escaped quote',
    ]),
    [
      { line: 1, endLine: 1, lines: [" real"] },
      { line: 6, endLine: 7, lines: ["block", "comment "] },
      { line: 9, endLine: 9, lines: [" after an escaped quote"] },
    ]
  );
});

test("CSS and HTML: block comments outside strings and attribute values", () => {
  assert.deepEqual(
    scan("a.css", [
      'a { content: "/* not */"; } /* real */',
      "b { background: url(x.png); }",
    ]),
    [{ line: 1, endLine: 1, lines: ["real "] }]
  );
  assert.deepEqual(
    scan("a.html", [
      '<p title="<!-- not -->">x</p> <!-- real -->',
      "<textarea><!-- text --></textarea><title><!-- text --></title>",
    ]),
    [{ line: 1, endLine: 1, lines: ["real "] }]
  );
});

test("Dockerfile: parser directives at the top are not comments; line comments and shell comments in RUN are", () => {
  assert.deepEqual(
    scan("Dockerfile", [
      "# syntax=docker/dockerfile:1",
      "# real",
      "FROM alpine",
      'RUN echo "# not" \\',
      "  # inside",
      "  && echo b # shell comment",
      'RUN ["echo", "# exec form"]',
      "# escape=`",
      "CMD echo a # cmd",
      "ENTRYPOINT echo b # entrypoint",
      "HEALTHCHECK --interval=5s CMD echo c # healthcheck",
      "ONBUILD RUN echo d # onbuild",
      'CMD ["echo", "# exec form"]',
    ]),
    [
      { line: 2, endLine: 2, lines: [" real"] },
      { line: 5, endLine: 5, lines: [" inside"] },
      { line: 6, endLine: 6, lines: [" shell comment"] },
      { line: 8, endLine: 8, lines: [" escape=`"] },
      { line: 9, endLine: 9, lines: [" cmd"] },
      { line: 10, endLine: 10, lines: [" entrypoint"] },
      { line: 11, endLine: 11, lines: [" healthcheck"] },
      { line: 12, endLine: 12, lines: [" onbuild"] },
    ]
  );
});

test("TOML, hash-line and INI files: comments outside strings and escapes", () => {
  assert.deepEqual(
    scan("a.toml", [
      'a = "# not" # real',
      "b = '''",
      "# not",
      "'''",
      "c = 'x#y'",
    ]),
    [{ line: 1, endLine: 1, lines: [" real"] }]
  );
  assert.deepEqual(scan(".gitignore", ["dist/", "# real", "\\#not"]), [
    { line: 2, endLine: 2, lines: [" real"] },
  ]);
  assert.deepEqual(
    scan(".editorconfig", ["root = true", "; semi", "# hash", "key = a ; b"]),
    [
      { line: 2, endLine: 2, lines: [" semi"] },
      { line: 3, endLine: 3, lines: [" hash"] },
    ]
  );
});

test("JSON with comments: line and block comments outside strings, under any root value", () => {
  assert.deepEqual(
    scan("tsconfig.json", ['{ "a": "// not", // real', ' /* b */ "c": 1 }']),
    [
      { line: 1, endLine: 1, lines: [" real"] },
      { line: 2, endLine: 2, lines: ["b "] },
    ]
  );
  assert.deepEqual(scan("a.json", ["[1, // one", '"two"]']), [
    { line: 1, endLine: 1, lines: [" one"] },
  ]);
});

test("YAML: comments outside strings and block scalars, and shell comments in each workflow run by the shell of its runner", () => {
  assert.deepEqual(
    scan(".github/workflows/a.yml", [
      'a: "# not"',
      "b: |",
      "  # not in a block scalar",
      "c: x # real",
      "jobs:",
      "  linux:",
      "    runs-on: ubuntu-24.04",
      "    steps:",
      "      - run: |",
      '          echo "#1" # shell real',
      "          echo done",
      "      - run: |",
      '          echo "#1" # shell real',
      "  windows:",
      "    runs-on: windows-latest",
      "    steps:",
      "      - run: |",
      '          $a = "x`" # not" # pwsh real',
      "      - shell: bash",
      "        run: echo '#' # bash real",
    ]),
    [
      { line: 4, endLine: 4, lines: [" real"] },
      { line: 10, endLine: 10, lines: [" shell real"] },
      { line: 13, endLine: 13, lines: [" shell real"] },
      { line: 18, endLine: 18, lines: [" pwsh real"] },
      { line: 20, endLine: 20, lines: [" bash real"] },
    ]
  );
  assert.deepEqual(
    scan(".github/workflows/b.yml", [
      "jobs:",
      "  reuse:",
      "    uses: ./.github/workflows/a.yml",
    ]),
    []
  );
  assert.deepEqual(
    scan(".github/workflows/c.yml", [
      "x: &j",
      "  runs-on: ubuntu-24.04",
      "  steps: &s",
      "    - run: |",
      "        echo a # shared",
      "jobs:",
      "  a: *j",
      "  b:",
      "    runs-on: windows-latest",
      "    steps: *s",
    ]),
    [{ line: 5, endLine: 5, lines: [" shared"] }]
  );
  assert.deepEqual(
    scan(".github/actions/setup/action.yml", [
      "runs:",
      "  using: composite",
      "  steps:",
      "    - shell: bash",
      "      run: |",
      "        echo a # composite",
    ]),
    [{ line: 6, endLine: 6, lines: [" composite"] }]
  );
});

test("a scan fails at the line of a shape it cannot read instead of passing it", () => {
  const cases: [path: string, lines: string[], code: string, line: number][] = [
    ["a.sh", ["echo ok", "echo 'open"], "UNCLOSED", 2],
    ["a.sh", ["echo ok", 'echo "open'], "UNCLOSED", 2],
    ["a.sh", ["cat <<EOF", "never ends"], "UNCLOSED", 1],
    ["a.sh", ["echo $'a\\'b' # c"], "UNSUPPORTED_SHAPE", 1],
    ["a.rs", ["let a = 1;", "/* open"], "UNCLOSED", 2],
    ["a.rs", ['let s = "open'], "UNCLOSED", 1],
    ["a.rs", ['let s = r#"open"'], "UNCLOSED", 1],
    ["a.sql", ["SELECT 1;", "/* a /* b */"], "UNCLOSED", 2],
    ["a.sql", ["SELECT $x$ open"], "UNCLOSED", 1],
    ["a.ps1", ['$a = @"', "never ends"], "UNCLOSED", 1],
    ["a.ps1", ["<# open"], "UNCLOSED", 1],
    ["a.css", ["a { background: url(a/*b); }"], "UNSUPPORTED_SHAPE", 1],
    ["a.css", ["/* open"], "UNCLOSED", 1],
    ["a.html", ["<!-- open"], "UNCLOSED", 1],
    ["a.html", ["<script>let a = 1;</script>"], "UNSUPPORTED_SHAPE", 1],
    [
      "Dockerfile",
      ["FROM alpine", "RUN <<EOF", "echo a", "EOF"],
      "UNSUPPORTED_SHAPE",
      2,
    ],
    [
      "Dockerfile",
      ["FROM alpine", "COPY <<EOF /x", "# body", "EOF"],
      "UNSUPPORTED_SHAPE",
      2,
    ],
    ["a.toml", ['a = """', "open"], "UNCLOSED", 1],
    ["tsconfig.json", ["{ /* open"], "UNPARSABLE", 1],
    ["a.json", ['{ "a": "open', "}"], "UNPARSABLE", 1],
    ["a.yml", ["a: [b"], "UNPARSABLE", 1],
    [
      ".github/workflows/a.yml",
      [
        "jobs:",
        "  a:",
        "    runs-on: ${{ matrix.os }}",
        "    steps:",
        "      - run: echo a # b",
      ],
      "UNSUPPORTED_SHAPE",
      5,
    ],
    [
      ".github/workflows/a.yml",
      [
        "jobs:",
        "  a:",
        "    runs-on: ubuntu-24.04",
        "    steps:",
        "      - shell: python",
        "        run: print(1) # b",
      ],
      "UNSUPPORTED_SHAPE",
      6,
    ],
    [
      ".github/workflows/a.yml",
      [
        "jobs:",
        "  a:",
        "    runs-on: ubuntu-24.04",
        "    steps:",
        "      - run: >",
        "          echo a # b",
      ],
      "UNSUPPORTED_SHAPE",
      5,
    ],
    [
      ".github/workflows/a.yml",
      [
        "jobs:",
        "  a:",
        "    runs-on: ubuntu-24.04",
        "    steps:",
        "      run: echo a",
      ],
      "UNSUPPORTED_SHAPE",
      5,
    ],
    [
      ".github/workflows/a.yml",
      [
        "x: &j",
        "  runs-on: ubuntu-24.04",
        "jobs:",
        "  a:",
        "    <<: *j",
        "    steps:",
        "      - run: echo a",
      ],
      "UNSUPPORTED_SHAPE",
      5,
    ],
    [
      ".github/actions/setup/action.yml",
      ["runs:", "  using: composite", "  steps:", "    - run: echo a"],
      "UNSUPPORTED_SHAPE",
      4,
    ],
  ];
  for (const [path, lines, code, line] of cases)
    assert.deepEqual(
      failureOf(() => scan(path, lines)),
      { code, path, line },
      `${path}: ${lines.join(" / ")}`
    );
});

test("the check skips code, links and files without comments, fails on an unknown format, and reports by path and line", () => {
  const files: Record<string, string> = {
    "b.rs": "// 이 값은 30초다(#270).\nlet a = 1;\n",
    "a.sql": "-- ==========\nSELECT 1;\n-- ok\n-- 줄 2\n-- 줄 3\n-- 줄 4\n",
    "c.sh": "echo 'open\n",
    "README.md": "<!-- #270 -->\n",
    "x.ts": "// #270\n",
  };
  const read = (path: string) => {
    const text = files[path];
    if (text === undefined) assert.fail(`read ${path}`);
    return text;
  };
  assert.deepEqual(
    checkComments(
      listing(
        ["100644", "b.rs"],
        ["100644", "a.sql"],
        ["100755", "c.sh"],
        ["100644", "README.md"],
        ["100644", "x.ts"],
        ["120000", "link.rs"],
        ["160000", "vendor/sub"],
        ["100644", "Makefile"]
      ),
      read,
      repository
    ),
    {
      checked: 3,
      problems: [
        { path: "a.sql", line: 1, kind: "separator" },
        { path: "a.sql", line: 3, kind: "tooLong", count: 4 },
        { path: "b.rs", line: 1, kind: "history" },
      ],
      failures: [
        { path: "Makefile", line: 1, code: "UNKNOWN_FORMAT" },
        { path: "c.sh", line: 1, code: "UNCLOSED" },
      ],
    }
  );
});

test("files deleted from the work tree leave the listing", () => {
  assert.equal(
    withoutDeleted(
      listing(["100644", "a.sh"], ["100644", "b c.sh"], ["100644", "d.sh"]),
      "b c.sh\0d.sh\0"
    ),
    listing(["100644", "a.sh"])
  );
});

test("the check fails when it is given no file", () => {
  assert.deepEqual(
    checkComments("", () => assert.fail("read"), repository),
    {
      checked: 0,
      problems: [],
      failures: [{ path: ".", line: 1, code: "NO_FILES" }],
    }
  );
});

test("each finding becomes one error annotation titled by its kind", () => {
  assert.deepEqual(
    annotations({
      checked: 2,
      problems: [
        { path: "a.sql", line: 3, kind: "tooLong", count: 4 },
        { path: "b.rs", line: 1, kind: "history" },
      ],
      failures: [{ path: "c.sh", line: 2, code: "UNCLOSED" }],
    }).map((line) => line.slice(0, line.indexOf("::", 2))),
    [
      "::error file=a.sql,line=3,title=comment tooLong",
      "::error file=b.rs,line=1,title=comment history",
      "::error file=c.sh,line=2,title=comment scan UNCLOSED",
    ]
  );
});
