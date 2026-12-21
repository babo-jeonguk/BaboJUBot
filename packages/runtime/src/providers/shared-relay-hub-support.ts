import type { TieredOwner } from "@babojubot/process/test-cleanup";
import type { RelayHub } from "./relay.ts";
import { attachedRelayHub } from "./test-support.ts";

export class SharedRelayHubFailure extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "SharedRelayHubFailure";
    this.code = code;
  }
}

export function relayHubShare() {
  let real: RelayHub | undefined;
  const hub: RelayHub = {
    attach: (hooks) => real!.attach(hooks),
    open: (input) => real!.open(input),
    revalidate: (organizationId) => real!.revalidate(organizationId),
    close: () => real!.close(),
  };
  return {
    hub,
    prepare: async (owner: Pick<TieredOwner, "acquire" | "within">) => {
      real = attachedRelayHub(owner);
    },
    begin: (_owner: Pick<TieredOwner, "restore">) => {},
  };
}
