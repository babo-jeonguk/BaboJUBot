import http from "node:http";
import net from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { awaitedLater, neverAborted } from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { createRelayHub, type OpenRelay, type RelayHooks } from "./relay.ts";
import { relayDrained, type RelayEnd } from "./users-ended.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 hub의 닫기가 끝나기까지. */
    RELAY_DRAIN_HUB_CLOSE: Record<string, never>;
    /** 중계가 듣기 시작해 준비되기까지. */
    RELAY_DRAIN_READY: Record<string, never>;
    /** 도구 요청의 답이 끝나기까지. */
    RELAY_DRAIN_TOOLS_ANSWER: Record<string, never>;
    /** 중계가 정책 조회를 시작하기까지. */
    RELAY_DRAIN_LOOKUP_START: Record<string, never>;
    /** 붙잡힌 조회의 연결이 끝나기까지. */
    RELAY_DRAIN_CONNECTION_END: Record<string, never>;
    /** 중계의 닫기가 끝나기까지. */
    RELAY_DRAIN_CLOSE: Record<string, never>;
    /** 중계가 쓴 일이 다 끝났다고 알리기까지. */
    RELAY_DRAIN_END: Record<string, never>;
  }
}

const folders = testFolders({ tier: "quick" });

function hub(hooks: Partial<RelayHooks>) {
  const relays = folders.acquire(
    () => createRelayHub(),
    (made, deadline) => deadline.within(made.close(), "RELAY_DRAIN_HUB_CLOSE"),
    "the relay hub"
  );
  relays.attach({
    research: async () => [],
    tools: (_req, res) => {
      res.end("{}");
    },
    protectedPorts: () => [],
    ...hooks,
  });
  return relays;
}

const identity = {
  organizationId: "00000000-0000-4000-8000-00000000000a",
  runId: "00000000-0000-4000-8000-00000000000c",
};

async function opened(relays: ReturnType<typeof hub>) {
  const relay = relays.open({ identity, required: [] });
  await folders.step("RELAY_DRAIN_READY", () => relay.ready);
  return relay;
}

/** 끝남을 기다리지 않고 그 순간 끝났는지만 본다. 끝나지 않았다는 판정은 늘 앞선 사건 뒤에 한다. */
function endOf(relay: OpenRelay) {
  const seen: { end?: RelayEnd } = {};
  const recorded = awaitedLater(
    relayDrained(relay).then((end) => {
      seen.end = end;
    })
  );
  return {
    now: () => seen.end,
    // 표시를 남기는 처리기는 끝남 바로 뒤에 돌므로 함께 기다려도 한도 밖으로 늘지 않는다.
    wait: async () => {
      const [end] = await Promise.all([
        folders.wait(
          folders.observe(relayDrained(relay), "the relay's users ending"),
          "RELAY_DRAIN_END"
        ),
        recorded,
      ]);
      return end;
    },
  };
}

const closed = (relay: OpenRelay) =>
  folders.within(
    folders.acquire(() => relay.close(), "ends by itself", "the relay's close"),
    "RELAY_DRAIN_CLOSE"
  );

function toolsAnswer(relay: OpenRelay) {
  return folders.step(
    "RELAY_DRAIN_TOOLS_ANSWER",
    (signal) =>
      new Promise<number | undefined>((resolve, reject) => {
        const request = http.request({
          socketPath: path.join(relay.directory, "tools.sock"),
          path: "/api/tools/mcp",
          agent: false,
          signal,
        });
        request.once("error", reject);
        request.once("response", (answer) => {
          answer.resume();
          answer.once("end", () => resolve(answer.statusCode));
        });
        request.end();
      }),
    { cancel: { endMs: stageTierMs.step } }
  );
}

// Windows는 Docker 격리를 지원하지 않는다(docs/providers.md 격리 실행).
describe.skipIf(process.platform === "win32")(
  "when an isolated run relay's users have ended",
  () => {
    it("does not tell its users ended early when its tools hook returns no promise", async () => {
      const relay = await opened(hub({}));
      const end = endOf(relay);
      expect(await toolsAnswer(relay)).toBe(200);
      await closed(relay);
      expect(await end.wait()).toBe("unknown");
    });

    it("tells its users ended only after the promise its tools hook returned has ended", async () => {
      const after = folders.gate();
      const relay = await opened(
        hub({
          // 답을 보낸 뒤에도 일이 남는 hook이다(기록 쓰기처럼).
          tools: async (_req, res) => {
            res.end("{}");
            await after.wait(neverAborted);
          },
        })
      );
      const end = endOf(relay);
      expect(await toolsAnswer(relay)).toBe(200);
      expect(end.now()).toBeUndefined();
      await closed(relay);
      expect(end.now()).toBeUndefined();
      after.open();
      expect(await end.wait()).toBe("drained");
    });

    it("tells its users ended only after a policy lookup it gave up waiting for at its close has ended", async () => {
      const lookup = folders.gate();
      const started = folders.signal();
      const relay = await opened(
        hub({
          research: async () => {
            started.fire();
            await lookup.wait(neverAborted);
            return [];
          },
        })
      );
      const end = endOf(relay);
      const connection = awaitedLater(
        folders.acquire(
          () => {
            const socket = net.connect(
              path.join(relay.directory, "egress.sock")
            );
            socket.on("error", () => {});
            socket.write(
              "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n"
            );
            return new Promise<void>((resolve) =>
              socket.once("close", () => resolve())
            );
          },
          "ends by itself",
          "the CONNECT connection"
        )
      );
      await folders.wait(started.arrived, "RELAY_DRAIN_LOOKUP_START");
      await closed(relay);
      await folders.within(connection, "RELAY_DRAIN_CONNECTION_END");
      expect(end.now()).toBeUndefined();
      lookup.open();
      expect(await end.wait()).toBe("drained");
    });
  }
);
