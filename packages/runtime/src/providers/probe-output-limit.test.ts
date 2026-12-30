import { realClock, type Clock } from "@babojubot/process";
import { mkdir, readFile, symlink } from "node:fs/promises";
import path from "node:path";
import { hasErrorCode, orIfMissing } from "@babojubot/contracts";
import { fileLinks } from "@babojubot/process/test-support";
import { failureOf, needs, testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { createAntigravityProvider } from "./antigravity.ts";
import { createClaudeProvider } from "./claude.ts";
import { createCodexProvider } from "./codex.ts";
import { createCursorProvider } from "./cursor.ts";
import { createGrokProvider } from "./grok.ts";
import { createKiroProvider } from "./kiro.ts";
import { createOpenCodeProvider } from "./opencode.ts";
import { ProbeFailure } from "./probe-failure.ts";
import {
  antigravityCallLimits,
  claudeCallLimits,
  codexCallLimits,
  cursorCallLimits,
  grokCallLimits,
  kiroCallLimits,
  openCodeCallLimits,
} from "./test-support.ts";
import { providerOwnership } from "./test-folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 출력 상한 시험의 폴더가 만들어지기까지. */
    PROBE_LIMIT_FOLDER: Record<string, never>;
    /** 출력 상한 시험의 파일 읽기와 링크 만들기. */
    PROBE_LIMIT_IO: Record<string, never>;
    /** 준비 확인이나 모델 목록 하나가 끝나기까지. */
    PROBE_LIMIT_CALL: Record<string, never>;
  }
}

const folders = testFolders({ tier: "process" });
const providers = providerOwnership(folders);
type Options = {
  dataDir: string;
  command: [string, ...string[]];
  clock: Clock;
  now: () => Date;
};
const antigravity = providers.owning(
  createAntigravityProvider,
  antigravityCallLimits
);
const claude = providers.owning(createClaudeProvider, claudeCallLimits);
const codex = providers.owning(createCodexProvider, codexCallLimits);
const cursor = providers.owning(createCursorProvider, cursorCallLimits);
const grok = providers.owning(createGrokProvider, grokCallLimits);
const kiro = providers.owning(createKiroProvider, kiroCallLimits);
const opencode = providers.owning(createOpenCodeProvider, openCodeCallLimits);

const root = () =>
  folders.within(folders.make("probe-limit-"), "PROBE_LIMIT_FOLDER");
/** 어느 확인 명령의 상한보다도 길다. */
const overLimit = 1024 * 1024 + 1;
/** 받은 인수를 남기고, `--version`이 아니면 글을 상한 너머까지 채워 낸다. */
const printing = (
  dataDir: string,
  { text, exit, stream }: { text: string; exit: number; stream: string }
): Options => ({
  dataDir,
  clock: realClock,
  now: () => new Date(),
  command: [
    process.execPath,
    "-e",
    `const args = process.argv.slice(1);
require("node:fs").appendFileSync(${JSON.stringify(path.join(dataDir, "calls"))}, JSON.stringify(args) + "\\n");
if (args[0] !== "--version") {
  process.exitCode = ${exit};
  process.${stream}.write(${JSON.stringify(text)}.padEnd(${overLimit}));
}`,
    "--",
  ],
});
const calls = (dataDir: string) =>
  folders.step("PROBE_LIMIT_IO", async () =>
    (
      await orIfMissing(
        () => readFile(path.join(dataDir, "calls"), "utf8"),
        hasErrorCode("ENOENT"),
        ""
      )
    )
      .split("\n")
      .filter(Boolean)
      .map((line): unknown => JSON.parse(line))
  );

describe("output over the limit of a short command", () => {
  // 앞부분만 읽으면 저마다 로그인이 없다거나 준비됐다고 판단할 글이다.
  it.each([
    ["antigravity", antigravity, 1, "stderr", "Please sign in"],
    ["claude", claude, 1, "stdout", "{}"],
    ["codex", codex, 1, "stderr", "Not logged in"],
    ["cursor", cursor, 0, "stdout", '{"isAuthenticated":true}'],
    ["cursor", cursor, 1, "stdout", '{"isAuthenticated":false}'],
    ["grok", grok, 0, "stdout", "You are logged in with one"],
    ["grok", grok, 1, "stderr", "Not logged in"],
    ["kiro", kiro, 0, "stdout", '{"account":"one"}'],
    ["kiro", kiro, 1, "stdout", '{"account":null}'],
  ] as const)(
    "decides no readiness: %s",
    async (_name, create, exit, stream, text) => {
      const provider = create(printing(await root(), { text, exit, stream }));
      expect(
        await folders.within(
          provider.adapter.checkReadiness(new AbortController().signal),
          "PROBE_LIMIT_CALL"
        )
      ).toEqual({ status: "not_ready", reason: "check_failed" });
    }
  );

  it.each([
    ["antigravity", antigravity, "one\tOne\n"],
    ["grok", grok, '{"models":[{"id":"one"}]}'],
    ["kiro", kiro, '{"models":[{"model_id":"one"}]}'],
  ] as const)("lists no models: %s", async (_name, create, text) => {
    const provider = create(
      printing(await root(), { text, exit: 0, stream: "stdout" })
    );
    expect(
      await folders.rejection(
        provider.listModels(new AbortController().signal),
        "PROBE_LIMIT_CALL"
      )
    ).toEqual(failureOf(ProbeFailure, { code: "OUTPUT_OVER_LIMIT" }));
  });

  it("does not ask Kiro again without --format because of it", async () => {
    const dataDir = await root();
    const provider = kiro(
      printing(dataDir, {
        text: "error: unexpected argument '--format' found",
        exit: 2,
        stream: "stderr",
      })
    );
    await folders.within(
      provider.adapter.checkReadiness(new AbortController().signal),
      "PROBE_LIMIT_CALL"
    );
    expect(await calls(dataDir)).toEqual([["whoami", "--format", "json"]]);
  });
});

it(
  "does not call the program missing when a folder is",
  needs(fileLinks()),
  async () => {
    const dataDir = await root();
    await folders.step("PROBE_LIMIT_IO", async () => {
      await mkdir(path.join(dataDir, "providers"));
      await symlink(
        path.join(dataDir, "nowhere"),
        path.join(dataDir, "providers", "opencode")
      );
    });
    const provider = opencode(
      printing(dataDir, { text: "", exit: 0, stream: "stdout" })
    );
    expect(
      await folders.within(
        provider.adapter.checkReadiness(new AbortController().signal),
        "PROBE_LIMIT_CALL"
      )
    ).toEqual({ status: "not_ready", reason: "check_failed" });
    expect(await calls(dataDir)).toEqual([]);
  }
);
