import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Clock } from "@babojubot/process";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import {
  pointsArgument,
  type PointAddress,
} from "../../test-fixtures/fixture-point.ts";
import { createAntigravityProvider } from "./antigravity.ts";
import { createClaudeProvider } from "./claude.ts";
import { createCodexProvider } from "./codex.ts";
import type { LaunchFake } from "./fake-programs-support.ts";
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

export const quirky = (
  fake: LaunchFake,
  kind: string,
  variant: string,
  points?: PointAddress
): [string, ...string[]] => [
  ...fake("quirky-cli.synthetic.mjs"),
  kind,
  variant,
  ...(points === undefined ? [] : [pointsArgument(points)]),
];

export const control = (
  emit: (activity: unknown) => Promise<void> = async () => {}
) => ({
  signal: new AbortController().signal,
  emit,
});

/** 프로그램이 멈춰 설 지점과 제품의 시한을 재는 시계. */
type Scene = { points?: PointAddress; clock?: Clock };

export const cliAdapters = (
  providers: ReturnType<typeof providerOwnership>,
  fake: LaunchFake
) => ({
  claude: providers.owning(
    (dataDir: string, variant: string, { points, clock }: Scene = {}) =>
      createClaudeProvider({
        dataDir,
        command: quirky(fake, "claude", variant, points),
        clock,
      }),
    claudeCallLimits
  ),
  "codex app-server": providers.owning(
    (dataDir: string, variant: string, { points, clock }: Scene = {}) =>
      createCodexProvider({
        dataDir,
        command: quirky(fake, "codex", variant, points),
        clock,
      }),
    codexCallLimits
  ),
  "codex exec": providers.owning(
    (dataDir: string, variant: string) =>
      createCodexProvider({
        dataDir,
        mode: "exec",
        command: quirky(fake, "codex", variant),
      }),
    codexCallLimits
  ),
  antigravity: providers.owning(
    (dataDir: string, variant: string, { points, clock }: Scene = {}) =>
      createAntigravityProvider({
        dataDir,
        command: quirky(fake, "antigravity", variant, points),
        clock,
      }),
    antigravityCallLimits
  ),
});

/** 폴더 정리(`make`)가 만들기를 시작 순간 맡으므로, 시험이 만들기 도중 끝나도 정리가 그 끝을 확인한 뒤 지운다. */
export async function createCliHome(
  folders: Pick<TieredOwner, "make" | "step" | "within">
): Promise<string> {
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
