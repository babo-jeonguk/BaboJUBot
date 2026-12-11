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
  type CommentFormat,
  CommentScanFailure,
  commentSyntax,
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
      ["packages/process/supervisor/protocol-vectors.txt", "text"],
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

/**
 * 형식마다 그 형식의 파일 하나: 주석 사이의 코드 줄, 주석을 넣는 틀, 표의 첫 줄이 놓이는 파일 줄, 코드 뒤에 주석을 둘 수 있는지.
 * `syntax`는 주석 표시를 가져오는 형식이다(workflow `run` 안은 셸·PowerShell).
 */
type Fixture = {
  path: string;
  code: string;
  wrap?: (body: string) => string;
  first: number;
  trailing: boolean;
  syntax?: CommentFormat;
};

const inRun = (body: string) =>
  `jobs:\n  a:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: |\n${body.replace(/^/gm, "          ")}\n`;

const fixtures = {
  rust: [{ path: "a.rs", code: "let b = 1;", first: 1, trailing: true }],
  sql: [{ path: "a.sql", code: "SELECT 1;", first: 1, trailing: true }],
  shell: [{ path: "a.sh", code: "echo b", first: 1, trailing: true }],
  powershell: [{ path: "a.ps1", code: "$b = 1", first: 1, trailing: true }],
  css: [{ path: "a.css", code: "a { color: red; }", first: 1, trailing: true }],
  html: [{ path: "a.html", code: "<p>b</p>", first: 1, trailing: true }],
  dockerfile: [
    {
      path: "Dockerfile",
      code: "RUN true",
      wrap: (body) => `FROM alpine\n${body}\n`,
      first: 2,
      trailing: true,
    },
  ],
  toml: [{ path: "a.toml", code: "b = 1", first: 1, trailing: true }],
  hashline: [{ path: ".gitignore", code: "dist/", first: 1, trailing: false }],
  ini: [{ path: ".editorconfig", code: "b = 1", first: 1, trailing: false }],
  text: [{ path: "a.txt", code: "ok 1", first: 1, trailing: true }],
  jsonc: [
    {
      path: "tsconfig.json",
      code: '"b": 1,',
      wrap: (body) => `{\n${body}\n"z": 0\n}\n`,
      first: 2,
      trailing: true,
    },
  ],
  yaml: [
    { path: "a.yml", code: "- b", first: 1, trailing: true },
    {
      path: ".github/workflows/a.yml",
      code: "echo b",
      wrap: inRun,
      first: 6,
      trailing: true,
      syntax: "shell",
    },
    {
      path: ".github/workflows/b.yml",
      code: "$b = 1",
      wrap: inRun,
      first: 6,
      trailing: true,
      syntax: "powershell",
    },
  ],
} satisfies Record<CommentFormat, Fixture[]>;

/** 형식의 파일 하나를 그 형식의 표시마다 줄 머리·코드 뒤에, 표시 뒤에 띄우거나 표시에 붙여 쓰는 모양으로 적는다. */
type Writing = Fixture & { style: string; comment: (text: string) => string };

const writings: Writing[] = Object.values(fixtures).flatMap(
  (formatFixtures: Fixture[]) =>
    formatFixtures.flatMap((fixture) => {
      const syntax = commentSyntax[fixture.syntax ?? formatOf(fixture.path)];
      const shapes = [
        ...syntax.line.map((open) => ({ open, close: "" })),
        ...syntax.block.map(([open, close]) => ({ open, close })),
      ];
      const leads = fixture.trailing ? ["", `${fixture.code} `] : [""];
      return leads.flatMap((lead) =>
        [" ", ""].flatMap((gap) =>
          shapes.map(({ open, close }) => {
            const comment = (text: string) =>
              `${lead}${open}${gap}${text}${close && `${gap}${close}`}`;
            return { ...fixture, style: comment("…"), comment };
          })
        )
      );
    })
);

function formatOf(path: string): CommentFormat {
  const format = fileFormat(path);
  if (format === undefined || format === "code" || format === "no-comments")
    return assert.fail(`${path} has no comment format`);
  return format;
}

test("every comment format has a file the shared cases are written into", () => {
  assert.deepEqual(
    Object.keys(fixtures).sort(),
    Object.keys(commentSyntax).sort()
  );
  for (const [format, formatFixtures] of Object.entries(fixtures))
    for (const fixture of formatFixtures)
      assert.equal(formatOf(fixture.path), format, fixture.path);
});

const render = (writing: Writing, lines: CaseLine[]): string => {
  const body = lines
    .map((line) =>
      typeof line === "string"
        ? writing.comment(line)
        : "code" in line
          ? writing.code
          : ""
    )
    .join("\n");
  return writing.wrap ? writing.wrap(body) : `${body}\n`;
};

const named = (writing: Writing, shape: string) =>
  `${writing.path} ${JSON.stringify(writing.style)}: ${shape}`;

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
  for (const writing of writings) {
    for (const [shape, text] of Object.entries(historyTexts))
      assert.deepEqual(
        findingsOf(writing.path, render(writing, [text])),
        [{ path: writing.path, line: writing.first, kind: "history" }],
        named(writing, shape)
      );
    for (const [shape, text] of Object.entries(historyLikeTexts))
      assert.deepEqual(
        findingsOf(writing.path, render(writing, [text])),
        [],
        named(writing, shape)
      );
  }
});

test("every format reports a separator comment and passes arrows, negative values and flags", () => {
  for (const writing of writings) {
    for (const [shape, text] of Object.entries(separatorTexts))
      assert.deepEqual(
        findingsOf(writing.path, render(writing, [text])),
        [{ path: writing.path, line: writing.first, kind: "separator" }],
        named(writing, shape)
      );
    for (const [shape, text] of Object.entries(separatorLikeTexts))
      assert.deepEqual(
        findingsOf(writing.path, render(writing, [text])),
        [],
        named(writing, shape)
      );
  }
});

test("every format counts a run of comments by lines of 120 characters, up to three", () => {
  for (const writing of writings) {
    for (const [shape, run] of Object.entries(longRuns))
      assert.deepEqual(
        findingsOf(writing.path, render(writing, run.lines)),
        [
          {
            path: writing.path,
            line: writing.first,
            kind: "tooLong",
            count: run.count,
          },
        ],
        named(writing, shape)
      );
    for (const [shape, lines] of Object.entries(shortRuns))
      assert.deepEqual(
        findingsOf(writing.path, render(writing, lines)),
        [],
        named(writing, shape)
      );
  }
});

const scan = (path: string, lines: string[]) =>
  commentsIn(path, `${lines.join("\n")}\n`);

test("shell, PowerShell, Dockerfile and plain text take every marker to its line end wherever it is, and drop a marker inside one already taken", () => {
  assert.deepEqual(
    scan("a.sh", [
      "#!/bin/sh",
      'echo "#1" # real',
      "cat <<EOF",
      "# in a heredoc",
      "EOF",
      "x=${#arr[@]} $#",
    ]),
    [
      { line: 2, endLine: 2, marker: "#", lines: ['1" # real'] },
      { line: 4, endLine: 4, marker: "#", lines: [" in a heredoc"] },
      { line: 6, endLine: 6, marker: "#", lines: ["arr[@]} $#"] },
    ]
  );
  assert.deepEqual(
    scan("a.ps1", [
      '$a = "x # y"',
      "<# block",
      "   still #>",
      "$b = 1 <# never closed",
    ]),
    [
      { line: 1, endLine: 1, marker: "#", lines: [' y"'] },
      { line: 2, endLine: 3, lines: ["block", "still "] },
      { line: 4, endLine: 4, lines: ["never closed", ""] },
    ]
  );
  assert.deepEqual(
    scan("Dockerfile", [
      "FROM alpine",
      'RUN ["echo", "#1"]',
      "RUN echo a # PR \\",
      "12 fix",
    ]),
    [
      { line: 2, endLine: 2, marker: "#", lines: ['1"]'] },
      { line: 3, endLine: 4, marker: "#", lines: [" PR 12 fix"] },
    ]
  );
  assert.deepEqual(scan("a.txt", ["ok 1 # PR 12", "# 머리"]), [
    { line: 1, endLine: 1, marker: "#", lines: [" PR 12"] },
    { line: 2, endLine: 2, marker: "#", lines: [" 머리"] },
  ]);
});

test("formats read broadly report a comment the shell, Docker, PowerShell, HTML or a workflow would read, inside strings, heredocs, substitutions and quotes", () => {
  const cases: [path: string, lines: string[], line: number][] = [
    ["a.sh", ["((echo a) # PR 12", ")"], 1],
    ["a.sh", ["x=$((echo a); echo b # PR 12", ")"], 1],
    ["a.sh", ["x=${y:-'}'}", "# PR 12", "# don't stop"], 2],
    ["a.sh", ["x=${y//'}'/z}", "# PR 12", "# don't stop"], 2],
    ["a.sh", ['x=${y:-"}"}', "# PR 12", '# a " b'], 2],
    ["a.sh", ["x=${y:-$(echo a # PR 12", ")}"], 1],
    ["a.sh", ['x="$(case $y in', "a) echo 1 ;; # PR 12", 'esac)"'], 2],
    ["Dockerfile", ["FROM alpine", "RUN [ -f /x ] && echo ok # PR 12"], 2],
    ["Dockerfile", ["FROM alpine", 'CMD [ "$A" = 1 ] || exit 1 # PR 12'], 2],
    ["Dockerfile", ["FROM alpine", "ENTRYPOINT [[ -n x ]] && run # PR 12"], 2],
    ["Dockerfile", ["FROM alpine", 'RUN ["echo", "a"] # PR 12'], 2],
    [
      "Dockerfile",
      ["FROM alpine", "RUN echo a && \\", "", "echo b # PR 12"],
      4,
    ],
    ["Dockerfile", ["FROM alpine", "FOO echo b # PR 12"], 2],
    ["a.ps1", ['$x = "r: $(', 'foo "a" # PR 12', ')"'], 2],
    ["a.html", ["<script src=x />", "// PR 12", "</script>"], 2],
    ["a.html", ['<a style="/* PR 12 */">x</a>'], 1],
    ["a.html", ['<a onclick="f() // PR 12">x</a>'], 1],
    ["a.html", ["<!PR 12 fixed>"], 1],
    ["a.html", ["<?PR 12?>"], 1],
    ["a.html", ["</ PR 12>"], 1],
    ["a.html", ["<script>", "--> PR 12", "</script>"], 2],
    [
      ".github/workflows/a.yml",
      [
        "jobs:",
        "  a:",
        "    steps:",
        "      - RUN: |",
        "          echo a # PR 12",
      ],
      5,
    ],
    [
      ".github/workflows/a.yml",
      [
        "jobs:",
        "  a:",
        "    Steps:",
        "      - run: |",
        "          echo a # PR 12",
      ],
      5,
    ],
    [
      ".github/workflows/a.yml",
      [
        "x: &r run",
        "jobs:",
        "  a:",
        "    steps:",
        "      - *r : |",
        "          echo a # PR 12",
      ],
      6,
    ],
    [
      ".github/workflows/a.yml",
      [
        "jobs:",
        "  a:",
        "    steps:",
        "      - uses: actions/github-script@v7",
        "        with:",
        "          script: |",
        "            const a = 1;",
        "            // PR 12",
      ],
      8,
    ],
    [
      ".github/workflows/a.yml",
      [
        "jobs:",
        "  a:",
        "    steps:",
        "      - uses: actions/github-script@v7",
        "        with:",
        "          script: |",
        "            f(); /* PR 12 */",
      ],
      7,
    ],
    [
      "compose.yml",
      ["services:", "  a:", "    command: |", "      echo a # PR 12"],
      4,
    ],
    [
      "a/action.yml",
      [
        "runs:",
        "  using: Composite",
        "  steps:",
        "    - shell: bash",
        "      run: |",
        "        echo a # PR 12",
      ],
      6,
    ],
  ];
  for (const [path, lines, line] of cases)
    assert.deepEqual(
      findingsOf(path, `${lines.join("\n")}\n`),
      [{ path, line, kind: "history" }],
      `${path}: ${lines.join(" / ")}`
    );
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
      { line: 2, endLine: 2, marker: "//", lines: [" after lifetimes"] },
      { line: 4, endLine: 4, lines: ["outer /* inner */ still "] },
      { line: 5, endLine: 5, marker: "///", lines: [" doc"] },
      { line: 6, endLine: 6, marker: "//!", lines: [" inner doc"] },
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
      { line: 1, endLine: 1, marker: "--", lines: [" real"] },
      { line: 4, endLine: 4, lines: ["a /* b */ c "] },
      {
        line: 5,
        endLine: 5,
        marker: "--",
        lines: ["> statement-breakpoint and a note"],
      },
    ]
  );
});

test("CSS: block comments outside strings and url()", () => {
  assert.deepEqual(
    scan("a.css", [
      'a { content: "/* not */"; } /* real */',
      "b { background: url(x.png); }",
    ]),
    [{ line: 1, endLine: 1, lines: ["real "] }]
  );
});

test("HTML: comments, bogus comments and script or style comments are taken wherever their marker is, to their end or the end of the file", () => {
  assert.deepEqual(
    scan("a.html", [
      "<!DOCTYPE html>",
      '<p title="<!-- in a value -->">x</p>',
      "<script>// js</script>",
      "<style>/* css */</style>",
      "<!-- never closed",
    ]),
    [
      { line: 1, endLine: 1, lines: ["DOCTYPE html"] },
      { line: 2, endLine: 2, lines: ["in a value "] },
      { line: 3, endLine: 3, marker: "//", lines: [" js</script>"] },
      { line: 4, endLine: 4, lines: ["css "] },
      { line: 5, endLine: 5, lines: ["never closed", ""] },
    ]
  );
});

test("only the exact exempted shapes at their place and count are not comments: a script's interpreter line, Dockerfile parser directives and the migration breakpoint", () => {
  const comment = (line: number, marker: string, text: string) => ({
    line,
    endLine: line,
    marker,
    lines: [text],
  });
  const cases: [path: string, lines: string[], comments: unknown[]][] = [
    ["a.sh", ["#!/bin/sh", "echo a"], []],
    ["a.sh", ["#!/usr/bin/env bash", "echo a"], []],
    [
      "a.sh",
      ["#!/usr/bin/env bash and a note", "echo a"],
      [comment(1, "#", "!/usr/bin/env bash and a note")],
    ],
    ["a.sh", [" #!/bin/sh"], [comment(1, "#", "!/bin/sh")]],
    ["a.sh", ["echo a", "#!/bin/sh"], [comment(2, "#", "!/bin/sh")]],
    [
      ".github/workflows/a.yml",
      [
        "jobs:",
        "  a:",
        "    runs-on: ubuntu-24.04",
        "    steps:",
        "      - run: |",
        "          #!/bin/sh",
        "          echo a",
      ],
      [comment(6, "#", "!/bin/sh")],
    ],
    [
      "Dockerfile",
      ["# syntax = docker/dockerfile:1", "# check=error=true", "FROM alpine"],
      [],
    ],
    [
      "Dockerfile",
      ["# syntax=docker/dockerfile:1 and a note", "FROM alpine"],
      [comment(1, "#", " syntax=docker/dockerfile:1 and a note")],
    ],
    [
      "Dockerfile",
      ["# syntax=a", "# syntax=b", "FROM alpine"],
      [comment(2, "#", " syntax=b")],
    ],
    [
      "Dockerfile",
      ["# real", "# syntax=a", "FROM alpine"],
      [comment(1, "#", " real"), comment(2, "#", " syntax=a")],
    ],
    [
      "Dockerfile",
      ["", "# syntax=a", "FROM alpine"],
      [comment(2, "#", " syntax=a")],
    ],
    [
      "a.sql",
      [
        "SELECT 1;--> statement-breakpoint",
        "SELECT 2;--> statement-breakpoint",
      ],
      [],
    ],
    [
      "a.sql",
      ["SELECT 1;--> statement-breakpoint and a note"],
      [comment(1, "--", "> statement-breakpoint and a note")],
    ],
  ];
  for (const [path, lines, comments] of cases)
    assert.deepEqual(
      scan(path, lines),
      comments,
      `${path}: ${lines.join(" / ")}`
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
    [{ line: 1, endLine: 1, marker: "#", lines: [" real"] }]
  );
  assert.deepEqual(scan(".gitignore", ["dist/", "# real", "\\#not"]), [
    { line: 2, endLine: 2, marker: "#", lines: [" real"] },
  ]);
  assert.deepEqual(
    scan(".editorconfig", ["root = true", "; semi", "# hash", "key = a ; b"]),
    [
      { line: 2, endLine: 2, marker: ";", lines: [" semi"] },
      { line: 3, endLine: 3, marker: "#", lines: [" hash"] },
    ]
  );
});

test("JSON with comments: line and block comments outside strings, under any root value", () => {
  assert.deepEqual(
    scan("tsconfig.json", ['{ "a": "// not", // real', ' /* b */ "c": 1 }']),
    [
      { line: 1, endLine: 1, marker: "//", lines: [" real"] },
      { line: 2, endLine: 2, lines: ["b "] },
    ]
  );
  assert.deepEqual(scan("a.json", ["[1, // one", '"two"]']), [
    { line: 1, endLine: 1, marker: "//", lines: [" one"] },
  ]);
});

test("YAML: comments outside strings, every multi-line value and every one-line value under a run key read broadly, aliases followed once", () => {
  assert.deepEqual(
    scan(".github/workflows/a.yml", [
      'a: "# not"',
      "b: |",
      "  # in a block value",
      "c: x # real",
      "jobs:",
      "  a:",
      "    steps:",
      "      - run: |",
      '          echo "#1" # shell real',
      "      - RUN: echo a#b",
      "      - with:",
      "          run: |",
      "            <# pwsh",
      "            block #>",
    ]),
    [
      { line: 3, endLine: 3, marker: "#", lines: [" in a block value"] },
      { line: 4, endLine: 4, marker: "#", lines: [" real"] },
      { line: 9, endLine: 9, marker: "#", lines: ['1" # shell real'] },
      { line: 10, endLine: 10, marker: "#", lines: ["b"] },
      { line: 13, endLine: 14, lines: ["pwsh", "block "] },
    ]
  );
  assert.deepEqual(
    scan("tools/a.yaml", [
      "x: &s |",
      "  echo a # shared",
      "y:",
      "  run: *s",
      "z:",
      "  run: *s",
    ]),
    [{ line: 2, endLine: 2, marker: "#", lines: [" shared"] }]
  );
});

test("a scan fails at the line of a shape it cannot read instead of passing it", () => {
  const cases: [path: string, lines: string[], code: string, line: number][] = [
    ["a.rs", ["let a = 1;", "/* open"], "UNCLOSED", 2],
    ["a.rs", ['let s = "open'], "UNCLOSED", 1],
    ["a.rs", ['let s = r#"open"'], "UNCLOSED", 1],
    ["a.sql", ["SELECT 1;", "/* a /* b */"], "UNCLOSED", 2],
    ["a.sql", ["SELECT $x$ open"], "UNCLOSED", 1],
    ["a.css", ["a { background: url(a/*b); }"], "UNSUPPORTED_SHAPE", 1],
    ["a.css", ["/* open"], "UNCLOSED", 1],
    ["a.toml", ['a = """', "open"], "UNCLOSED", 1],
    ["tsconfig.json", ["{ /* open"], "UNPARSABLE", 1],
    ["a.json", ['{ "a": "open', "}"], "UNPARSABLE", 1],
    ["a.yml", ["a: [b"], "UNPARSABLE", 1],
    [
      ".github/workflows/a.yml",
      [
        "jobs:",
        "  a:",
        "    steps:",
        "      - run: >",
        "          echo a # PR",
        "          12",
      ],
      "UNSUPPORTED_SHAPE",
      4,
    ],
    ["a.yml", ["x:", '  run: "echo \\x23 PR 12"'], "UNSUPPORTED_SHAPE", 2],
    [
      "a.yml",
      ["x:", "  script: >", "    a # PR", "    12"],
      "UNSUPPORTED_SHAPE",
      2,
    ],
    ["a.yml", ["- |", "  a", "- >", "  b", "  c"], "UNSUPPORTED_SHAPE", 3],
    [
      "a.html",
      ["<p>x</p>", '<a onclick="f() &#47;&#47; PR 12">x</a>'],
      "UNSUPPORTED_SHAPE",
      2,
    ],
    [
      "a.html",
      ['<a style="&sol;* PR 12 *&sol;">x</a>'],
      "UNSUPPORTED_SHAPE",
      1,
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
    "c.rs": "/* open\n",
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
        ["100644", "c.rs"],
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
        { path: "c.rs", line: 1, code: "UNCLOSED" },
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
