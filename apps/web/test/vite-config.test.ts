import { beforeEach, expect, it, vi } from "vitest";
import { testFolders } from "@babojubot/process/testing";

const owner = testFolders({ tier: "quick" });

beforeEach(() => {
  owner.restore(() => {
    vi.resetModules();
  }, "the read config");
  owner.restore(() => {
    vi.unstubAllEnvs();
  }, "the environment");
});

it.each([
  ["http://127.0.0.1:3100", "http:"],
  ["https://api.example.test", "https:"],
])(
  "keeps the connections to an API at %s with an agent of its protocol",
  async (api, protocol) => {
    vi.stubEnv("BABOJUBOT_API", api);
    const { default: config } = await import("../vite.config.ts");
    // Node는 `protocol`이 주소와 다른 agent의 요청을 거절한다.
    expect(config.server?.proxy?.["/api"]).toMatchObject({
      target: api,
      agent: { protocol, keepAlive: true },
    });
  }
);
