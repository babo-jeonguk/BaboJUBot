import { realClock } from "@babojubot/process";
import type { ProviderConnection } from "@babojubot/contracts";
import { failureOf } from "@babojubot/process/testing";
import { createFakeProvider } from "@babojubot/runtime";
import { expect, it } from "vitest";
import { createProviderRegistry } from "./providers.ts";
import { ServerStartRefused } from "./server-start-refused.ts";

const connection: ProviderConnection = createFakeProvider();
const { steer: _steer, ...withoutSteer } = connection.adapter;

it.each([
  {
    what: "nothing",
    connections: [],
  },
  {
    what: "one ID twice",
    connections: [connection, connection],
  },
  {
    what: "a connection that says it takes steers but has no way to",
    connections: [
      {
        ...connection,
        adapter: {
          ...withoutSteer,
          capabilities: { ...connection.adapter.capabilities, steer: true },
        },
      },
    ],
  },
])(
  "refuses to start with a connection list that has $what",
  ({ connections }) => {
    expect(() =>
      createProviderRegistry(connections, { clock: realClock })
    ).toThrow(
      failureOf(ServerStartRefused, {
        code: "PROVIDER_CONNECTIONS_INVALID",
      })
    );
  }
);
