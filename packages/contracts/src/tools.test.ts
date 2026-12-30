import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  orgToolNames,
  orgTools,
  ownerFacingFieldNote,
  splitOrgToolInput,
} from "./tools.ts";

const hangul = /[ㄱ-ㆎ가-힣]/;

const describedFields = z.object({
  properties: z
    .record(z.string(), z.object({ description: z.string().optional() }))
    .optional(),
});
const inputSchemaOf = (tool: (typeof orgToolNames)[number]) =>
  describedFields.parse(z.toJSONSchema(orgTools[tool].input, { io: "input" }));

describe("organization tool list", () => {
  it("describes every tool and every input field in English for the model", () => {
    for (const tool of orgToolNames) {
      expect(orgTools[tool].description, tool).not.toBe("");
      expect(orgTools[tool].description, tool).not.toMatch(hangul);
      expect(orgTools[tool].description, tool).toMatch(/\breturns\b/i);
      for (const [field, schema] of Object.entries(
        inputSchemaOf(tool).properties ?? {}
      )) {
        expect(schema.description, `${tool}.${field}`).toBeTruthy();
        expect(schema.description, `${tool}.${field}`).not.toMatch(hangul);
      }
    }
  });

  it("asks for Korean only in the fields the Owner reads", () => {
    const marked = orgToolNames.flatMap((tool) =>
      Object.entries(inputSchemaOf(tool).properties ?? {}).flatMap(
        ([field, schema]) =>
          schema.description?.endsWith(` ${ownerFacingFieldNote}`)
            ? [`${tool}.${field}`]
            : []
      )
    );
    // 에이전트끼리 주고받는 글과 기억은 영어다.
    expect(marked).toEqual([
      "send_message.body",
      "record_goal.goal",
      "record_goal.completionCriteria",
      "request_initial_approval.plan",
      "request_initial_approval.completionCriteria",
      "request_initial_approval.environment",
      "create_task.title",
      "create_task.description",
      "complete_task.summary",
      "comment_task.body",
      "record_artifact.title",
      "record_artifact.content",
      "create_research_node.title",
      "create_research_node.body",
      "update_research_node.title",
      "update_research_node.body",
      "submit_result.summary",
    ]);
  });

  it("takes the path variables as part of the one input", () => {
    for (const tool of orgToolNames) {
      const { path, params } = orgTools[tool];
      expect(
        [...path.matchAll(/:(\w+)/g)].map((m) => m[1]),
        tool
      ).toEqual(params);
      for (const name of params)
        expect(inputSchemaOf(tool).properties?.[name], tool).toBeDefined();
    }
    const taskId = crypto.randomUUID();
    expect(
      orgTools.complete_task.input.safeParse({ taskId, summary: "done" })
        .success
    ).toBe(true);
    expect(
      orgTools.complete_task.input.safeParse({ summary: "done" }).success
    ).toBe(false);
    expect(
      splitOrgToolInput("complete_task", { taskId: "a/b", summary: "done" })
    ).toEqual({ path: "/tasks/a%2Fb/complete", rest: { summary: "done" } });
  });

  it("derives reads and writes from the HTTP method", () => {
    const reads = orgToolNames.filter((t) => orgTools[t].method === "GET");
    expect(reads.every((t) => /^(get|list|recall)_/.test(t))).toBe(true);
    expect(
      orgToolNames
        .filter((t) => !reads.includes(t))
        .some((t) => /^(get|list|recall)_/.test(t))
    ).toBe(false);
  });
});

// 대상 upstream이 `\0` 표기의 pattern을 담은 도구 정의 요청을 HTTP 400으로 거부했고, 같은 뜻의 `\x00` 표기는 받아들였다.
describe("record_artifact path rule", () => {
  const input = orgTools.record_artifact.input;
  const base = {
    taskId: "8d0f4c1e-5b7a-4d2e-9a3c-1f2e3d4c5b6a",
    title: "근거",
  };

  it("exports the NUL exclusion in the \\x00 form the target upstream accepts", () => {
    const { path } = z
      .object({
        properties: z.object({ path: z.looseObject({ pattern: z.string() }) }),
      })
      .parse(z.toJSONSchema(input)).properties;
    expect(path).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: 4096,
      pattern: "^[^\\x00]*$",
    });
    expect(JSON.stringify(path.pattern)).toBe(String.raw`"^[^\\x00]*$"`);
    expect(path.pattern).not.toContain("\\0");
  });

  it("still refuses a real NUL and accepts ordinary, absolute, Korean and digit-zero paths", () => {
    for (const path of [
      "out/report.md",
      "/home/user/work/report.md",
      "결과/보고서.md",
      "data/0/v0.0.csv",
      "0",
    ])
      expect(input.safeParse({ ...base, path }).success, path).toBe(true);
    for (const path of ["a\0b", "\0", "report.md\0.txt"])
      expect(input.safeParse({ ...base, path }).success, path).toBe(false);
  });

  it("names the pattern in the refusal", () => {
    expect(input.safeParse({ ...base, path: "a\0b" }).error?.issues).toEqual([
      expect.objectContaining({
        code: "invalid_format",
        format: "regex",
        pattern: String.raw`/^[^\x00]*$/`,
        path: ["path"],
        message: String.raw`Invalid string: must match pattern /^[^\x00]*$/`,
      }),
    ]);
  });

  it("keeps the length and field-combination rules", () => {
    expect(input.safeParse({ ...base, path: "" }).success).toBe(false);
    expect(input.safeParse({ ...base, path: "a".repeat(4096) }).success).toBe(
      true
    );
    expect(input.safeParse({ ...base, path: "a".repeat(4097) }).success).toBe(
      false
    );
    expect(
      input.safeParse({ ...base, path: "a.md", format: "text", content: "x" })
        .success
    ).toBe(false);
    expect(
      input.safeParse({ ...base, format: "text", content: "x" }).success
    ).toBe(true);
    expect(input.safeParse({ ...base }).success).toBe(false);
  });
});
