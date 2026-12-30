import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { only } from "@babojubot/contracts/testing";
import { listeningAddress, realClock } from "@babojubot/process";
import { callArming } from "@babojubot/process/call-arming";
import { acquireListener } from "@babojubot/process/test-cleanup";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { entryState } from "@babojubot/process/test-support";
import { describe, expect, it, vi } from "vitest";
import { withClient } from "./client.ts";
import { logName } from "./cluster-use.ts";
import {
  EmbeddedPostgresFailure,
  clusterUrl,
  portAttempts,
  startEmbeddedCluster,
} from "./embedded.ts";
import { acquireClusterFolder, acquireEmbeddedCluster } from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 대체 port에 켜진 cluster에 data_directory를 묻는 단계. */
    EMBEDDED_PORT_QUERY: Record<string, never>;
    /** 시험용 폴더와 거절 뒤의 폴더 상태를 보는 단계. */
    EMBEDDED_PORT_FS: Record<string, never>;
  }
}

/**
 * 시험이 정한 후보 번호를 먼저 내주고 목록이 비면 실제 candidatePort를 부른다. 번호를 고르는 호출은 인수가 없어, 시험은 시작을 `portCalls.run(무장, …)`로 감싸고 대역은 불린 순간 그 무장을 잡는다.
 * `picked`는 그 호출이 고른 번호를 고른 차례대로 모두 남긴다.
 */
type PortArming = { candidates: number[]; picked: number[] };
const portCalls = callArming<PortArming>();

vi.mock("./ports.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ports.ts")>();
  return {
    candidatePort: async () => {
      const arming = portCalls.current();
      if (!arming) return actual.candidatePort();
      const next = arming.candidates.shift() ?? (await actual.candidatePort());
      arming.picked.push(next);
      return next;
    },
  };
});

/** 있으면 `file`을 지우는 일은 `failure`로 실패한다. */
const kept = vi.hoisted(() => ({
  log: undefined as { file: string; failure: Error } | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const { beforeCall } = await import("@babojubot/contracts/testing");
  const rm = beforeCall(real.rm, ([file]) => {
    const { log } = kept;
    if (log !== undefined && file === log.file) throw log.failure;
    return undefined;
  });
  return { ...real, rm, default: { ...real, rm } };
});

const owner = testFolders({ tier: "process" });
const nonEmptyText = expect.toSatisfy(
  (tail: unknown) => typeof tail === "string" && tail.trim() !== ""
);

/** 거절되면 그 폴더에 Postgres가 없음을 확인한다. */
function startScene(
  arming: PortArming,
  options: Parameters<typeof startEmbeddedCluster>[0]
) {
  return {
    start: () =>
      portCalls.run(
        arming,
        () => startEmbeddedCluster(options, realClock),
        owner
      ),
    what: "the embedded cluster",
  };
}

function startArmed(
  arming: PortArming,
  options: Parameters<typeof startEmbeddedCluster>[0]
) {
  return acquireEmbeddedCluster(owner, options, startScene(arming, options));
}

function startRefused(
  arming: PortArming,
  options: Parameters<typeof startEmbeddedCluster>[0]
) {
  return acquireEmbeddedCluster(owner, options, {
    ...startScene(arming, options),
    refused: true,
  });
}

async function occupyPort() {
  const server = await acquireListener(
    owner,
    () => net.createServer(),
    { port: 0, host: "127.0.0.1" },
    "the port-taking server"
  );
  return { port: listeningAddress(server).port };
}

const temporaryDataDir = () => acquireClusterFolder(owner);

describe("embedded Postgres port", () => {
  it("starts on another port when the free port it picked is taken before Postgres binds it", async () => {
    // 번호만 미리 받은 사이 그 port를 남이 잡으면, Postgres는 다른 빈 port로 켜져야 한다.
    const taken = await occupyPort();
    const arming: PortArming = { candidates: [taken.port], picked: [] };
    const dataDir = await temporaryDataDir();
    const cluster = await startArmed(arming, { dataDir, persistent: false });
    expect(cluster.port).not.toBe(taken.port);
    // 시험의 번호를 이 시작이 처음 받았고, 그 번호가 막혀 다시 고른 번호(마지막)에 켜졌다. 그 사이 실제로 고른 번호를 남이 잡았으면
    // 한 번 더 골랐을 수 있어 가운데는 정하지 않는다.
    expect(arming.picked[0]).toBe(taken.port);
    expect(arming.picked.at(-1)).toBe(cluster.port);
    // 묻기는 소유자가 얻는다(상한이 먼저 끝나도 정리가 그 끝을 확인한다).
    const { rows } = await owner.step("EMBEDDED_PORT_QUERY", () =>
      withClient(clusterUrl(cluster.port, "postgres"), (client) =>
        client.query<{ data_directory: string }>("show data_directory")
      )
    );
    const { data_directory: served } = only(rows, "the served data folder");
    const directories = await owner.step("EMBEDDED_PORT_FS", async () => ({
      served: fs.realpathSync(served),
      expected: fs.realpathSync(dataDir),
    }));
    expect(directories.served).toBe(directories.expected);
  });

  it("fails with the Postgres log instead of serving elsewhere when its configured port is taken", async () => {
    // 정한 port를 남이 잡았으면 그 port의 다른 프로그램에 붙지 않고 Postgres 로그와 함께 실패한다.
    const taken = await occupyPort();
    const dataDir = await temporaryDataDir();
    const arming: PortArming = { candidates: [], picked: [] };
    const refused = await startRefused(arming, {
      dataDir,
      port: taken.port,
      persistent: false,
    });
    expect(refused).toEqual(
      failureOf(EmbeddedPostgresFailure, {
        detail: {
          code: "EMBEDDED_EXITED_BEFORE_READY",
          reason: "port_taken",
          logTail: nonEmptyText,
        },
      })
    );
    expect(arming.picked).toEqual([]);
    expect(
      await owner.step("EMBEDDED_PORT_FS", async () => entryState(dataDir))
    ).toBe("absent");
  });

  it("gives up after a few taken free ports", async () => {
    // 빈 port 후보가 계속 남에게 잡혀 있으면 정한 횟수만 다시 켜고 실패한다.
    const taken = await occupyPort();
    const arming: PortArming = {
      candidates: Array.from({ length: portAttempts + 1 }, () => taken.port),
      picked: [],
    };
    const dataDir = await temporaryDataDir();
    const refused = await startRefused(arming, {
      dataDir,
      persistent: false,
    });
    expect(refused).toEqual(
      failureOf(EmbeddedPostgresFailure, {
        detail: {
          code: "EMBEDDED_EXITED_BEFORE_READY",
          reason: "port_taken",
          logTail: nonEmptyText,
        },
      })
    );
    expect(arming.picked).toEqual(
      Array.from({ length: portAttempts }, () => taken.port)
    );
  });

  // 지난 로그를 지우지 못하면 새 로그가 그 뒤에 이어진다. 지난 실패를 이번 실패의 까닭으로 읽으면 port를 바꿔 다시 켠다.
  it("does not take a bind failure of an earlier start for its own when that log could not be removed", async () => {
    const dataDir = await temporaryDataDir();
    const options = { dataDir, persistent: true };
    await owner.end(await startArmed({ candidates: [], picked: [] }, options));
    const log = path.join(dataDir, logName);
    await owner.step("EMBEDDED_PORT_FS", async () =>
      fs.writeFileSync(
        log,
        'LOG:  could not bind IPv4 address "127.0.0.1": Address already in use\nFATAL:  could not create any TCP/IP sockets\n'
      )
    );
    kept.log = { file: log, failure: new Error("injected: the log is kept") };
    owner.atClose(() => {
      kept.log = undefined;
    });
    const arming: PortArming = { candidates: [], picked: [] };
    const refused = await acquireEmbeddedCluster(owner, options, {
      start: () =>
        portCalls.run(
          arming,
          () => startEmbeddedCluster(options, realClock, ["no_such_setting=1"]),
          owner
        ),
      what: "the embedded cluster",
      refused: true,
    });
    expect(refused).toEqual(
      failureOf(EmbeddedPostgresFailure, {
        detail: {
          code: "EMBEDDED_EXITED_BEFORE_READY",
          reason: "unclassified",
          logTail: nonEmptyText,
        },
      })
    );
    expect(arming.picked).toHaveLength(1);
  });
});
