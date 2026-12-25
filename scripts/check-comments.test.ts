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
  separatorTradeoffs,
  shortRuns,
} from "./comment-cases.ts";
import {
  type CommentFormat,
  CommentScanFailure,
  commentSyntax,
  commentsIn,
  fileFormat,
} from "./comment-scanners.ts";
import { githubRepository } from "./comment-judgment.ts";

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

test("every format reports a separator comment and passes arrows, negative values and ellipses", () => {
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

test("the shapes the separator share cannot tell apart are caught or passed as the table says", () => {
  for (const [shape, { file, comment, caught }] of Object.entries(
    separatorTradeoffs
  ))
    assert.deepEqual(
      findingsOf(file, `${comment}\n`),
      caught ? [{ path: file, line: 1, kind: "separator" }] : [],
      shape
    );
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

/** 후보를 표시 앞 글(`before`) 없이 본다. 앞 글은 이력 판정의 표(`owner/repo#번호`)에서 본다. */
const withoutBefore = (path: string, text: string) =>
  commentsIn(path, text).map(({ before: _before, ...candidate }) => candidate);
const scan = (path: string, lines: string[]) =>
  withoutBefore(path, `${lines.join("\n")}\n`);

/** 한 줄 후보: 표시와 그 뒤 글. */
const lineAt = (line: number, open: string, text: string) => ({
  line,
  endLine: line,
  open,
  close: "",
  counted: true,
  lines: [text],
});

/** 블록 후보: 여닫는 표시와 그 사이 글 줄. 닫히지 않았으면 `close`가 빈 글이다. */
const blockAt = (
  [line, endLine]: [number, number],
  [open, close]: [string, string],
  lines: string[]
) => ({ line, endLine, open, close, counted: true, lines });

/** 다른 후보 안에 든 후보: 판정은 받고 줄 수에는 세지 않는다. */
const inside = <C extends { counted: boolean }>(candidate: C): C => ({
  ...candidate,
  counted: false,
});

test("shell, PowerShell, Dockerfile and plain text take every marker to its line end wherever it is, and keep a marker inside one already taken out of the line count only", () => {
  assert.deepEqual(
    scan("a.sh", [
      "#!/bin/sh",
      'echo "#1" # real',
      "cat <<EOF",
      "# in a heredoc",
      "EOF",
      "x=${#arr[@]} $#",
      "y=`echo a # sub` # after",
    ]),
    [
      lineAt(2, "#", '1" # real'),
      inside(lineAt(2, "#", " real")),
      lineAt(4, "#", " in a heredoc"),
      lineAt(6, "#", "arr[@]} $#"),
      inside(lineAt(6, "#", "")),
      lineAt(7, "#", " sub` # after"),
      inside(lineAt(7, "#", " sub")),
      inside(lineAt(7, "#", " after")),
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
      lineAt(1, "#", ' y"'),
      blockAt([2, 3], ["<#", "#>"], [" block", "   still "]),
      inside(lineAt(2, "#", " block")),
      inside(lineAt(3, "#", ">")),
      blockAt([4, 4], ["<#", ""], [" never closed", ""]),
      inside(lineAt(4, "#", " never closed")),
    ]
  );
  assert.deepEqual(scan("Dockerfile", ["FROM alpine", 'RUN ["echo", "#1"]']), [
    lineAt(2, "#", '1"]'),
  ]);
  assert.deepEqual(scan("a.txt", ["ok 1 # PR 12", "# 머리"]), [
    lineAt(1, "#", " PR 12"),
    lineAt(2, "#", " 머리"),
  ]);
});

test("a candidate inside another is judged on its own and each kind is reported once per line", () => {
  const cases: [path: string, lines: string[], kind: string][] = [
    ["a.sh", ["x=${#arr[@]} # ===== 제목"], "separator"],
    ["a.sh", ['echo "$#" # ---------- 조회'], "separator"],
    ["a.sh", ["x=`echo a # ===== 제목`"], "separator"],
    ["a.sh", ["x=${#arr[@]} # PR 12"], "history"],
    ["a.html", ['<p title="//"> // ===== 제목</p>'], "separator"],
    ["a.html", ["<script>a(); // ===== 제목</script>"], "separator"],
    ["a.html", ["<script>", "--> ===== 제목</script>"], "separator"],
    [
      ".github/workflows/a.yml",
      ["x:", '  run: "echo a # ===== 제목"'],
      "separator",
    ],
  ];
  for (const [path, lines, kind] of cases)
    assert.deepEqual(
      findingsOf(path, `${lines.join("\n")}\n`),
      [{ path, line: lines.length, kind }],
      `${path}: ${lines.join(" / ")}`
    );
  assert.deepEqual(
    findingsOf(
      "a.sh",
      [
        'echo "#" # 줄 1',
        'echo "#" # 줄 2',
        'echo "#" # 줄 3',
        'echo "#" # 줄 4',
      ]
        .map((line) => `${line}\n`)
        .join("")
    ),
    [{ path: "a.sh", line: 1, kind: "tooLong", count: 4 }]
  );
});

test("formats read broadly report a comment the shell, Docker, PowerShell, HTML, SQL, CSS, INI or a workflow would read, inside strings, heredocs, substitutions and quotes", () => {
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
    ["a.sql", ["DO $$ BEGIN -- PR 12", "END $$;"], 1],
    ["a.sql", ["SELECT 'a -- PR 12';"], 1],
    ["a.css", ['a { content: "x', "/* PR 12 */ }"], 2],
    [".npmrc", ["save-exact=true # PR 12"], 1],
    [".editorconfig", ["indent_style = space ; PR 12"], 1],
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
      lineAt(2, "//", " after lifetimes"),
      blockAt([4, 4], ["/*", "*/"], [" outer /* inner */ still "]),
      lineAt(5, "///", " doc"),
      lineAt(6, "//!", " inner doc"),
    ]
  );
});

test("SQL and CSS: every `--` to its line end and every `/*` to the first `*/` wherever they are; only the exact migration breakpoint is the migrator's", () => {
  assert.deepEqual(
    scan("a.sql", [
      "SELECT '--in', 1 FROM t; -- real",
      "SELECT $$ -- in dollars $$;",
      "SELECT 1;--> statement-breakpoint",
      "/* a */ SELECT 1;",
      "--> statement-breakpoint and a note",
    ]),
    [
      lineAt(1, "--", "in', 1 FROM t; -- real"),
      inside(lineAt(1, "--", " real")),
      lineAt(2, "--", " in dollars $$;"),
      blockAt([4, 4], ["/*", "*/"], [" a "]),
      lineAt(5, "--", "> statement-breakpoint and a note"),
    ]
  );
  assert.deepEqual(
    scan("a.css", [
      'a { content: "/* in a string */"; } /* real */',
      "/* never closed",
    ]),
    [
      blockAt([1, 1], ["/*", "*/"], [" in a string "]),
      blockAt([1, 1], ["/*", "*/"], [" real "]),
      blockAt([2, 2], ["/*", ""], [" never closed", ""]),
    ]
  );
});

test("block markers are measured with the text: a run glued to them counts, and only `/* */` drops the leading `*` of its lines", () => {
  const cases: [path: string, lines: string[]][] = [
    ["a.css", ["/*** 제목 ***/"]],
    ["a.html", ["<!--- 제목 --->"]],
    ["a.html", ["<!--", " *** ", "-->"]],
    ["a.ps1", ["<#", " *** ", "#>"]],
    ["a.ps1", ["<#### 제목 ####>"]],
  ];
  for (const [path, lines] of cases)
    assert.deepEqual(
      findingsOf(path, `${lines.join("\n")}\n`),
      [{ path, line: 1, kind: "separator" }],
      `${path}: ${lines.join(" / ")}`
    );
  assert.deepEqual(findingsOf("a.css", "/**\n * 문서.\n * - 항목\n */\n"), []);
});

test("a block opener alone on its line, `/*!` included, and an empty block are markers only, not separators", () => {
  const cases: [path: string, lines: string[]][] = [
    ["a.css", ["/*!", " * License MIT", " */"]],
    ["a.rs", ["/*!", " * crate doc", " */"]],
    ["a.css", ["/**/"]],
    ["a.css", ["a{}/**/b{}"]],
    ["a.css", ["/***/"]],
    ["a.css", ["/*! normalize.css v8.0.1 | MIT License */"]],
  ];
  for (const [path, lines] of cases)
    assert.deepEqual(
      findingsOf(path, `${lines.join("\n")}\n`),
      [],
      `${path}: ${lines.join(" / ")}`
    );
});

test("a work history number glued to a value before the marker is history; only another repository's `owner/repo#번호` is not", () => {
  const history: [path: string, lines: string[], line: number][] = [
    ["a.toml", ["x = 1#123 fix"], 1],
    ["a.toml", ["x = true#123"], 1],
    ["a.toml", ["x = 1979-05-27#123"], 1],
    ["a.toml", ["x = inf#12"], 1],
    ["a.toml", ["x = 0xff#12 a"], 1],
    ["a.toml", ["x = 1.5#12"], 1],
    ["a.toml", ["x = 12:00:00#12"], 1],
    ["a.ps1", ["$a = 1#123 fix"], 1],
    ["a.ps1", ["$a=$b#123"], 1],
    ["a.ps1", ["f $a#123"], 1],
    ["a.yml", ["x: |", "  $a = 1#123"], 2],
    ["a.txt", ["a#123"], 1],
    ["a.sh", ["echo a # 참고 babo-jeonguk/BaboJUBot#12"], 1],
  ];
  for (const [path, lines, line] of history)
    assert.deepEqual(
      findingsOf(path, `${lines.join("\n")}\n`),
      [{ path, line, kind: "history" }],
      `${path}: ${lines.join(" / ")}`
    );
  for (const lines of [
    ["echo a # 없다(nodejs/node#31110)."],
    ["echo nodejs/node#31110"],
  ])
    assert.deepEqual(findingsOf("a.sh", `${lines.join("\n")}\n`), [], lines[0]);
});

test("HTML: comments, bogus comments and script or style comments are taken wherever their marker is, to their end or the end of the file; `<!--` is not a bogus comment", () => {
  assert.deepEqual(
    scan("a.html", [
      "<!DOCTYPE html>",
      '<p title="<!-- in a value -->">x</p>',
      "<script>// js</script>",
      "<style>/* css */</style>",
      "<!-- never closed",
    ]),
    [
      blockAt([1, 1], ["<!", ">"], ["DOCTYPE html"]),
      blockAt([2, 2], ["<!--", "-->"], [" in a value "]),
      lineAt(3, "//", " js</script>"),
      inside(lineAt(3, "//", " js")),
      blockAt([4, 4], ["/*", "*/"], [" css "]),
      blockAt([5, 5], ["<!--", ""], [" never closed", ""]),
    ]
  );
});

test("only the exact exempted shapes at their place and count are not comments: a script's interpreter line, Dockerfile parser directives and the migration breakpoint", () => {
  const comment = lineAt;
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

test("TOML outside strings, hash-line files at the line head only, and INI files at every marker", () => {
  assert.deepEqual(
    scan("a.toml", [
      'a = "# not" # real',
      "b = '''",
      "# not",
      "'''",
      "c = 'x#y'",
    ]),
    [lineAt(1, "#", " real")]
  );
  assert.deepEqual(scan(".gitignore", ["dist/ # not", "# real", "\\#not"]), [
    lineAt(2, "#", " real"),
  ]);
  assert.deepEqual(
    scan(".editorconfig", ["root = true", "; semi", "# hash", "key = a ; b"]),
    [lineAt(2, ";", " semi"), lineAt(3, "#", " hash"), lineAt(4, ";", " b")]
  );
});

test("JSON with comments: line and block comments outside strings, under any root value", () => {
  assert.deepEqual(
    scan("tsconfig.json", ['{ "a": "// not", // real', ' /* b */ "c": 1 }']),
    [lineAt(1, "//", " real"), blockAt([2, 2], ["/*", "*/"], [" b "])]
  );
  assert.deepEqual(scan("a.json", ["[1, // one", '"two"]']), [
    lineAt(1, "//", " one"),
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
      lineAt(3, "#", " in a block value"),
      lineAt(4, "#", " real"),
      lineAt(9, "#", '1" # shell real'),
      inside(lineAt(9, "#", " shell real")),
      lineAt(10, "#", "b"),
      blockAt([13, 14], ["<#", "#>"], [" pwsh", "            block "]),
      inside(lineAt(13, "#", " pwsh")),
      inside(lineAt(14, "#", ">")),
    ]
  );
  assert.deepEqual(
    scan(".github/workflows/b.yml", [
      "jobs:",
      "  a:",
      "    steps:",
      "      - run: | # 머리",
      "          echo a",
      "      - run: 'echo a # 끝'",
    ]),
    [
      lineAt(4, "#", " 머리"),
      inside(lineAt(4, "#", " 머리")),
      lineAt(6, "#", " 끝"),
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
    [lineAt(2, "#", " shared")]
  );
});

test("CRLF line ends read as LF", () => {
  assert.deepEqual(withoutBefore("a.sh", "echo a\r\n# b\r\n"), [
    lineAt(2, "#", " b"),
  ]);
});

test("a scan fails at the line of a shape it cannot read instead of passing it", () => {
  const cases: [path: string, lines: string[], code: string, line: number][] = [
    ["a.rs", ["let a = 1;", "/* open"], "UNCLOSED", 2],
    ["a.rs", ['let s = "open'], "UNCLOSED", 1],
    ["a.rs", ['let s = r#"open"'], "UNCLOSED", 1],
    ["a.sql", ["SELECT 1;", "/* a /* b */ c */"], "UNSUPPORTED_SHAPE", 2],
    [
      "Dockerfile",
      ["FROM alpine", "RUN echo a # PR \\", "12"],
      "UNSUPPORTED_SHAPE",
      2,
    ],
    [
      "Dockerfile",
      ["FROM alpine", 'RUN echo "#" && \\', "# ===== 제목", "echo b"],
      "UNSUPPORTED_SHAPE",
      2,
    ],
    [
      "Dockerfile",
      ["# escape=`", "FROM alpine", "RUN echo a # PR `", "12"],
      "UNSUPPORTED_SHAPE",
      1,
    ],
    ["a.sh", ["echo a", "echo b\r# PR 12"], "UNSUPPORTED_SHAPE", 2],
    ["a.sh", ["# a\u2028PR 12"], "UNSUPPORTED_SHAPE", 1],
    ["a.sh", ["# a\u2029PR 12"], "UNSUPPORTED_SHAPE", 1],
    ["a.sh", ["echo a", "# a\fPR 12"], "UNSUPPORTED_SHAPE", 2],
    [
      "a.html",
      ["<script>", "\u00a0--> PR 12", "</script>"],
      "UNSUPPORTED_SHAPE",
      2,
    ],
    [
      "a.html",
      ["<script>", "\v--> PR 12", "</script>"],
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

test("the check reports a listing entry it cannot read instead of skipping it", () => {
  assert.deepEqual(
    checkComments(
      `100644 a.sh\0${listing(["100644", "b.sh"])}`,
      () => "# ok\n",
      repository
    ),
    {
      checked: 1,
      problems: [],
      failures: [
        { path: "100644 a.sh", line: 1, code: "LISTING_ENTRY_UNREAD" },
      ],
    }
  );
});

test("a manifest without this repository's GitHub address is refused by its code", () => {
  for (const manifest of [
    undefined,
    "git+https://github.com/o/r.git",
    { url: "https://github.com/o/r" },
  ])
    assert.throws(() => githubRepository(manifest), {
      name: "RepositoryUnnamed",
      code: "REPOSITORY_UNNAMED",
    });
  assert.equal(
    githubRepository({ url: "git+https://github.com/o/r.git" }),
    "o/r"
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
