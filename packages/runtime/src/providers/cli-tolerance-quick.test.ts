import { realClock } from "@babojubot/process";
import path from "node:path";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { createClaudeProvider as unownedClaudeProvider } from "./claude.ts";
import { cliAdapters, createCliHome, quirky } from "./cli-tolerance-support.ts";
import { runtimeFakes } from "./fake-programs-support.ts";
import { claudeCallLimits } from "./test-support.ts";
import { providerOwnership } from "./test-folders.ts";

const folders = testFolders({ tier: "quick" });
const fake = runtimeFakes(folders);
const providers = providerOwnership(folders);
const createClaudeProvider = providers.owning(
  unownedClaudeProvider,
  claudeCallLimits
);
const adapters = cliAdapters(providers, fake);
const home = () => createCliHome(folders);

describe("connections", () => {
  it("gives each named connection its own id and folder", async () => {
    const dataDir = await home();
    const provider = createClaudeProvider({
      dataDir,
      id: "claude-work",
      label: "Claude Code (work)",
      command: quirky(fake, "claude", "plain"),
      clock: realClock,
    });
    expect([provider.id, provider.label]).toEqual([
      "claude-work",
      "Claude Code (work)",
    ]);
    expect(provider.login?.env.HOME).toBe(
      path.join(dataDir, "providers/claude-work")
    );
    expect(provider.adapter.loginCommand).toContain("claude-work");
  });

  it("lets Claude take models beyond the short list", async () => {
    const { openModels } = adapters.claude(await home(), "plain");
    expect(openModels).toBe(true);
  });
});
