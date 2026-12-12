import type { Destination } from "@babojubot/contracts";

export const providerDestinations = {
  claude: [],
  codex: [],
  antigravity: [],
  opencode: [{ host: "models.opencode.ai", port: 443 }],
} as const satisfies Record<string, readonly Destination[]>;
