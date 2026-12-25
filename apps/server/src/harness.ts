import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  agentRoleSchema,
  defaultHeartbeatMinutes,
  failureMessage,
  flowTemplateDefinitionSchema,
  heartbeatIntervalSchema,
  harnessNameSchema,
  type HarnessLibrary,
  type InstructionSourceFile,
} from "@babojubot/contracts";
import {
  type AgentRoleSource,
  contentDigest,
  decodeInstructionText,
  instructionPaths,
  parseSkillFrontmatter,
  type HarnessLibraryContents,
} from "@babojubot/core";
import { z } from "zod";

/** 사용자가 고치는 원본이며, 요청마다 읽어 그때 내용을 사본·승인 대상으로 고정한다. */
export const defaultHarnessDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../harness"
);

export const leadHarnessRole = "lead";

/** 하네스 원본이 쓸 수 없는 모양이다. `at`은 하네스 폴더 안의 자리다. */
export class HarnessInvalid extends Error {
  override readonly name = "HarnessInvalid";
  readonly code = "HARNESS_INVALID";
  readonly at: string;
  constructor(at: string, problem: string, options?: ErrorOptions) {
    super(`하네스 ${at}: ${problem}`, options);
    this.at = at;
  }
}

const roleManifestSchema = z.strictObject({
  label: z.string().trim().min(1),
  agent: agentRoleSchema,
  skills: z.array(harnessNameSchema),
  heartbeatMinutes: heartbeatIntervalSchema.default(defaultHeartbeatMinutes),
});

/** 파일 하나의 내용을 쓴다. 쓸 수 없으면 어느 파일인지 붙이고 원인을 남긴다. */
function usable<T>(relative: string, use: () => T): T {
  try {
    return use();
  } catch (error) {
    throw new HarnessInvalid(relative, failureMessage(error), { cause: error });
  }
}

/** 구조는 `roles/<name>/{role.json,AGENTS.md,SOUL.md}`, `skills/<name>/SKILL.md`, `templates/<name>/template.json`이다. */
export async function loadHarnessLibrary(
  dir: string
): Promise<HarnessLibraryContents> {
  const read = async (relative: string) => {
    const bytes = await fs.readFile(path.join(dir, relative));
    const content = usable(relative, () => decodeInstructionText(bytes));
    return {
      content,
      source: relative,
      sourceDigest: contentDigest(content),
    };
  };
  const names = async (sub: string) =>
    (await fs.readdir(path.join(dir, sub), { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => {
        const parsed = harnessNameSchema.safeParse(d.name);
        if (!parsed.success)
          throw new HarnessInvalid(
            `${sub}/${d.name}`,
            "이름 규칙에 맞지 않습니다",
            { cause: parsed.error }
          );
        return parsed.data;
      })
      .sort();
  const json = async <T>(relative: string, schema: z.ZodType<T>) => {
    const file = await read(relative);
    const content = usable(relative, () => JSON.parse(file.content) as unknown);
    const parsed = schema.safeParse(content);
    if (!parsed.success)
      throw new HarnessInvalid(relative, z.prettifyError(parsed.error), {
        cause: parsed.error,
      });
    return { ...file, value: parsed.data };
  };

  const skills = new Map<string, InstructionSourceFile>();
  for (const name of await names("skills")) {
    const relative = `skills/${name}/SKILL.md`;
    const file = await read(relative);
    const frontmatter = usable(relative, () =>
      parseSkillFrontmatter(file.content)
    );
    if (frontmatter.name !== name)
      throw new HarnessInvalid(
        relative,
        "frontmatter name이 디렉터리 이름과 다릅니다"
      );
    skills.set(name, { ...file, path: instructionPaths.skill(name) });
  }

  const roles: HarnessLibraryContents["roles"] = new Map();
  for (const name of await names("roles")) {
    const { value: manifest } = await json(
      `roles/${name}/role.json`,
      roleManifestSchema
    );
    const files: InstructionSourceFile[] = [
      {
        ...(await read(`roles/${name}/AGENTS.md`)),
        path: instructionPaths.role,
      },
      { ...(await read(`roles/${name}/SOUL.md`)), path: instructionPaths.soul },
    ];
    for (const skill of manifest.skills) {
      const file = skills.get(skill);
      if (!file)
        throw new HarnessInvalid(
          `roles/${name}/role.json`,
          `없는 Skill ${skill}`
        );
      files.push(file);
    }
    roles.set(name, { ...manifest, files });
  }

  const templates: HarnessLibraryContents["templates"] = new Map();
  for (const name of await names("templates")) {
    const { value, source, sourceDigest } = await json(
      `templates/${name}/template.json`,
      flowTemplateDefinitionSchema
    );
    templates.set(name, { ...value, name, source, sourceDigest });
  }
  return { roles, templates };
}

export function listHarnessLibrary(
  contents: HarnessLibraryContents
): HarnessLibrary {
  return {
    roles: [...contents.roles].map(([name, role]) => ({
      name,
      label: role.label,
      agent: role.agent,
      skills: role.skills,
    })),
    templates: [...contents.templates.values()].map(
      ({ source: _source, sourceDigest: _digest, ...template }) => template
    ),
  };
}

export function leadRoleOf(contents: HarnessLibraryContents): AgentRoleSource {
  const role = contents.roles.get(leadHarnessRole);
  if (!role || role.agent !== "lead")
    throw new HarnessInvalid(
      `roles/${leadHarnessRole}`,
      "Lead Role이 없습니다"
    );
  return { files: role.files, heartbeatMinutes: role.heartbeatMinutes };
}
