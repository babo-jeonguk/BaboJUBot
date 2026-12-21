import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  folderMakeMs,
  isTieredCall,
  type ResourceOwner,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { createAntigravityProvider } from "./antigravity.ts";
import { createClaudeProvider } from "./claude.ts";
import { createCodexProvider } from "./codex.ts";
import type { providerOwnership } from "./test-folders.ts";
import {
  antigravityCallLimits,
  claudeCallLimits,
  codexCallLimits,
} from "./test-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** CLI 홈 폴더가 만들어지기까지. */
    CLI_HOME_FOLDER: Record<string, never>;
    /** CLI 홈 폴더에 프로바이더 설정을 쓰기까지. */
    CLI_HOME_WRITE: Record<string, never>;
  }
}

export const quirky = (kind: string, variant: string) =>
  [
    process.execPath,
    path.resolve("test-fixtures/quirky-cli.synthetic.mjs"),
    kind,
    variant,
  ] as [string, ...string[]];

export const control = (
  emit: (activity: unknown) => Promise<void> = async () => {}
) => ({
  signal: new AbortController().signal,
  emit,
});

export const cliAdapters = (
  providers: ReturnType<typeof providerOwnership>
) => ({
  claude: providers.owning(
    (dataDir: string, variant: string) =>
      createClaudeProvider({ dataDir, command: quirky("claude", variant) }),
    claudeCallLimits
  ),
  "codex app-server": providers.owning(
    (dataDir: string, variant: string) =>
      createCodexProvider({ dataDir, command: quirky("codex", variant) }),
    codexCallLimits
  ),
  "codex exec": providers.owning(
    (dataDir: string, variant: string) =>
      createCodexProvider({
        dataDir,
        mode: "exec",
        command: quirky("codex", variant),
      }),
    codexCallLimits
  ),
  antigravity: providers.owning(
    (dataDir: string, variant: string) =>
      createAntigravityProvider({
        dataDir,
        command: quirky("antigravity", variant),
      }),
    antigravityCallLimits
  ),
});

/** 폴더 정리(`make`)가 만들기를 시작 순간 맡으므로, 시험이 만들기 도중 끝나도 정리가 그 끝을 확인한 뒤 지운다. */
export function createCliHome(
  folders: Pick<ResourceOwner, "make" | "within">
): Promise<string>;
export function createCliHome(
  folders: Pick<TieredOwner, "make" | "step" | "within">
): Promise<string>;
export async function createCliHome(
  ...args:
    | readonly [folders: Pick<ResourceOwner, "make" | "within">]
    | readonly [folders: Pick<TieredOwner, "make" | "step" | "within">]
): Promise<string> {
  if (isTieredCall(args)) {
    const [folders] = args;
    const root = await folders.within(
      folders.make("babojubot-tolerance-"),
      "CLI_HOME_FOLDER"
    );
    await folders.step("CLI_HOME_WRITE", async () => {
      await mkdir(path.join(root, "providers/claude"), { recursive: true });
      await writeFile(path.join(root, "providers/claude/setup-token"), "login");
    });
    return root;
  }
  const [folders] = args;
  const root = await folders.within(
    folders.make("babojubot-tolerance-"),
    folderMakeMs,
    "the CLI home folder was not made"
  );
  await mkdir(path.join(root, "providers/claude"), { recursive: true });
  await writeFile(path.join(root, "providers/claude/setup-token"), "login");
  return root;
}
