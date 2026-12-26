import { writeFile } from "node:fs/promises";
import path from "node:path";
import { loggedDiagnostics } from "@babojubot/process/test-support";
import { ownedSpy, testFolders } from "@babojubot/process/testing";
import { beforeEach, expect, it, vi } from "vitest";
import { runtimeFakes } from "./fake-programs-support.ts";
import { createClaudeProvider as unownedClaudeProvider } from "./claude.ts";
import { claudeModels, claudeModelsFor } from "./claude-models.ts";
import { request, claudeCallLimits } from "./test-support.ts";
import { providerOwnership } from "./test-folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** Claude 모델 시험 폴더가 만들어지기까지. */
    CLAUDE_MODELS_FOLDER: Record<string, never>;
    /** Claude 모델 시험의 fixture 파일 쓰기. */
    CLAUDE_MODELS_IO: Record<string, never>;
  }
}

const folders = testFolders({ tier: "process" });
const fake = runtimeFakes(folders);
const providers = providerOwnership(folders);
const createClaudeProvider = providers.owning(
  unownedClaudeProvider,
  claudeCallLimits
);

beforeEach(() => {
  folders.restore(() => {
    vi.unstubAllEnvs();
  }, "the environment reset");
});
const additional = "BABOJUBOT_CLAUDE_ADDITIONAL_MODELS";

it("lists real model versions instead of only the short family names", () => {
  const ids = claudeModels.map((m) => m.id);
  expect(ids).toContain("claude-opus-5-5");
  expect(ids).toContain("claude-sonnet-5-5");
  expect(ids).toContain("claude-haiku-5-5");
  expect(ids).toContain("claude-fable-5-1");
  expect(ids).not.toContain("opus");
  expect(new Set(ids).size).toBe(ids.length);
});

it("gives the built-in list to a connection with nothing added", () => {
  expect(createClaudeProvider({ dataDir: "/tmp/product" }).models).toEqual(
    claudeModels
  );
});

it("adds new models at the end, in the order written", () => {
  vi.stubEnv(
    additional,
    JSON.stringify([
      { id: "claude-mythos-5-1", label: "Mythos 5.1" },
      { id: "gateway/custom", label: "Custom" },
    ])
  );
  const models = claudeModelsFor("claude");
  expect(models.slice(0, claudeModels.length)).toEqual(claudeModels);
  expect(models.slice(claudeModels.length)).toEqual([
    { id: "claude-mythos-5-1", label: "Mythos 5.1" },
    { id: "gateway/custom", label: "Custom" },
  ]);
});

it("renames a built-in model in place when the ID is the same", () => {
  vi.stubEnv(
    additional,
    JSON.stringify([{ id: "claude-opus-5-5", label: "Main model" }])
  );
  const models = claudeModelsFor("claude");
  expect(models).toHaveLength(claudeModels.length);
  const at = claudeModels.findIndex((m) => m.id === "claude-opus-5-5");
  expect(models[at]).toEqual({ id: "claude-opus-5-5", label: "Main model" });
});

it.each([
  [
    "not json",
    { event: "providers.model-setting-not-json", cause: "SyntaxError" },
  ],
  ['{"id":"x","label":"X"}', { event: "providers.model-setting-not-array" }],
])(
  "warns and keeps the built-in list when the setting is unusable: %s",
  (value, logged) => {
    const warn = ownedSpy(folders, () =>
      vi.spyOn(console, "warn")
    ).mockImplementation(() => {});
    vi.stubEnv(additional, value);
    expect(claudeModelsFor("claude")).toEqual(claudeModels);
    expect(loggedDiagnostics(warn.mock.calls)).toEqual([
      { ...logged, fields: { setting: additional } },
    ]);
  }
);

it("skips only the unusable rows and warns about each", () => {
  const warn = ownedSpy(folders, () =>
    vi.spyOn(console, "warn")
  ).mockImplementation(() => {});
  vi.stubEnv(
    additional,
    JSON.stringify([{ id: "kept", label: "Kept" }, { id: "no-label" }, "text"])
  );
  expect(claudeModelsFor("claude").slice(claudeModels.length)).toEqual([
    { id: "kept", label: "Kept" },
  ]);
  expect(loggedDiagnostics(warn.mock.calls)).toEqual(
    [1, 2].map((index) => ({
      event: "providers.model-setting-entry-unusable",
      fields: { setting: additional, index },
      cause: "ZodError",
    }))
  );
});

it("keeps the built-in name when a rename has nothing to show", () => {
  const warn = ownedSpy(folders, () =>
    vi.spyOn(console, "warn")
  ).mockImplementation(() => {});
  vi.stubEnv(
    additional,
    JSON.stringify([{ id: "claude-opus-5-5", label: "   " }])
  );
  expect(claudeModelsFor("claude")).toEqual(claudeModels);
  expect(loggedDiagnostics(warn.mock.calls)).toEqual([
    {
      event: "providers.model-setting-entry-unusable",
      fields: { setting: additional, index: 0 },
      cause: "ZodError",
    },
  ]);
});

it("reads the setting of that connection only", () => {
  vi.stubEnv(
    "BABOJUBOT_CLAUDE_WORK_ADDITIONAL_MODELS",
    JSON.stringify([{ id: "work-only", label: "Work" }])
  );
  expect(claudeModelsFor("claude")).toEqual(claudeModels);
  expect(claudeModelsFor("claude-work").at(-1)?.id).toBe("work-only");
});

it("hands the chosen ID to Claude unchanged, including a context suffix", async () => {
  const root = await folders.within(
    folders.make("babojubot-claude-models-"),
    "CLAUDE_MODELS_FOLDER"
  );
  const fixture = path.join(root, "model.json");
  await folders.step("CLAUDE_MODELS_IO", () =>
    writeFile(
      fixture,
      JSON.stringify({
        // 인수가 다르면 재생 프로그램이 실패로 끝나 실행 시도도 실패한다.
        argv: { "--model": "claude-opus-4-8[1m]" },
        steps: [
          { input: { type: "user" } },
          {
            frame: { type: "system", subtype: "init", session_id: "session" },
          },
          {
            frame: {
              type: "result",
              subtype: "success",
              session_id: "session",
            },
          },
          { exit: 0 },
        ],
      })
    )
  );
  const provider = createClaudeProvider({
    dataDir: root,
    command: [...fake("replay.mjs"), fixture],
  });
  const result = await folders.within(
    provider.adapter.execute(
      { ...request(), model: "claude-opus-4-8[1m]" },
      { signal: new AbortController().signal, emit: async () => {} }
    ),
    "PROVIDER_EXECUTE"
  );
  expect(result.stopReason).toBe("completed");
});
