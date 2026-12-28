import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { hasErrorCode, orIfMissing } from "@babojubot/contracts";

import { anchorsOf, documentReferences } from "./document-links.ts";
import { afterOutput } from "./exit-after-output.ts";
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
import {
  editRules,
  isProtected,
} from "../.agents/scripts/worker-permissions.ts";

export const fileListMs = 60_000;

/** @typedef {{ code: "REQUIRED_MISSING", location: string }} RequiredMissing */

/** @typedef {{ code: "IGNORED_FOLDER_PATH", file: string, line: number }} IgnoredFolderPath */

/** @typedef {{ code: "HTML_LINK_UNDECIDABLE", file: string, line: number, why: "RAW_HTML_HREF" }} HtmlLinkUndecidable */

/** @typedef {{ code: "BROKEN_LOCAL_LINK", file: string, line: number, url: string }} BrokenLocalLink */

/** @typedef {{ code: "BROKEN_SECTION_LINK", file: string, line: number, url: string }} BrokenSectionLink */

/** @typedef {{ code: "SECTION_BY_TITLE", file: string, line: number, url: string }} SectionByTitle */

/** @typedef {{ code: "LINK_TO_IGNORED", file: string, line: number, url: string }} LinkToIgnored */

/** @typedef {{ code: "RUN_WORKER_AGENT" }} RunWorkerAgent */

/** @typedef {{ code: "WORKER_STEPS_UNSET" }} WorkerStepsUnset */

/** @typedef {{ code: "WORKER_ACTION_ALLOWED", action: string }} WorkerActionAllowed */

/** @typedef {{ code: "WORKER_NO_PERMISSIONS" }} WorkerNoPermissions */

/** @typedef {{ code: "WORKER_FILE_EDITABLE", file: string }} WorkerFileEditable */

/** @typedef {RequiredMissing | IgnoredFolderPath | HtmlLinkUndecidable | BrokenLocalLink | BrokenSectionLink | SectionByTitle | LinkToIgnored | RunWorkerAgent | WorkerStepsUnset | WorkerActionAllowed | WorkerNoPermissions | WorkerFileEditable} ProjectCheckDetail */

/** @param {ProjectCheckDetail} detail */
function failureText(detail) {
  switch (detail.code) {
    case "REQUIRED_MISSING":
      return `Missing ${detail.location}`;
    case "IGNORED_FOLDER_PATH":
      return `Path to Git-ignored folder ${detail.file}:${detail.line}`;
    case "HTML_LINK_UNDECIDABLE":
      return `Cannot tell where an HTML link points ${detail.file}:${detail.line}: ${linkUndecidableText({ code: detail.why })}. Write it as a Markdown link.`;
    case "BROKEN_LOCAL_LINK":
      return `Broken local link ${detail.file}:${detail.line}: ${detail.url}`;
    case "BROKEN_SECTION_LINK":
      return `Link to a section the document does not have ${detail.file}:${detail.line}: ${detail.url}`;
    case "SECTION_BY_TITLE":
      return `Section named by its title ${detail.file}:${detail.line}: ${detail.url} › …. Write its anchor: ${detail.url}#section.`;
    case "LINK_TO_IGNORED":
      return `Link to Git-ignored path ${detail.file}:${detail.line}: ${detail.url}`;
    case "RUN_WORKER_AGENT":
      return "run-worker.ts must pass --agent dev-worker";
    case "WORKER_STEPS_UNSET":
      return "dev-worker.md must set steps";
    case "WORKER_ACTION_ALLOWED":
      return `dev-worker.md must deny ${detail.action}`;
    case "WORKER_NO_PERMISSIONS":
      return "dev-worker.md has no permissions frontmatter";
    case "WORKER_FILE_EDITABLE":
      return `dev-worker.md must deny editing ${detail.file}`;
    default: {
      /** @type {never} */
      const unknown = detail;
      return unknown;
    }
  }
}

/** @param {ProjectCheckDetail} detail */
export const renderFailure = (detail) => `${failureText(detail)}\n`;

export class ProjectCheckFailure extends Error {
  name = "ProjectCheckFailure";
  /** @param {ProjectCheckDetail} detail */
  constructor(detail) {
    super(failureText(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

function checkProject() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const required = [
    ".gitignore",
    "AGENTS.md",
    "GLOSSARY.md",
    "docs/features.md",
  ];
  for (const location of required)
    if (!fs.existsSync(path.join(root, location)))
      throw new ProjectCheckFailure({ code: "REQUIRED_MISSING", location });

  const ignoredFolderPath = ignoredDotFolderPattern(
    loadIgnoredDotFolders(root)
  );
  // 그 폴더를 작업 위치로 정하는 도구 정의(agent skill·권한 설정)만 이름을 쓸 수 있다.
  const toolDefinitions = [".agents/", ".opencode/"];

  // 작업 트리를 직접 훑지 않고 Git이 아는 파일만 본다. 무시된 worktree·캐시 폴더가 검사에 섞이지 않는다.
  let markdownFiles = 0;
  const repositoryFiles = new Set(
    execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      {
        cwd: root,
        encoding: "utf8",
        timeout: fileListMs,
        killSignal: "SIGKILL",
      }
    )
      .split("\0")
      .filter(Boolean)
  );
  const topFolders = new Set(
    [...repositoryFiles]
      .filter((file) => file.includes("/"))
      .map((file) => file.slice(0, file.indexOf("/")))
  );
  /** @type {Map<string, ReadonlySet<string>>} */
  const known = new Map();
  /** @param {string} document */
  const anchors = (document) => {
    const found =
      known.get(document) ??
      anchorsOf(parseMarkdown(fs.readFileSync(document, "utf8")));
    known.set(document, found);
    return found;
  };
  for (const relative of repositoryFiles) {
    const location = path.join(root, relative);
    // index에는 있지만 작업 트리에서 지운 파일은 검사하지 않는다. 폴더인 하위 저장소와 폴더 링크에는 읽을 글이 없다.
    const content = orIfMissing(
      () => fs.readFileSync(location, "utf8"),
      hasErrorCode("ENOENT", "EISDIR"),
      undefined
    );
    if (content === undefined) continue;
    if (!relative.endsWith(".md")) {
      for (const each of documentReferences(relative, content, topFolders)) {
        const target = path.join(root, each.path);
        const url = `${each.path}${each.anchor === undefined ? "" : `#${each.anchor}`}`;
        const place = { file: location, line: each.line, url };
        if (!repositoryFiles.has(each.path) || !fs.existsSync(target))
          throw new ProjectCheckFailure({
            code: "BROKEN_LOCAL_LINK",
            ...place,
          });
        if (each.byTitle)
          throw new ProjectCheckFailure({ code: "SECTION_BY_TITLE", ...place });
        if (each.anchor !== undefined && !anchors(target).has(each.anchor))
          throw new ProjectCheckFailure({
            code: "BROKEN_SECTION_LINK",
            ...place,
          });
      }
      continue;
    }
    markdownFiles++;
    if (!toolDefinitions.some((prefix) => relative.startsWith(prefix)))
      for (const [index, line] of content.split("\n").entries())
        if (ignoredFolderPath.test(line))
          throw new ProjectCheckFailure({
            code: "IGNORED_FOLDER_PATH",
            file: relative,
            line: index + 1,
          });
    const targets = linkTargets(parseMarkdown(content));
    for (const { line, code } of targets.undecidable)
      throw new ProjectCheckFailure({
        code: "HTML_LINK_UNDECIDABLE",
        file: location,
        line,
        why: code,
      });
    for (const { url, line } of targets.links) {
      if (/^(https?:|mailto:)/.test(url)) continue;
      const hash = url.indexOf("#");
      const local = hash === -1 ? url : url.slice(0, hash);
      const resolved =
        local === "" ? location : path.resolve(path.dirname(location), local);
      if (!fs.existsSync(resolved))
        throw new ProjectCheckFailure({
          code: "BROKEN_LOCAL_LINK",
          file: location,
          line,
          url,
        });
      if (gitIgnores(root, resolved))
        throw new ProjectCheckFailure({
          code: "LINK_TO_IGNORED",
          file: location,
          line,
          url,
        });
      if (
        hash !== -1 &&
        resolved.endsWith(".md") &&
        !anchors(resolved).has(decodeURIComponent(url.slice(hash + 1)))
      )
        throw new ProjectCheckFailure({
          code: "BROKEN_SECTION_LINK",
          file: location,
          line,
          url,
        });
    }
  }

  // 두 worker 실행 경로(스크립트·Paseo)가 같은 agent 계약으로 돌게 한다.
  const runWorker = fs.readFileSync(
    path.join(root, ".agents/scripts/run-worker.ts"),
    "utf8"
  );
  if (!/"--agent",\s*"dev-worker"/.test(runWorker))
    throw new ProjectCheckFailure({ code: "RUN_WORKER_AGENT" });
  const devWorker = fs.readFileSync(
    path.join(root, ".opencode/agents/dev-worker.md"),
    "utf8"
  );
  if (!/^steps: \d+$/m.test(devWorker))
    throw new ProjectCheckFailure({ code: "WORKER_STEPS_UNSET" });
  for (const action of ["subagent", "webfetch", "external_directory"])
    if (
      !new RegExp(
        `action: ${action}\\n\\s+resource: "\\*"\\n\\s+effect: deny`
      ).test(devWorker)
    )
      throw new ProjectCheckFailure({ code: "WORKER_ACTION_ALLOWED", action });
  // worker가 통과시킬 시험과 검사 설정을 스스로 고치지 못하게 한다. 규칙 글자가 아니라 OpenCode와 같은 판정(worker-permissions.ts)으로
  // 대표 파일이 막히는지 본다. 범위 전체는 .agents/scripts/worker-permissions.test.ts가 본다.
  const workerRules = editRules(devWorker);
  if (!workerRules)
    throw new ProjectCheckFailure({ code: "WORKER_NO_PERMISSIONS" });
  for (const file of [
    "packages/core/src/run.test.ts",
    "apps/web/e2e/home.spec.ts",
    "eslint.config.js",
    "packages/core/vitest.config.ts",
    "package.json",
    "packages/core/package.json",
    "scripts/check-project.mjs",
  ])
    if (!isProtected(workerRules, file))
      throw new ProjectCheckFailure({ code: "WORKER_FILE_EDITABLE", file });
  console.log(
    `Checked local links in ${markdownFiles} Markdown files and the documents that code comments point to. No product functionality was tested.`
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    checkProject();
  } catch (error) {
    if (!(error instanceof ProjectCheckFailure)) throw error;
    process.stderr.write(renderFailure(error.detail));
    process.exit(await afterOutput(1));
  }
}
