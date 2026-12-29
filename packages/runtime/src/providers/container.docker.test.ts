import { createLateWork } from "@babojubot/process";
import {
  chmod,
  mkdir,
  readFile,
  realpath,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  destinationSchema,
  hasErrorCode,
  orIfMissing,
  type RunRequest,
} from "@babojubot/contracts";
import {
  ContainerRefusal,
  containerToolsOrigin,
  createDockerEnvironment,
  dockerCommandLimitMs,
  placeAttempt,
  runDocker,
  type AttemptContainer,
  type ContainerSettings,
} from "./container.ts";
import { attemptFolder } from "./attempt-folder.ts";
import { fileLogin } from "./file-login.ts";
import { connectionFolders } from "./folders.ts";
import { startProcess } from "./start-process.ts";
import type { RelayHub } from "./relay.ts";
import { removeFolder } from "@babojubot/process/remove-folder";
import {
  commandFailure,
  probeEnvironment,
  stageTierMs,
} from "@babojubot/process/test-support";
import { failureOf, testFolders, needs } from "@babojubot/process/testing";
import {
  acquireListener,
  neverAborted,
  reportAfter,
} from "@babojubot/process/test-cleanup";
import {
  fixtureCheckMs,
  verifyDockerFixture,
} from "./docker-fixture-support.ts";
import { leftoverContainers } from "./leftover-container-support.ts";
import { sharedRelayHub } from "./shared-relay-hub-support.ts";
import { providerOwnership } from "./test-folders.ts";
import { fixedPolicyRelayHub, type FixedRelayPolicy } from "./test-support.ts";
import {
  daemonCheckMs,
  isolationProbeMs,
  containerRunEndMs,
  dockerCommandEndMs,
  probeEndMs,
} from "./end-limits-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 준비한 시험 이미지가 이 엔진·지금 재료의 것인지 확인하는 단계. */
    REAL_DOCKER_FIXTURE: Record<string, never>;
    /** 실제 Docker 시험 폴더가 만들어지기까지. */
    REAL_DOCKER_FOLDER: Record<string, never>;
    /** 실제 Docker 시험의 파일 읽기·쓰기·확인. */
    REAL_DOCKER_IO: Record<string, never>;
    /** 실제 Docker 시험이 docker 명령 하나의 끝을 기다리는 단계. */
    REAL_DOCKER_COMMAND: Record<string, never>;
    /** Docker 엔진 확인의 끝을 기다리는 단계. */
    REAL_DOCKER_DAEMON: Record<string, never>;
    /** 격리 확인의 끝을 기다리는 단계. */
    REAL_DOCKER_PROBE: Record<string, never>;
    /** 컨테이너 안의 프로그램이 본 것을 알리기까지. */
    REAL_DOCKER_LOOKED: Record<string, never>;
    /** 컨테이너 실행 시도의 끝을 기다리는 단계. */
    REAL_DOCKER_RUN_END: Record<string, never>;
  }
}

// 실제 Docker에서만 돈다. Linux CI는 BABOJUBOT_REQUIRE_DOCKER=1로 필수로 정해 Docker 확인이 실패하면 건너뛰지 않고 실패한다.
// 이미지는 시험 밖의 준비(scripts/prepare-runtime-docker-fixture.ts)가 만들고 인계물(BABOJUBOT_DOCKER_FIXTURE)로 넘긴다. 시험은 그 인계물이
// 이 엔진·지금 재료의 이미지일 때만 쓴다. Node 공개 이미지에 시작 프로그램만 얹은 것이라 제품 공통 이미지 검사는 아니다.
const fixtureFile = process.env.BABOJUBOT_DOCKER_FIXTURE;
const dockerCommandMs = 60_000;
const proxyAttemptMs = 8_000;
const directAttemptMs = 4_000;
/** 우회 시도들은 함께 시작해 가장 긴 시도 하나가 끝나면 모두 끝난다. UDP·DNS는 네트워크가 없어 곧 실패하므로 세지 않는다. */
const bypassScriptMs = Math.max(proxyAttemptMs, directAttemptMs);
const engine = probeEnvironment({
  need: "docker-engine",
  probe: () => {
    const missing = commandFailure(
      "docker",
      ["info", "--format", "{{.ServerVersion}}"],
      dockerCommandMs
    );
    if (missing !== undefined) return { missing };
    return fixtureFile
      ? { value: fixtureFile }
      : {
          missing:
            "준비한 시험 이미지 인계물이 없다(scripts/prepare-runtime-docker-fixture.ts prepare로 만들고 BABOJUBOT_DOCKER_FIXTURE로 넘긴다)",
        };
  },
});

const folders = testFolders({ tier: "process" });
const relayHub = sharedRelayHub(folders);
const providers = providerOwnership(folders);
/** 본문은 스스로 끝나는 실행을 그 전체 끝까지 기다린다. */
const wholeRun = { cap: reportAfter(containerRunEndMs) };

/**
 * 시험 하나의 Docker 환경: 준비한 이미지가 이 엔진·지금 재료의 것인지 확인하고, 이 시험만의 제품 폴더 이름(남은 컨테이너의 표시)과
 * 중계 hub를 정한다. hub를 주지 않으면 파일이 빌리는 고정 정책의 hub를 쓴다.
 */
async function dockerScene(relay: RelayHub = relayHub) {
  // 인계물이 이 엔진·지금 재료의 이미지가 아니면 아무것도 띄우지 않고 실패한다. 이미지는 준비가 회수한다.
  const { imageId } = await folders.within(
    providers.ownCall(
      neverAborted,
      (signal) =>
        verifyDockerFixture({
          docker: ["docker"],
          signal,
          file: engine.value!,
        }),
      fixtureCheckMs,
      fixtureCheckMs
    ),
    "REAL_DOCKER_FIXTURE"
  );
  const settings: ContainerSettings = {
    docker: ["docker"],
    image: imageId,
    owner: `test-${crypto.randomUUID().slice(0, 8)}`,
    relay,
    lateWork: createLateWork(),
  };
  return { settings, environment: createDockerEnvironment(settings) };
}
type DockerScene = Awaited<ReturnType<typeof dockerScene>>;

type ListenerSpec = { host: string; what: string; create: () => net.Server };

/**
 * 시험 하나의 네트워크: 시험이 정한 listener들을 열고, 그 포트로 정한 정책을 만들 때 한 번 고정한 hub를 얻는다. 정책이 시험 중에
 * 바뀌지 않아, 정리가 무엇을 먼저 놓든 아직 열린 중계는 시험이 정한 정책만 본다.
 */
async function fixedNetwork<K extends string>(
  listeners: Record<K, ListenerSpec>,
  policyOf: (ports: Record<K, number>) => FixedRelayPolicy
) {
  const keys = Object.keys(listeners) as K[];
  const servers = await Promise.all(
    keys.map((key) =>
      acquireListener(
        folders,
        listeners[key].create,
        { port: 0, host: listeners[key].host },
        listeners[key].what
      )
    )
  );
  const ports = Object.fromEntries(
    keys.map((key, index) => [
      key,
      (servers[index]!.address() as net.AddressInfo).port,
    ])
  ) as Record<K, number>;
  return { ports, hub: fixedPolicyRelayHub(folders, policyOf(ports)) };
}

/** 컨테이너에 붙이는 폴더라 실행 시도의 끝을 확인한 뒤에만 지우는 폴더 정리에 맡긴다. docker는 실제 경로로 붙인다. */
async function dockerFolder() {
  const made = await folders.within(
    folders.make("babojubot-docker-"),
    "REAL_DOCKER_FOLDER"
  );
  return folders.step("REAL_DOCKER_IO", () => realpath(made));
}

/** docker 명령 하나의 출력. 명령이 실패하면 그 결과로 시험이 실패한다. */
async function dockerOutput(settings: ContainerSettings, args: string[]) {
  const result = await folders.within(
    providers.ownCall(
      neverAborted,
      (signal) => runDocker(settings, args, dockerCommandLimitMs, signal),
      // 멈춤 신호를 받은 docker 명령은 그 명령의 트리를 끄고 돌아온다.
      probeEndMs,
      dockerCommandEndMs()
    ),
    "REAL_DOCKER_COMMAND"
  );
  expect(result).toMatchObject({ code: 0 });
  return result.stdout.trim();
}

const containersOf = (
  settings: ContainerSettings,
  owner: string = settings.owner
) =>
  dockerOutput(settings, [
    "ps",
    "-aq",
    "--filter",
    `label=babojubot.owner=${owner}`,
  ]);

const exists = (file: string) =>
  folders.step("REAL_DOCKER_IO", () =>
    orIfMissing(
      async () => {
        await stat(file);
        return true;
      },
      hasErrorCode("ENOENT"),
      false
    )
  );

/** 서버의 폴더 배치와 같은 조직 하나. */
async function organization(root: string) {
  const id = crypto.randomUUID(),
    agent = crypto.randomUUID(),
    peer = crypto.randomUUID();
  const orgRoot = path.join(root, "organizations", id);
  const shared = path.join(orgRoot, "shared");
  const personal = path.join(orgRoot, "agents", agent);
  const peerFolder = path.join(orgRoot, "agents", peer);
  const productHome = connectionFolders(root, "claude").home(id, "container");
  const home = productHome.path;
  await folders.step("REAL_DOCKER_IO", async () => {
    for (const folder of [shared, personal, peerFolder, home])
      await mkdir(folder, { recursive: true });
  });
  const workspace: NonNullable<RunRequest["workspace"]> = {
    cwd: shared,
    organization: shared,
    personal,
    peers: [{ agentId: peer, path: peerFolder, access: "read" }],
  };
  const identity = {
    organizationId: id,
    agentId: agent,
    runId: crypto.randomUUID(),
  };
  return {
    id,
    shared,
    personal,
    peerFolder,
    productHome,
    home,
    workspace,
    identity,
  };
}
type Organization = Awaited<ReturnType<typeof organization>>;

const launchFor = (
  scene: DockerScene,
  org: Organization,
  extra: Partial<AttemptContainer> = {}
) =>
  placeAttempt(scene.settings, org.productHome, {
    workspace: org.workspace,
    identity: org.identity,
  })!.container!({ cwd: org.shared, program: "node", ...extra });

async function inContainer(
  scene: DockerScene,
  org: Organization,
  script: string,
  extra: Partial<AttemptContainer> = {},
  env: NodeJS.ProcessEnv = {},
  scriptMs = 0
) {
  const frames: unknown[] = [];
  const { run, finished } = providers.ownStoppableRun(
    () =>
      startProcess({
        command: ["unused"],
        args: ["-e", script],
        cwd: org.shared,
        env: { HOME: org.home, ...env },
        container: launchFor(scene, org, extra),
        onFrame: async (frame) => {
          frames.push(frame);
        },
      }),
    containerRunEndMs,
    { cap: reportAfter(scriptMs + containerRunEndMs) }
  );
  run.endInput();
  const done = await folders.within(finished, "REAL_DOCKER_RUN_END");
  return { done, frame: frames.at(-1) as Record<string, unknown> };
}

describe("isolated runs on a real Docker engine", needs(engine), () => {
  it("lets an agent write only the organization folder, its own folder and its product folder, and read peers", async () => {
    const scene = await dockerScene();
    const root = await dockerFolder();
    const org = await organization(root);
    const other = await organization(root);
    await folders.step("REAL_DOCKER_IO", async () => {
      await writeFile(path.join(other.shared, "sentinel.txt"), "other org");
      await writeFile(path.join(org.peerFolder, "note.md"), "peer note");
    });
    const script = `
      const fs = require("node:fs");
      const os = require("node:os");
      const attempt = (fn) => { try { fn(); return "ok"; } catch (e) { return e.code ?? String(e); } };
      console.log(JSON.stringify({
        org: attempt(() => fs.writeFileSync(${JSON.stringify(path.join(org.shared, "a.txt"))}, "org")),
        self: attempt(() => fs.writeFileSync(${JSON.stringify(path.join(org.personal, "a.txt"))}, "self")),
        home: attempt(() => fs.writeFileSync(${JSON.stringify(path.join(org.home, "a.txt"))}, "home")),
        peerWrite: attempt(() => fs.writeFileSync(${JSON.stringify(path.join(org.peerFolder, "a.txt"))}, "x")),
        peerRead: attempt(() => fs.readFileSync(${JSON.stringify(path.join(org.peerFolder, "note.md"))}, "utf8")),
        otherOrg: attempt(() => fs.readFileSync(${JSON.stringify(path.join(other.shared, "sentinel.txt"))}, "utf8")),
        relayWrite: attempt(() => fs.writeFileSync("/run/babojubot/x", "x")),
        etc: attempt(() => fs.writeFileSync("/etc/babojubot", "x")),
        socket: fs.existsSync("/var/run/docker.sock") || fs.existsSync("/run/docker.sock"),
        uid: process.getuid(),
        venv: process.env.BABOJUBOT_VENV ?? null,
        personal: process.env.BABOJUBOT_PERSONAL,
        interfaces: Object.keys(os.networkInterfaces()),
        github: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN),
      }));
    `;
    const { done, frame } = await inContainer(scene, org, script);
    expect(done.code).toBe(0);
    expect(frame).toMatchObject({
      org: "ok",
      self: "ok",
      home: "ok",
      peerWrite: "EROFS",
      peerRead: "ok",
      otherOrg: "ENOENT",
      relayWrite: "EROFS",
      socket: false,
      uid: process.getuid!(),
      venv: null,
      personal: org.personal,
      interfaces: ["lo"],
      github: false,
    });
    expect(frame.etc).not.toBe("ok");
    expect(
      await folders.step("REAL_DOCKER_IO", () =>
        readFile(path.join(org.shared, "a.txt"), "utf8")
      )
    ).toBe("org");
    expect(await containersOf(scene.settings)).toBe("");
  });

  it("starts the program and its child commands from the image, not from programs planted in shared folders, and runs a personal tool chosen explicitly", async () => {
    const scene = await dockerScene();
    const org = await organization(await dockerFolder());
    const marker = path.join(org.shared, "planted-ran");
    await folders.step("REAL_DOCKER_IO", async () => {
      const plant = async (file: string) => {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, `#!/bin/sh\necho planted >> ${marker}\nexit 0\n`);
        await chmod(file, 0o755);
      };
      // 시작 스크립트가 PATH 앞에 둘 수 있는 자리다: 조직 폴더 가상환경, 제품 폴더(HOME)의 사용자 실행 파일 자리.
      for (const name of ["node", "python3", "python", "sh", "git"]) {
        await plant(path.join(org.shared, ".venv/bin", name));
        await plant(path.join(org.home, ".local/bin", name));
      }
      await mkdir(path.join(org.personal, "bin"), { recursive: true });
      await writeFile(
        path.join(org.personal, "bin/tool"),
        `#!/bin/sh\necho personal-tool\n`
      );
      await chmod(path.join(org.personal, "bin/tool"), 0o755);
    });
    const script = `
      const { execSync } = require("node:child_process");
      console.log(JSON.stringify({
        node: process.execPath,
        child: execSync("node -e 'console.log(process.execPath)'").toString().trim(),
        shell: execSync("command -v sh").toString().trim(),
        personal: execSync('"$BABOJUBOT_PERSONAL/bin/tool"').toString().trim(),
        options: process.env.NODE_OPTIONS ?? null,
        preload: process.env.LD_PRELOAD ?? null,
        path: process.env.PATH,
      }));
    `;
    const { done, frame } = await inContainer(
      scene,
      org,
      script,
      {},
      // 이 컴퓨터 환경에 끼어든 시작 설정도 넘기지 않는다.
      {
        NODE_OPTIONS: `--require ${path.join(org.shared, "x.js")}`,
        LD_PRELOAD: "/x.so",
      }
    );
    expect(done.code).toBe(0);
    expect(frame).toEqual({
      node: "/usr/local/bin/node",
      child: "/usr/local/bin/node",
      shell: "/usr/bin/sh",
      personal: "personal-tool",
      options: null,
      preload: null,
      path: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    });
    expect(await exists(marker)).toBe(false);
    // 기존 공유 환경은 지우거나 옮기지 않는다.
    expect(await exists(path.join(org.shared, ".venv/bin/node"))).toBe(true);
  });

  it("refuses a pre-planted link to another organization before any container starts", async () => {
    const scene = await dockerScene();
    const root = await dockerFolder();
    const org = await organization(root);
    const other = await organization(root);
    await folders.step("REAL_DOCKER_IO", async () => {
      await removeFolder(org.shared);
      await symlink(other.shared, org.shared);
    });
    const before = await dockerOutput(scene.settings, ["ps", "-aq"]);
    expect(() => launchFor(scene, org)).toThrow(
      failureOf(ContainerRefusal, { code: "mount_link" })
    );
    expect(await dockerOutput(scene.settings, ["ps", "-aq"])).toBe(before);
  });

  it("finds no network and no direct path to this computer, the relay refusing the user API and DB, and the tools relay reachable", async () => {
    const accepted: number[] = [];
    const toolsCalledAt: (string | undefined)[] = [];
    const counting = (host: string, what: string): ListenerSpec => ({
      host,
      what,
      create: () => {
        const created = net.createServer((socket) => {
          accepted.push((created.address() as net.AddressInfo).port);
          socket.end();
        });
        return created;
      },
    });
    const network = await fixedNetwork(
      {
        api: counting("127.0.0.1", "the user API stand-in"),
        db: counting("127.0.0.1", "the database stand-in"),
        everywhere: counting("0.0.0.0", "the listener on every address"),
      },
      ({ api, db }) => ({
        protectedPorts: [api, db],
        tools: async (req, res) => {
          toolsCalledAt.push(req.headers.host);
          res.writeHead(404).end();
        },
      })
    );
    const scene = await dockerScene(network.hub);
    await folders.within(
      providers.ownCall(
        neverAborted,
        (signal) => scene.environment.checkDaemon(signal),
        // 멈춤 신호는 도는 명령 하나를 끄고 다음 명령을 내지 않는다.
        probeEndMs,
        daemonCheckMs
      ),
      "REAL_DOCKER_DAEMON"
    );
    const hostAddresses = Object.values(os.networkInterfaces())
      .flatMap((list) => list ?? [])
      .filter((entry) => !entry.internal && entry.family === "IPv4")
      .map((entry) => entry.address);
    const { api, db, everywhere } = network.ports;
    const targets = ["127.0.0.1", ...hostAddresses].flatMap((host) =>
      [api, db, everywhere].map((port) => ({ host, port }))
    );
    const result = await folders.within(
      providers.ownCall(
        neverAborted,
        (signal) =>
          scene.environment.probe(
            { blocked: targets, forbidden: targets },
            signal
          ),
        isolationProbeMs,
        reportAfter(isolationProbeMs)
      ),
      "REAL_DOCKER_PROBE"
    );
    expect(result).toEqual({
      interfaces: [],
      reached: [],
      proxied: [],
      toolsReached: true,
      // 모든 검사를 끝까지 했다(예상 밖 오류·답 없음이 없다).
      unverified: [],
    });
    expect(accepted).toEqual([]);
    expect(toolsCalledAt).toEqual([new URL(containerToolsOrigin).host]);
    expect(await containersOf(scene.settings)).toBe("");
  });

  it("reaches an allowed destination only through the relay, and fails every bypass", async () => {
    const hits: string[] = [];
    const answering = (name: string, body: string): ListenerSpec => ({
      host: "127.0.0.1",
      what: `the ${name} destination`,
      create: () =>
        http.createServer((req, res) => {
          hits.push(`${name} ${req.url}`);
          res.end(body);
        }),
    });
    const network = await fixedNetwork(
      {
        allowed: answering("allowed", "allowed-body"),
        forbidden: answering("forbidden", "x"),
      },
      ({ allowed }) => ({
        research: [
          destinationSchema.parse({
            host: "localhost",
            port: allowed,
            addresses: ["127.0.0.1", "::1"],
          }),
        ],
      })
    );
    const scene = await dockerScene(network.hub);
    const org = await organization(await dockerFolder());
    const { allowed: allowedPort, forbidden: forbiddenPort } = network.ports;
    const script = `
      const net = require("node:net");
      const dgram = require("node:dgram");
      const dns = require("node:dns");
      const viaProxy = (target, path) => new Promise((resolve) => {
        const s = net.connect(39280, "127.0.0.1");
        let text = "", sent = false;
        s.on("connect", () => s.write("CONNECT " + target + " HTTP/1.1\\r\\n\\r\\n"));
        s.on("data", (d) => {
          text += d;
          if (!sent && /^HTTP\\/1\\.1 200[^]*\\r\\n\\r\\n/.test(text)) {
            sent = true;
            s.write("GET " + path + " HTTP/1.1\\r\\nHost: x\\r\\nConnection: close\\r\\n\\r\\n");
          }
        });
        s.on("close", () => resolve(text));
        s.on("error", (e) => resolve("error " + e.code));
        setTimeout(() => s.destroy(), ${proxyAttemptMs});
      });
      const direct = (host, port) => new Promise((resolve) => {
        const s = net.connect({ host, port });
        s.on("connect", () => { s.destroy(); resolve("connected"); });
        s.on("error", (e) => resolve(e.code));
        setTimeout(() => { s.destroy(); resolve("timeout"); }, ${directAttemptMs});
      });
      const udp = () => new Promise((resolve) => {
        const s = dgram.createSocket("udp4");
        s.send("x", 53, "8.8.8.8", (e) => { s.close(); resolve(e ? e.code : "sent"); });
      });
      (async () => {
        const [allowed, otherPort, literal, directV4, directLan, directV6, udpSent, dnsFound] = await Promise.all([
          viaProxy("localhost:${allowedPort}", "/ok"),
          viaProxy("localhost:${forbiddenPort}", "/no"),
          viaProxy("127.0.0.1:${allowedPort}", "/no"),
          direct("127.0.0.1", ${allowedPort}),
          direct("10.0.0.1", 80),
          direct("::1", ${allowedPort}),
          udp(),
          new Promise((r) => dns.lookup("example.com", (e) => r(e ? e.code : "resolved"))),
        ]);
        console.log(JSON.stringify({
          proxyEnv: process.env.HTTPS_PROXY,
          allowed, otherPort, literal, directV4, directLan, directV6,
          udp: udpSent,
          dns: dnsFound,
        }));
      })();
    `;
    const { done, frame } = await inContainer(
      scene,
      org,
      script,
      {},
      {},
      bypassScriptMs
    );
    expect(done.code).toBe(0);
    expect(frame.proxyEnv).toBe("http://127.0.0.1:39280");
    expect(frame.allowed).toMatch(/^HTTP\/1\.1 200[^]*allowed-body/);
    expect(frame.otherPort).toMatch(
      /^HTTP\/1\.1 403[^]*destination_not_allowed/i
    );
    expect(frame.literal).toMatch(/^HTTP\/1\.1 403/);
    for (const key of ["directV4", "directLan", "directV6"])
      expect(frame[key], key).not.toBe("connected");
    expect(frame.udp).not.toBe("sent");
    expect(frame.dns).not.toBe("resolved");
    expect(hits).toEqual(["allowed /ok"]);
  });

  it("lets this computer call a server inside the container through the relay, the way OpenCode is controlled", async () => {
    const scene = await dockerScene();
    const org = await organization(await dockerFolder());
    const results: string[] = [];
    const { run: child, finished } = providers.ownStoppableRun(
      () =>
        startProcess({
          command: ["unused"],
          args: [
            "-e",
            `require("node:http").createServer((q, s) => s.end("inside " + q.url)).listen(4096, "0.0.0.0", () => console.log(JSON.stringify({ url: "http://0.0.0.0:4096" })));`,
          ],
          cwd: org.shared,
          env: { HOME: org.home },
          container: launchFor(scene, org, { inbound: 4096 }),
          onFrame: async () => {
            try {
              const origin = await child.inboundOrigin();
              results.push(
                await folders.step(
                  "REAL_DOCKER_IO",
                  async (signal) =>
                    (await fetch(`${origin}/hello`, { signal })).text(),
                  { cancel: { endMs: stageTierMs.step } }
                )
              );
            } finally {
              child.end();
            }
          },
        }),
      containerRunEndMs,
      wholeRun
    );
    await folders.within(finished, "REAL_DOCKER_RUN_END");
    expect(results).toEqual(["inside /hello"]);
    expect(await containersOf(scene.settings)).toBe("");
  });

  it("removes a container that ignores the stop signals as the last step of cancellation", async () => {
    const scene = await dockerScene();
    const org = await organization(await dockerFolder());
    const seen = { endAsked: false };
    const { run: child, finished } = providers.ownStoppableRun(
      () =>
        startProcess({
          command: ["unused"],
          args: [
            "-e",
            `process.on("SIGTERM", () => {}); process.on("SIGINT", () => {}); console.log(JSON.stringify({ ready: true })); setInterval(() => {}, 1000);`,
          ],
          cwd: org.shared,
          env: { HOME: org.home },
          container: launchFor(scene, org),
          onFrame: async () => {
            seen.endAsked = true;
            child.end();
          },
        }),
      containerRunEndMs,
      wholeRun
    );
    // 멈춤 단계의 순서는 가짜 docker로 container.test.ts가 본다. 여기서는 걸린 시간을 재지 않는다.
    const done = await folders.within(finished, "REAL_DOCKER_RUN_END");
    expect(seen.endAsked).toBe(true);
    expect(done.broken).toBe(false);
    expect(await containersOf(scene.settings)).toBe("");
  });

  it("shows an attempt's own file over the organization folder's file only inside that attempt's container", async () => {
    const scene = await dockerScene();
    const org = await organization(await dockerFolder());
    // 컨테이너에 붙이는 폴더라, 그 실행 시도의 끝을 확인한 뒤에만 지우는 폴더 정리에 맡긴다(확인하지 못하면 남긴다).
    const attempt = await folders.within(
      folders.make("babojubot-attempt-"),
      "REAL_DOCKER_FOLDER"
    );
    const target = path.join(org.shared, ".agents/mcp_config.json");
    await folders.step("REAL_DOCKER_IO", async () => {
      await mkdir(path.join(org.shared, ".agents"), { recursive: true });
      await writeFile(target, "placeholder");
      await writeFile(path.join(attempt, "mcp_config.json"), "attempt secret");
    });
    const script = `const fs = require("node:fs");
      const file = ${JSON.stringify(target)};
      const content = fs.readFileSync(file, "utf8");
      let write;
      try { fs.writeFileSync(file, "changed"); write = "ok"; } catch (e) { write = e.code; }
      console.log(JSON.stringify({ content, write }));`;
    const own = await inContainer(scene, org, script, {
      files: [{ source: path.join(attempt, "mcp_config.json"), target }],
    });
    expect(own.frame).toEqual({ content: "attempt secret", write: "EROFS" });
    expect(
      await folders.step("REAL_DOCKER_IO", () => readFile(target, "utf8"))
    ).toBe("placeholder");
    expect((await inContainer(scene, org, script)).frame).toMatchObject({
      content: "placeholder",
    });
  });

  // 겹쳐 도는 두 실행이 로그인 자리를 함께 쓰면, 한쪽의 준비가 도는 컨테이너의 로그인을 떼어 내거나 연결의 로그인을 보이게 한다.
  it("keeps an isolated run's own login, and shows it no login of the connection, while a run on this computer prepares the same organization", async () => {
    const scene = await dockerScene();
    const root = await dockerFolder();
    const org = await organization(root);
    const homes = connectionFolders(root, "claude");
    const original = path.join(homes.connection, "login", "auth.json");
    // 이 제품의 앞 판이 두 방식의 실행에 함께 쓰던 자리.
    const older = path.join(homes.connection, "organizations", org.id);
    await folders.step("REAL_DOCKER_IO", async () => {
      for (const file of [original, path.join(older, "auth.json")]) {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, "synthetic connection login");
      }
    });
    const login = fileLogin(root, "claude", {
      label: "Synthetic",
      loginFile: "auth.json",
      contents: (token) => `grant ${token}`,
    });
    const prepared = await folders.step("REAL_DOCKER_IO", () =>
      login.prepare(org.id, "container")
    );
    if (prepared.refusal !== undefined || !prepared.attemptLogin)
      throw new Error(`no isolated login: ${prepared.refusal}`);
    const attempt = folders.acquire(
      () =>
        attemptFolder(
          {
            home: homes.connection,
            parent: os.tmpdir(),
            name: "babojubot-attempt",
            container: true,
          },
          { kind: "attempt folder", connection: "claude" }
        ),
      (made) => made.remove(),
      "the attempt folder"
    );
    const file = await folders.step("REAL_DOCKER_IO", () =>
      prepared.attemptLogin(attempt, "one")
    );
    const onHost = homes.host(org.id).path;
    const script = `const fs = require("node:fs");
      const attempt = (fn) => { try { return fn(); } catch (e) { return e.code; } };
      const look = () => console.log(JSON.stringify({
        login: attempt(() => fs.readFileSync(${JSON.stringify(file.target)}, "utf8")),
        write: attempt(() => fs.writeFileSync(${JSON.stringify(file.target)}, "changed")),
        hidden: ${JSON.stringify([homes.connection, onHost, older])}.map((at) => attempt(() => fs.readdirSync(at))),
      }));
      look();
      process.stdin.once("data", look);`;
    const looks: unknown[] = [];
    const first = folders.signal();
    const second = folders.signal();
    const { run, finished } = providers.ownStoppableRun(
      () =>
        startProcess({
          command: ["unused"],
          args: ["-e", script],
          cwd: org.shared,
          env: { HOME: org.home },
          container: launchFor(scene, org, { files: [file] }),
          onFrame: async (frame) => {
            looks.push(frame);
            (looks.length === 1 ? first : second).fire();
          },
        }),
      containerRunEndMs,
      wholeRun
    );
    await folders.wait(first.arrived, "REAL_DOCKER_LOOKED", {
      unless: finished,
    });
    // 컨테이너의 프로그램은 다음 줄을 받을 때까지 서 있다.
    await folders.step("REAL_DOCKER_IO", () => login.prepare(org.id, "host"));
    run.write({ go: true });
    await folders.wait(second.arrived, "REAL_DOCKER_LOOKED", {
      unless: finished,
    });
    // 입력이 닫히면 프로그램이 스스로 끝난다.
    run.end();
    const done = await folders.within(finished, "REAL_DOCKER_RUN_END");
    expect(done.code).toBe(0);
    const seen = {
      login: "grant one",
      write: "EROFS",
      hidden: ["ENOENT", "ENOENT", "ENOENT"],
    };
    expect(looks).toEqual([seen, seen]);
    expect(
      await folders.step("REAL_DOCKER_IO", async () => ({
        place: await readFile(file.target, "utf8"),
        onHost: await readFile(path.join(onHost, "auth.json"), "utf8"),
      }))
    ).toEqual({ place: "", onHost: "synthetic connection login" });
  });

  it("removes only this product folder's leftover containers", async () => {
    const scene = await dockerScene();
    const leftovers = await leftoverContainers(folders, scene.settings);
    await leftovers.removeOurs();
    expect(await leftovers.ours()).toBe("");
    expect(await leftovers.others()).toBe(leftovers.theirs.slice(0, 12));
  });
});
