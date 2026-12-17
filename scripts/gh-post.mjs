import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  hasErrorCode,
  orIfMissing,
  orIfUnreadable,
} from "@babojubot/contracts";

import {
  gitIgnores,
  ignoredDotFolderPattern,
  loadIgnoredDotFolders,
} from "./ignored-dot-folders.mjs";
import {
  linkTargets,
  linkUndecidableText,
  parseMarkdown,
} from "./markdown.mjs";

const scriptRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

/** @typedef {{ code: "GIT_FAILED", args: string[], status: number | null, signal: string | null, stderr: string } | { code: "GITDIR_UNNAMED", file: string }} GitFailure */

/** @param {GitFailure} detail */
function gitFailureText(detail) {
  switch (detail.code) {
    case "GIT_FAILED":
      return `git ${detail.args.join(" ")} failed (exit ${detail.status ?? detail.signal}): ${detail.stderr}`;
    case "GITDIR_UNNAMED":
      return `${detail.file} does not name a gitdir`;
    default: {
      /** @type {never} */
      const unknown = detail;
      return unknown;
    }
  }
}

export class GhPostGitFailure extends Error {
  name = "GhPostGitFailure";
  /** @param {GitFailure} detail */
  constructor(detail) {
    super(gitFailureText(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * @param {string} root
 * @param {string[]} args
 * @param {{ absent?: number[] }} [options]
 */
function gitOutput(root, args, { absent = [] } = {}) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  if (result.error) throw result.error;
  if (result.status === 0) return result.stdout.trim();
  if (result.status !== null && absent.includes(result.status)) return "";
  throw new GhPostGitFailure({
    code: "GIT_FAILED",
    args,
    status: result.status,
    signal: result.signal,
    stderr: result.stderr.trim(),
  });
}

function parseGitHubRepository(remote) {
  const match = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(remote);
  return match ? { owner: match[1], name: match[2] } : null;
}

/**
 * `root`가 속한 메인 checkout 폴더. git 명령 없이 `.git`을 읽는다(`git rev-parse --git-common-dir`와 같은 답): `.git`이 폴더면
 * `root` 자신, worktree의 `.git` 파일이면 그것이 가리키는 폴더의 `commondir`가 가리키는 `.git`의 부모다. checkout이 아니면 undefined.
 * 로컬 경로 검사는 git 없이도 돈다. git은 링크를 판정할 때만 부른다.
 */
function mainCheckout(root) {
  const dotGit = path.join(root, ".git");
  // 없으면 undefined, 그 밖의 오류는 던진다(throwIfNoEntry가 ENOENT만 undefined로 바꾼다).
  const stat = fs.statSync(dotGit, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (stat.isDirectory()) return root;
  const pointer = fs.readFileSync(dotGit, "utf8");
  const gitDir = /^gitdir:\s*(.+?)\s*$/m.exec(pointer)?.[1];
  if (!gitDir)
    throw new GhPostGitFailure({ code: "GITDIR_UNNAMED", file: dotGit });
  const worktreeDir = path.resolve(root, gitDir);
  // 없으면 commondir가 없는 worktree다. 그 밖의 읽기 오류는 드러낸다.
  const common = orIfMissing(
    () => fs.readFileSync(path.join(worktreeDir, "commondir"), "utf8"),
    hasErrorCode("ENOENT"),
    undefined
  );
  const commonDir =
    common === undefined
      ? worktreeDir
      : path.resolve(worktreeDir, common.trim());
  return path.basename(commonDir) === ".git"
    ? path.dirname(commonDir)
    : undefined;
}

export function loadContext(root = scriptRoot) {
  const roots = new Set([root]);
  const main = mainCheckout(root);
  if (main) roots.add(main);
  for (const location of [...roots]) {
    const real = orIfMissing(
      () => fs.realpathSync(location),
      hasErrorCode("ENOENT"),
      undefined
    );
    if (real !== undefined) roots.add(real);
  }
  const refs = new Map();
  /** @type {string[] | undefined} */
  let originBranches;
  let origin;
  return {
    root,
    roots: [...roots].flatMap((location) => [
      `${location}${path.sep}`,
      `${location.split(path.sep).join("/")}/`,
    ]),
    dotFolderPath: ignoredDotFolderPattern(loadIgnoredDotFolders(root), "g"),
    /** origin이 없으면(git 종료 코드 2) null이라 GitHub 주소를 판정하지 않는다. */
    get repository() {
      origin ??= {
        repository: parseGitHubRepository(
          gitOutput(root, ["remote", "get-url", "origin"], { absent: [2] })
        ),
      };
      return origin.repository;
    },
    /**
     * 로컬에서만 풀리는 revision은 GitHub가 모를 수 있어 origin 브랜치 이름(HEAD 제외)과 origin 원격 추적 ref에서 닿는 전체 SHA만 인정한다.
     * 원격을 묻지 않으므로 마지막으로 내려받은 origin 기준이다.
     */
    knownRef(ref) {
      if (!refs.has(ref))
        refs.set(
          ref,
          /^[0-9a-f]{40}$/.test(ref)
            ? // 이 checkout에 없는 커밋은 종료 코드 129다.
              gitOutput(
                root,
                [
                  "for-each-ref",
                  "--contains",
                  ref,
                  "--format=%(refname)",
                  "refs/remotes/origin",
                ],
                { absent: [129] }
              ) !== ""
            : ref !== "HEAD" &&
                (originBranches ??= gitOutput(root, [
                  "for-each-ref",
                  "--format=%(refname:lstrip=3)",
                  "refs/remotes/origin",
                ]).split("\n")).includes(ref)
        );
      return refs.get(ref);
    },
    /** 경로는 `unknownPathShape`를 지난 아는 모양이다. 빈 경로는 저장소 자체다. */
    isIgnored(relative) {
      if (!relative) return false;
      return [relative, `${relative.replace(/\/$/, "")}/`].some((candidate) =>
        gitIgnores(root, candidate)
      );
    },
  };
}

/** @typedef {"URL_UNPARSEABLE" | "NO_GITHUB_ORIGIN" | "PATH_BAD_PERCENT_ENCODING" | "REF_UNKNOWN" | "REF_AMBIGUOUS"} AddressCode */

/** @typedef {"PATH_SPACE_AT_END" | "PATH_CONTROL_CHARACTER" | "PATH_BACKSLASH" | "PATH_DOUBLE_SLASH" | "PATH_PARENT_SEGMENT" | "PATH_COLON"} PathShapeCode */

/**
 * 링크가 어디를 가리키는지 판정하지 못한 까닭. `target`은 글에 적힌 링크 대상이다.
 * @typedef {{ [C in AddressCode | PathShapeCode]: { code: C, target: string } }[AddressCode | PathShapeCode] | import("./markdown.mjs").LinkUndecidable} Undecidable
 */

const refAdvice = "(write it with a full commit SHA or an origin branch name)";

/** @param {Undecidable} undecidable */
export function undecidableText(undecidable) {
  switch (undecidable.code) {
    case "URL_UNPARSEABLE":
      return `a link address the URL parser cannot read: ${undecidable.target}`;
    case "NO_GITHUB_ORIGIN":
      return `a link to GitHub while this checkout has no GitHub origin: ${undecidable.target}`;
    case "PATH_BAD_PERCENT_ENCODING":
      return `a link path with invalid percent-encoding: ${undecidable.target}`;
    case "REF_UNKNOWN":
      return `a link to a GitHub branch or commit not known here ${refAdvice}: ${undecidable.target}`;
    case "REF_AMBIGUOUS":
      return `a link to a GitHub ref that splits the path more than one way ${refAdvice}: ${undecidable.target}`;
    case "PATH_SPACE_AT_END":
      return `a link path with space at either end: ${undecidable.target}`;
    case "PATH_CONTROL_CHARACTER":
      return `a link path with a control character: ${undecidable.target}`;
    case "PATH_BACKSLASH":
      return `a link path with a backslash: ${undecidable.target}`;
    case "PATH_DOUBLE_SLASH":
      return `a link path that starts with //: ${undecidable.target}`;
    case "PATH_PARENT_SEGMENT":
      return `a link path with a .. segment: ${undecidable.target}`;
    case "PATH_COLON":
      return `a link path with a colon: ${undecidable.target}`;
    case "RAW_HTML_HREF":
      return linkUndecidableText(undecidable);
    default: {
      /** @type {never} */
      const unknown = undecidable;
      return unknown;
    }
  }
}

// 이 저장소의 GitHub 파일 주소(blob/tree/raw)가 아니면 null이다.
/** @returns {string | null | { undecidable: AddressCode }} */
function repositoryPathFromUrl(url, context) {
  if (!URL.canParse(url)) return { undecidable: "URL_UNPARSEABLE" };
  const parsed = new URL(url);
  if (parsed.hostname !== "github.com") return null;
  if (!context.repository) return { undecidable: "NO_GITHUB_ORIGIN" };
  const segments = parsed.pathname.split("/").filter(Boolean).map(decoded);
  if (segments.includes(undefined))
    return { undecidable: "PATH_BAD_PERCENT_ENCODING" };
  const [owner, name, kind, ...rest] = segments;
  if (
    owner?.toLowerCase() !== context.repository.owner.toLowerCase() ||
    name?.toLowerCase() !== context.repository.name.toLowerCase() ||
    kind === undefined ||
    !["blob", "tree", "raw", "edit", "blame"].includes(kind) ||
    rest.length < 2
  )
    return null;
  // 브랜치 이름에 `/`가 들어갈 수 있어 어디까지가 ref인지는 아는 ref로 정한다.
  const bounds = rest
    .slice(1)
    .map((_, index) => index + 1)
    .filter((index) => context.knownRef(rest.slice(0, index).join("/")));
  if (bounds.length === 1) return rest.slice(bounds[0]).join("/");
  return { undecidable: bounds.length === 0 ? "REF_UNKNOWN" : "REF_AMBIGUOUS" };
}

/** 잘못된 인코딩(URIError)이면 undefined이고, 부르는 쪽은 그것을 `PATH_BAD_PERCENT_ENCODING`으로 낸다. */
function decoded(text) {
  return orIfUnreadable(() => decodeURIComponent(text), undefined);
}

/**
 * 아는 모양이면 undefined다. 아래 모양은 GitHub·브라우저와 git이 다르게 풀 수 있어 판정하지 않는다:
 * 주소 해석기는 공백을 떼고 역슬래시를 `/`로 읽고, git은 `:`를 pathspec 표기로 읽는다.
 * @returns {PathShapeCode | undefined}
 */
function unknownPathShape(relative) {
  if (relative !== relative.trim()) return "PATH_SPACE_AT_END";
  if (/\p{Cc}/u.test(relative)) return "PATH_CONTROL_CHARACTER";
  if (relative.includes("\\")) return "PATH_BACKSLASH";
  if (relative.startsWith("//")) return "PATH_DOUBLE_SLASH";
  if (relative.split("/").includes("..")) return "PATH_PARENT_SEGMENT";
  if (relative.includes(":")) return "PATH_COLON";
  return undefined;
}

/**
 * 저장소 파일이 아닌 대상은 null이다.
 * @returns {{ path: string } | { undecidable: Undecidable } | null}
 */
function linkedRepositoryPath(target, context) {
  /** @type {string | null | { undecidable: AddressCode }} */
  const local = /^https?:/i.test(target)
    ? repositoryPathFromUrl(target, context)
    : target.startsWith("#") || /^[a-z][\w+.-]*:/i.test(target)
      ? null
      : (decoded(target.split(/[?#]/)[0]) ?? {
          undecidable: "PATH_BAD_PERCENT_ENCODING",
        });
  if (local === null) return null;
  if (typeof local !== "string")
    return { undecidable: { code: local.undecidable, target } };
  const shape = unknownPathShape(local);
  if (shape) return { undecidable: { code: shape, target } };
  const relative = local.replace(/^(\.\/)+/, "");
  // 떼어낸 뒤에도 `/`로 시작하면 저장소 밖 절대 경로다.
  return relative.startsWith("/") ? null : { path: relative };
}

/** @typedef {{ code: "LOCAL_ONLY_PATH", line: number, reference: string } | { code: "LINK_UNDECIDABLE", line: number, undecidable: Undecidable }} ReferenceFinding */

/**
 * @returns {ReferenceFinding[]}
 */
export function findLocalOnlyReferences(text, context) {
  let stripped = text;
  for (const prefix of context.roots)
    stripped = stripped.split(prefix).join("");
  const byLine = new Map();
  const add = (line, reference) => {
    if (!byLine.has(line)) byLine.set(line, new Set());
    byLine.get(line).add(reference);
  };
  stripped.split(/\r?\n/).forEach((line, index) => {
    for (const match of line.matchAll(context.dotFolderPath))
      add(index + 1, match[0].trim().replace(/^[`'"(]/, ""));
  });
  const targets = linkTargets(parseMarkdown(stripped));
  /** @type {{ code: "LINK_UNDECIDABLE", line: number, undecidable: Undecidable }[]} */
  const undecidable = targets.undecidable.map(({ line, ...found }) => ({
    code: "LINK_UNDECIDABLE",
    line,
    undecidable: found,
  }));
  for (const { url, line } of targets.links) {
    const linked = linkedRepositoryPath(url, context);
    if (linked && "undecidable" in linked)
      undecidable.push({
        code: "LINK_UNDECIDABLE",
        line,
        undecidable: linked.undecidable,
      });
    else if (linked && context.isIgnored(linked.path)) add(line, url);
  }
  /** @type {ReferenceFinding[]} */
  const localOnly = [];
  for (const line of [...byLine.keys()].sort((a, b) => a - b))
    for (const reference of byLine.get(line))
      localOnly.push({ code: "LOCAL_ONLY_PATH", line, reference });
  return [...localOnly, ...undecidable];
}

const textOptions = {
  "--title": "text",
  "-t": "text",
  "--subject": "text",
  "--body": "text",
  "-b": "text",
  "--body-file": "file",
  "-F": "file",
};
// close의 --comment/-c는 글을 받지만, pr review의 --comment는 값 없는 선택지다.
const closeTextOptions = { ...textOptions, "--comment": "text", "-c": "text" };

/**
 * 명령을 gh에 넘기기 전에 거부한 사용법 오류. `BODY_UNREADABLE`의 `cause`는 읽기에서 잡은 값이다.
 * @typedef {{ code: "UNSUPPORTED_COMMAND" } | { code: "OPTION_NEEDS_VALUE", name: string } | { code: "BODY_UNREADABLE", file: string, cause: unknown }} PostUsage
 */

/** @param {PostUsage} detail */
function usageText(detail) {
  switch (detail.code) {
    case "UNSUPPORTED_COMMAND":
      return "Only `gh issue ...` and `gh pr ...` are supported.";
    case "OPTION_NEEDS_VALUE":
      return `${detail.name} needs a value.`;
    case "BODY_UNREADABLE":
      return `Cannot read ${detail.file}: ${detail.cause instanceof Error ? detail.cause.message : String(detail.cause)}`;
    default: {
      /** @type {never} */
      const unknown = detail;
      return unknown;
    }
  }
}

/**
 * 사용법 오류로 멈출 때 stderr로 내보내는 글 전체.
 * @param {PostUsage} detail
 */
const renderUsage = (detail) =>
  `${usageText(detail)}\nUsage: node scripts/gh-post.mjs <issue|pr> <subcommand> [gh arguments]\n`;

/** @typedef {{ source: string } & ReferenceFinding} Finding */

/** @param {Finding} finding */
const findingText = (finding) => {
  switch (finding.code) {
    case "LOCAL_ONLY_PATH":
      return `Local-only path in published text ${finding.source}:${finding.line}: ${finding.reference}`;
    case "LINK_UNDECIDABLE":
      return `Cannot tell where a link points in published text ${finding.source}:${finding.line}: ${undecidableText(finding.undecidable)}`;
    default: {
      /** @type {never} */
      const unknown = finding;
      return unknown;
    }
  }
};

/**
 * 게시를 거부할 때 stderr로 내보내는 글 전체: 찾은 것마다 한 줄과 맺음 줄.
 * @param {readonly Finding[]} findings
 */
const renderRefusal = (findings) =>
  [
    ...findings.map(findingText),
    "Nothing was posted. Readers cannot open Git-ignored paths: summarize the content in the text or link a committed file instead. Write a link that cannot be judged as a Markdown link with a plain repository path.",
  ]
    .map((line) => `${line}\n`)
    .join("");

/** @typedef {{ code: "GH_NOT_RUN", cause: unknown } | { code: "GH_EXITED", status: number | null, signal: string | null }} GhOutcome */

/** @typedef {{ code: "USAGE", usage: PostUsage } | { code: "LOCAL_ONLY", findings: Finding[] } | GhOutcome } PostOutcome */

/**
 * @param {Pick<import("node:child_process").SpawnSyncReturns<Buffer>, "error" | "status" | "signal">} result
 * @returns {GhOutcome}
 */
export function ghOutcome(result) {
  if (result.error) return { code: "GH_NOT_RUN", cause: result.error };
  return { code: "GH_EXITED", status: result.status, signal: result.signal };
}

/**
 * @param {PostOutcome} outcome
 */
export function exitCodeOf(outcome) {
  switch (outcome.code) {
    case "USAGE":
      return 2;
    case "LOCAL_ONLY":
      return 1;
    case "GH_NOT_RUN":
      return 2;
    case "GH_EXITED":
      return outcome.status ?? 1;
    default: {
      /** @type {never} */
      const unknown = outcome;
      return unknown;
    }
  }
}

/**
 * @param {PostOutcome} outcome
 */
export function renderOutcome(outcome) {
  switch (outcome.code) {
    case "USAGE":
      return renderUsage(outcome.usage);
    case "LOCAL_ONLY":
      return renderRefusal(outcome.findings);
    case "GH_NOT_RUN":
      return `Cannot run gh: ${outcome.cause instanceof Error ? outcome.cause.message : String(outcome.cause)}\n`;
    case "GH_EXITED":
      return "";
    default: {
      /** @type {never} */
      const unknown = outcome;
      return unknown;
    }
  }
}

/**
 * @param {string[]} args
 * @param {{ cwd: string, readStdin: () => string }} io
 * @returns {{ usage: PostUsage } | { texts: { source: string, text: string }[], input: string | undefined }}
 */
function collectTexts(args, { cwd, readStdin }) {
  const [command, subcommand] = args;
  if (command === undefined || !["issue", "pr"].includes(command))
    return { usage: { code: "UNSUPPORTED_COMMAND" } };
  const options = subcommand === "close" ? closeTextOptions : textOptions;
  const texts = [];
  let input;
  for (let index = 2; index < args.length; index++) {
    const argument = args[index];
    if (argument === undefined) continue;
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const name = equals === -1 ? argument : argument.slice(0, equals);
    const kind = options[name];
    if (!kind) continue;
    const value = equals === -1 ? args[++index] : argument.slice(equals + 1);
    if (value === undefined)
      return { usage: { code: "OPTION_NEEDS_VALUE", name } };
    if (kind === "text") {
      texts.push({ source: name, text: value });
    } else if (value === "-") {
      input ??= readStdin();
      texts.push({ source: "stdin", text: input });
    } else {
      try {
        texts.push({
          source: value,
          text: fs.readFileSync(path.resolve(cwd, value), "utf8"),
        });
      } catch (cause) {
        return { usage: { code: "BODY_UNREADABLE", file: value, cause } };
      }
    }
  }
  return { texts, input };
}

/**
 * @returns {PostOutcome}
 */
export function postToGitHub(args, { context, cwd, readStdin, runGh }) {
  const collected = collectTexts(args, { cwd, readStdin });
  if ("usage" in collected) return { code: "USAGE", usage: collected.usage };
  const findings = collected.texts.flatMap(({ source, text }) =>
    findLocalOnlyReferences(text, context).map((finding) => ({
      source,
      ...finding,
    }))
  );
  if (findings.length) return { code: "LOCAL_ONLY", findings };
  return runGh(args, collected.input);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const outcome = postToGitHub(process.argv.slice(2), {
    context: loadContext(),
    cwd: process.cwd(),
    readStdin: () => fs.readFileSync(0, "utf8"),
    runGh: (args, input) => {
      // 대화형 입력(편집기·질문)을 받는 gh도 끝나도록 넉넉한 상한을 둔다.
      const result = spawnSync("gh", args, {
        timeout: 30 * 60_000,
        killSignal: "SIGKILL",
        input,
        stdio: [input === undefined ? "inherit" : "pipe", "inherit", "inherit"],
      });
      return ghOutcome(result);
    },
  });
  process.stderr.write(renderOutcome(outcome));
  process.exitCode = exitCodeOf(outcome);
}
