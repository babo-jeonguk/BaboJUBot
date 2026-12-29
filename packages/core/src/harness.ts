import { createHash } from "node:crypto";
import {
  harnessNameSchema,
  instructionMaxBytes,
  isClosedStage,
  orIfUnreadable,
  type AgentRole,
  type EditInstructionCopyInput,
  type FlowTemplateSnapshot,
  type InstructionCopy,
  type InstructionFile,
  type InstructionKind,
  type InstructionRevision,
  type InstructionSourceFile,
  type LifecycleStage,
  type NewEvent,
} from "@babojubot/contracts";
import type { RecordSource } from "./organization.ts";
import type { Wake } from "./run.ts";

export type HarnessLibraryContents = {
  roles: Map<
    string,
    {
      label: string;
      agent: AgentRole;
      skills: string[];
      files: InstructionSourceFile[];
      heartbeatMinutes: number;
    }
  >;
  templates: Map<string, FlowTemplateSnapshot>;
};

export const instructionPaths = {
  role: "AGENTS.md",
  soul: "SOUL.md",
  skill: (name: string) => `skills/${name}/SKILL.md`,
};

export function instructionKindOf(path: string): InstructionKind {
  if (path === instructionPaths.role) return "role";
  if (path === instructionPaths.soul) return "soul";
  return "skill";
}

export const contentDigest = (content: string) =>
  createHash("sha256").update(content, "utf8").digest("hex");

/** 직렬화 규칙을 바꾸면 이 값을 올려 이전 버전과 섞이지 않게 한다. */
export const bundleFormat = "babojubot-instructions-bundle/1";

export function instructionsBundleVersion(
  files: InstructionFile[]
): string | null {
  if (!files.length) return null;
  const hash = createHash("sha256").update(`${bundleFormat}\n`);
  const sorted = [...files].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  );
  for (const file of sorted) {
    const bytes = Buffer.from(file.content, "utf8");
    hash.update(`${file.path}\n${bytes.length}\n`).update(bytes).update("\n");
  }
  return `sha256:${hash.digest("hex")}`;
}

export class InstructionTooLarge extends Error {
  override readonly name = "InstructionTooLarge";
  readonly code = "INSTRUCTION_TOO_LARGE";
  constructor() {
    super("지침 파일이 1 MiB를 넘습니다");
  }
}

export function decodeInstructionText(bytes: Uint8Array): string {
  if (bytes.byteLength > instructionMaxBytes) throw new InstructionTooLarge();
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    bytes
  );
}

export type SkillFrontmatterProblem =
  "frontmatter_missing" | "frontmatter_unclosed" | "description_length";

const skillFrontmatterMessages: Record<SkillFrontmatterProblem, string> = {
  frontmatter_missing: "SKILL.md에 frontmatter가 없습니다",
  frontmatter_unclosed: "SKILL.md frontmatter가 닫히지 않았습니다",
  description_length: "SKILL.md description은 1~1024자여야 합니다",
};

export class SkillFrontmatterRefused extends Error {
  override readonly name = "SkillFrontmatterRefused";
  readonly code: SkillFrontmatterProblem;
  constructor(code: SkillFrontmatterProblem) {
    super(skillFrontmatterMessages[code]);
    this.code = code;
  }
}

/** Agent Skills 명세의 frontmatter다. 최상위 `key: value` 줄만 읽는다. */
export function parseSkillFrontmatter(text: string): {
  name: string;
  description: string;
} {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0] !== "---")
    throw new SkillFrontmatterRefused("frontmatter_missing");
  const end = lines.indexOf("---", 1);
  if (end < 0) throw new SkillFrontmatterRefused("frontmatter_unclosed");
  const fields = new Map<string, string>();
  for (const line of lines.slice(1, end)) {
    const [, key, value] = /^([A-Za-z][\w-]*):(.*)$/.exec(line) ?? [];
    if (key === undefined || value === undefined) continue;
    fields.set(key, unquote(value.trim()));
  }
  const name = harnessNameSchema.parse(fields.get("name"));
  const description = fields.get("description") ?? "";
  if (!description || description.length > 1024)
    throw new SkillFrontmatterRefused("description_length");
  return { name, description };
}

const unquote = (value: string) =>
  /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value;

export function copyInstructions(
  agent: { id: string; organizationId: string },
  files: InstructionSourceFile[],
  { newId, createdAt }: { newId: () => string; createdAt: string }
): InstructionCopy[] {
  return files.map((file) => ({
    ...file,
    id: newId(),
    organizationId: agent.organizationId,
    agentId: agent.id,
    kind: instructionKindOf(file.path),
    revision: 1,
    createdAt,
  }));
}

export type InstructionEditProblem =
  "organization_closed" | "revision_conflict" | "invalid_skill";

export type InstructionEditPlan = {
  copy: InstructionCopy;
  revision: InstructionRevision;
  wake: Wake;
  event: NewEvent;
};

export function planInstructionEdit(
  target: { copy: InstructionCopy; stage: LifecycleStage; leadAgentId: string },
  input: EditInstructionCopyInput,
  { newId, now }: RecordSource
): InstructionEditProblem | InstructionEditPlan {
  const { copy, stage, leadAgentId } = target;
  if (isClosedStage(stage)) return "organization_closed";
  if (input.expectedRevision !== copy.revision) return "revision_conflict";
  switch (copy.kind) {
    case "skill":
      if (!isLoadableSkill(copy.path, input.content)) return "invalid_skill";
      break;
    case "role":
    case "soul":
      break;
  }
  const createdAt = now().toISOString();
  const number = copy.revision + 1;
  const revision: InstructionRevision = {
    id: newId(),
    organizationId: copy.organizationId,
    agentId: copy.agentId,
    copyId: copy.id,
    number,
    editor: { author: "owner" },
    path: copy.path,
    content: input.content,
    createdAt,
  };
  return {
    copy: { ...copy, content: input.content, revision: number },
    revision,
    wake: {
      id: newId(),
      organizationId: copy.organizationId,
      agentId: leadAgentId,
      kind: "instruction_edit",
      instructionRevisionId: revision.id,
      createdAt,
    },
    event: {
      organizationId: copy.organizationId,
      type: "instruction_copy.edited",
      payload: {
        by: "owner",
        agentId: copy.agentId,
        copyId: copy.id,
        path: copy.path,
        revisionId: revision.id,
        revision: number,
        wokenAgentId: leadAgentId,
      },
    },
  };
}

function isLoadableSkill(path: string, content: string) {
  const dir = /^skills\/([^/]+)\/SKILL\.md$/.exec(path)?.[1];
  return orIfUnreadable(
    () => parseSkillFrontmatter(content).name === dir,
    false
  );
}
