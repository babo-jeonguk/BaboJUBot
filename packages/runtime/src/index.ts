import type { ProviderConnection } from "@babojubot/contracts";
import { createClaudeProvider } from "./providers/claude.ts";
import { createCodexProvider } from "./providers/codex.ts";
import { createOpenCodeProvider } from "./providers/opencode.ts";
import { createAntigravityProvider } from "./providers/antigravity.ts";
import { createKiroProvider } from "./providers/kiro.ts";
import { createGrokProvider } from "./providers/grok.ts";
import { createCursorProvider } from "./providers/cursor.ts";
import type { ContainerSettings } from "./providers/container.ts";
import { RuntimeFailure } from "./providers/runtime-failure.ts";

export * from "./scripted.ts";
export * from "./providers.ts";
export * from "./tools-client.ts";
export * from "./fake-channel.ts";
export * from "./providers/claude.ts";
export * from "./providers/codex.ts";
export * from "./providers/opencode.ts";
export * from "./providers/antigravity.ts";
export * from "./providers/kiro.ts";
export * from "./providers/grok.ts";
export * from "./providers/cursor.ts";
export type { ContainersCleared } from "./providers/owned-folder.ts";
export {
  collectRunFolders,
  processRecordPids,
  recoverProviderProcesses,
} from "./providers/recovery.ts";
export { cleanupList, type CleanupSubject } from "./providers/cleanup-list.ts";
export { prepareRunSupervisor } from "./providers/supervisor-notice.ts";
export { acceptQueryLeft } from "./providers/left-runs.ts";
export { sharedVariables } from "./providers/process.ts";
export * from "./providers/login.ts";
export * from "./providers/container.ts";
export * from "./providers/credential-relay.ts";
export * from "./providers/relay.ts";
export * from "./providers/egress-policy.ts";
export * from "./providers/destinations.ts";

type ConnectionOptions = {
  dataDir: string;
  mode?: "app-server" | "exec";
  id?: string;
  label?: string;
  container?: ContainerSettings;
};
const kinds = new Map<
  string,
  (options: ConnectionOptions) => ProviderConnection
>([
  ["claude", createClaudeProvider],
  ["codex", createCodexProvider],
  ["opencode", createOpenCodeProvider],
  ["antigravity", createAntigravityProvider],
  ["kiro", createKiroProvider],
  ["grok", createGrokProvider],
  ["cursor", createCursorProvider],
]);
export function createConnection(
  name: string,
  options: {
    dataDir: string;
    mode?: "app-server" | "exec";
    container?: ContainerSettings;
  }
) {
  const [kind = "", account] = name.split(":");
  const create = kinds.get(kind);
  if (!create)
    throw new RuntimeFailure(
      "UNKNOWN_PROVIDER_CONNECTION",
      `Unknown provider connection: ${name}`
    );
  const base = create({
    dataDir: options.dataDir,
    mode: options.mode,
    container: options.container,
  });
  if (!account) return base;
  return create({
    dataDir: options.dataDir,
    mode: options.mode,
    id: `${kind}-${account}`,
    label: `${base.label} (${account})`,
    container: options.container,
  });
}
