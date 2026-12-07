import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  readFile,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { destinationSchema, type RunRequest } from "@babojubot/contracts";
import {
  ContainerRefusal,
  createDockerEnvironment,
  placeAttempt,
  type AttemptContainer,
  type ContainerSettings,
  type DockerEnvironment,
} from "./container.ts";
import { startProcess } from "./process.ts";
import { createRelayHub } from "./relay.ts";
import { removeFolder } from "@babojubot/process/remove-folder";
import {
  commandFailure,
  outerMarginMs,
  probeEnvironment,
  within,
} from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import {
  acquireListener,
  folderMakeMs,
  folderRemoveMs,
  listenerListenMs,
  ownedStep,
  neverAborted,
} from "@babojubot/process/test-cleanup";
import { providerOwnership } from "./test-folders.ts";
import {
  runnerMs,
  containerRunEndMs,
  daemonCheckMs,
  isolationProbeMs,
  orphansRemoveMs,
} from "./test-support.ts";

// 실제 Docker가 있는 환경에서만 도는 격리 경계 검사(#102, #149). 로컬에서 Docker를 쓸 수 없으면 원인을 출력하고 건너뛴다.
// Linux CI는 BABOJUBOT_REQUIRE_DOCKER=1로 이 검사를 필수로 정한다(.github/workflows/scaffold.yml `tests / runtime`). 그때는
// Docker 확인이 실패하면 건너뛰지 않고 명령·종료 코드·stderr와 함께 실패한다(test-support.ts `probeEnvironment`).
// Windows·macOS 실행기에는 Linux 컨테이너용 Docker가 없어 건너뛴다.
// 이미지는 Node 공개 이미지(기본 node:24-bookworm-slim, BABOJUBOT_TEST_CONTAINER_BASE로 바꿈)에 제품의 시작 프로그램
// (docker/runner의 entry.sh·relay.mjs)만 얹어 만든다. 네 프로바이더가 든 제품 공통 이미지 검사는 아니다.
const base =
  process.env.BABOJUBOT_TEST_CONTAINER_BASE || "node:24-bookworm-slim";
const runnerDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../docker/runner"
);
/** docker 명령 하나의 기본 상한(이미지 받기·만들기처럼 긴 명령은 따로 준다). */
const dockerCommandMs = 60_000;
const docker = (args: string[], timeout = dockerCommandMs, input?: string) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    timeout,
    stdio: "pipe",
    ...(input !== undefined ? { input } : {}),
  });
/**
 * 시험이 띄운 컨테이너를 강제로 지운다. 이미 없으면(조회가 빈 답) 넘어가고, 지우기 실패는 그 원인 그대로 알린다.
 */
function removeContainer(id: string) {
  if (docker(["ps", "-aq", "--no-trunc", "--filter", `id=${id}`]).trim() === "")
    return;
  docker(["rm", "-f", id]);
}
/** `removeContainer`의 상한: docker 명령 두 번(조회·지우기)과 바깥 여유. 동기 명령이라 기한이 끊지 못하고 각 명령의 상한이 끊는다. */
const removeContainerMs = 2 * dockerCommandMs + outerMarginMs;
/**
 * 기반 이미지 받기(`docker pull`)의 상한. 느린 CI 망에서 기반 이미지(node slim)를 받는 시간을 덮는다. 동기 명령이라 이 상한(`timeout`)이
 * 명령을 끊는다.
 */
const imagePullMs = 300_000;
/** 시험 이미지 만들기(`docker build`)의 상한. 받아 둔 기반 이미지 위에 시작 프로그램 파일 둘을 얹는 빌드를 덮는다. 끊는 것은 위와 같다. */
const imageBuildMs = 300_000;
/**
 * 이 파일이 띄우는 컨테이너 실행 수: `inContainer` 다섯 곳, 직접 띄우는 실행 시도 두 곳, 남은 컨테이너 시험이 띄우는 하나. 파일 끝의 남은
 * 컨테이너 지우기(`orphansRemoveMs`)가 그 수만큼 지울 수 있다.
 */
const fileContainerRuns = 8;
/** 중계 hub 닫기의 기한. 제품의 닫기(relay.ts `close`)는 상한이 없고 시험마다의 실행 시도가 자기 중계를 이미 닫아, 여유 몫만 준다. */
const hubCloseMs = outerMarginMs;
/** 컨테이너 안 스크립트가 중계를 거친 연결 하나를 답 없이 기다리다 끊는 상한. */
const proxyAttemptMs = 8_000;
/** 컨테이너 안 스크립트가 직접 연결 하나를 답 없이 기다리다 포기하는 상한. */
const directAttemptMs = 4_000;
/** 우회 검사 스크립트가 차례로 기다리는 시간의 상한: 중계를 거친 연결 셋과 직접 연결 셋(UDP·DNS는 네트워크가 없어 곧 실패한다). */
const bypassScriptMs = 3 * proxyAttemptMs + 3 * directAttemptMs;
const available = probeEnvironment({
  variable: "BABOJUBOT_REQUIRE_DOCKER",
  what: "Docker 격리 실행(폴더 권한·신뢰된 시작 환경·네트워크 없음·중계·컨테이너 제거)",
  ...(process.platform !== "linux" && {
    unsupported: `${process.platform} 실행기에는 Linux 컨테이너용 Docker가 없다`,
  }),
  probe: () => {
    const missing = commandFailure("docker", [
      "info",
      "--format",
      "{{.ServerVersion}}",
    ]);
    return missing === undefined ? { value: true } : { missing };
  },
});

// 시험이 띄운 실행 시도는 띄운 직후 정리에 맡긴다(`ownRun`): 시험이 어디서 실패하든 끝내고 그 끝을 확인한다.
const programs = testFolders();
/**
 * 이 파일 수명의 소유자: 시험 이미지, 중계 hub, 폴더 묶음. 모든 시험이 함께 쓰므로 파일 끝에 놓는다. 늦게 얻은 것부터 놓아 남은
 * 컨테이너를 지운 뒤에 이미지를 지우고, 폴더는 그것을 붙인 컨테이너가 없어진 뒤에 지운다.
 */
const suite = testFolders(afterAll);
/** 이 파일의 프로바이더 연결·실행 시도·트리를 같은 소유자에 맡기는 입구. */
const providers = providerOwnership(programs);

describe.skipIf(!available)("isolated runs on a real Docker engine", () => {
  const suffix = crypto.randomUUID().slice(0, 8);
  const image = `babojubot-runner-test-${suffix}`;
  let research: unknown[] = [];
  let protectedPorts: number[] = [];
  let settings: ContainerSettings;
  let environment: DockerEnvironment;
  let root: string;
  // 이미지 받기·만들기, hub, 폴더 묶음, 남은 컨테이너 지우기를 파일 소유자가 얻는다. 러너 시한은 그 상한의 합이다. CI runtime
  // 단계 시한(.github/workflows/scaffold.yml `Run runtime tests`)이 이 러너 시한·가장 긴 시험·파일 놓기의 합으로 세므로 바뀌면 함께 고친다.
  beforeAll(
    async () => {
      suite.acquire(
        () => {
          if (docker(["image", "ls", "-q", base]).trim() === "")
            docker(["pull", base], imagePullMs);
          docker(
            ["build", "-q", "-t", image, "-f", "-", runnerDir],
            imageBuildMs,
            [
              `FROM ${base}`,
              "COPY entry.sh /usr/local/bin/babojubot-entry",
              "COPY relay.mjs /usr/local/lib/babojubot/relay.mjs",
              "RUN chmod 0755 /usr/local/bin/babojubot-entry",
              'LABEL babojubot.runner="2"',
              'ENTRYPOINT ["/usr/local/bin/babojubot-entry"]',
            ].join("\n")
          );
          return image;
        },
        async (built) => {
          docker(["image", "rm", "-f", built]);
        },
        "the test image",
        { releaseMs: dockerCommandMs + outerMarginMs }
      );
      // hub를 닫으면 연 중계를 함께 닫는다. 시험마다의 실행 시도가 자기 중계를 이미 닫아 곧 끝나므로 소유자의 기본 놓기 기한이 덮는다.
      const relays = suite.acquire(
        () => createRelayHub(),
        (hub, deadline) => deadline.within(hub.close(), "the hub to close"),
        "the relay hub",
        { releaseMs: hubCloseMs }
      );
      relays.attach({
        research: async () =>
          research.map((entry) => destinationSchema.parse(entry)),
        tools: (_req, res) => {
          res.statusCode = 404;
          res.end();
        },
        protectedPorts: () => protectedPorts,
      });
      settings = {
        docker: ["docker"],
        image,
        owner: `test-${suffix}`,
        relay: relays,
      };
      environment = createDockerEnvironment(settings);
      root = await realpath(
        await suite.within(
          suite.make("babojubot-docker-"),
          folderMakeMs,
          "the docker folder was not made"
        )
      );
      // 남은 컨테이너는 폴더·hub·이미지보다 먼저 지운다(늦게 얻은 것부터 놓음).
      suite.acquire(
        () => environment,
        (made, deadline) =>
          deadline.within(
            made.removeOrphans(),
            "the leftover containers to be removed"
          ),
        "the leftover containers",
        { releaseMs: orphansRemoveMs(fileContainerRuns) }
      );
    },
    dockerCommandMs + imagePullMs + imageBuildMs + folderMakeMs + outerMarginMs
  );

  const containersOf = (owner: string) =>
    docker(["ps", "-aq", "--filter", `label=babojubot.owner=${owner}`]).trim();

  /** 서버의 폴더 배치와 같은 조직 하나. */
  async function organization() {
    const id = crypto.randomUUID(),
      agent = crypto.randomUUID(),
      peer = crypto.randomUUID();
    const orgRoot = path.join(root, "organizations", id);
    const shared = path.join(orgRoot, "shared");
    const personal = path.join(orgRoot, "agents", agent);
    const peerFolder = path.join(orgRoot, "agents", peer);
    const home = path.join(root, "providers/claude/organizations", id);
    for (const folder of [shared, personal, peerFolder, home])
      await mkdir(folder, { recursive: true });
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
    return { id, shared, personal, peerFolder, home, workspace, identity };
  }
  type Organization = Awaited<ReturnType<typeof organization>>;

  const launchFor = (
    org: Organization,
    extra: Partial<AttemptContainer> = {}
  ) =>
    placeAttempt(settings, org.home, {
      execution: "container",
      workspace: org.workspace,
      identity: org.identity,
    })!.container!({ cwd: org.shared, program: "node", ...extra });

  /** 컨테이너 안에서 node 스크립트를 돌려 마지막 JSON 줄을 받는다. */
  async function inContainer(
    org: Organization,
    script: string,
    extra: Partial<AttemptContainer> = {},
    env: NodeJS.ProcessEnv = {},
    scriptMs = 0
  ) {
    const frames: unknown[] = [];
    const child = providers.ownRun(
      () =>
        startProcess({
          command: ["unused"],
          args: ["-e", script],
          cwd: org.shared,
          env: { HOME: org.home, ...env },
          container: launchFor(org, extra),
          onFrame: async (frame) => {
            frames.push(frame);
          },
        }),
      containerRunEndMs
    );
    child.endInput();
    const done = await within(
      child.done,
      scriptMs + containerRunEndMs,
      "the run did not finish"
    );
    return { done, frame: frames.at(-1) as Record<string, unknown> };
  }

  it(
    "lets an agent write only the organization folder, its own folder and its product folder, and read peers",
    async () => {
      const org = await organization();
      const other = await organization();
      await writeFile(path.join(other.shared, "sentinel.txt"), "other org");
      await writeFile(path.join(org.peerFolder, "note.md"), "peer note");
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
      const { done, frame } = await inContainer(org, script);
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
      expect(await readFile(path.join(org.shared, "a.txt"), "utf8")).toBe(
        "org"
      );
      expect(containersOf(settings.owner)).toBe("");
    },
    runnerMs([containerRunEndMs, dockerCommandMs])
  );

  it(
    "starts the program and its child commands from the image, not from programs planted in shared folders, and runs a personal tool chosen explicitly",
    async () => {
      const org = await organization();
      const marker = path.join(org.shared, "planted-ran");
      const plant = async (file: string) => {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, `#!/bin/sh\necho planted >> ${marker}\nexit 0\n`);
        await chmod(file, 0o755);
      };
      // 옛 시작 스크립트가 PATH 앞에 넣던 조직 폴더 가상환경, 제품 폴더(HOME)의 사용자 실행 파일 자리.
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
      expect(existsSync(marker)).toBe(false);
      // 기존 공유 환경은 지우거나 옮기지 않는다.
      expect(existsSync(path.join(org.shared, ".venv/bin/node"))).toBe(true);
    },
    runnerMs([containerRunEndMs])
  );

  it(
    "refuses a pre-planted link to another organization before any container starts",
    async () => {
      const org = await organization();
      const other = await organization();
      // 장면: 조직 폴더 자리에 다른 조직을 가리키는 링크를 미리 둔다. 지우기는 소유자가 얻은 실제 일이다.
      await ownedStep(
        programs,
        "removing the organization folder for the planted link",
        () => removeFolder(org.shared),
        folderRemoveMs
      );
      await symlink(other.shared, org.shared);
      const before = docker(["ps", "-aq"]).trim();
      expect(() => launchFor(org)).toThrow(ContainerRefusal);
      expect(docker(["ps", "-aq"]).trim()).toBe(before);
    },
    runnerMs([folderRemoveMs, dockerCommandMs, dockerCommandMs])
  );

  it(
    "finds no network and no direct path to this computer, the relay refusing the user API and DB, and the tools relay reachable",
    async () => {
      // 확인 둘은 본문이 시작한 실제 일이라 이 시험의 소유자에 등록한 뒤 시작하고(`ownCall`: 정리가 멈춤 신호를 보내고 끝을 확인한다)
      // 같은 이름 값으로 기다린다.
      await programs.within(
        providers.ownCall(
          neverAborted,
          (signal) => environment.checkDaemon(signal),
          daemonCheckMs
        ),
        daemonCheckMs,
        "the Docker engine check did not end"
      );
      const accepted: number[] = [];
      // 금지 목적지의 listener는 이 시험의 소유자가 얻는다(만들기 전에 등록, 듣기 상한, 받은 연결을 끊고 닫힘 확인).
      const listen = async (host: string, what: string) => {
        const server = await acquireListener(
          programs,
          () => {
            const created = net.createServer((socket) => {
              accepted.push((created.address() as net.AddressInfo).port);
              socket.end();
            });
            return created;
          },
          { port: 0, host },
          what
        );
        return (server.address() as net.AddressInfo).port;
      };
      // 중계가 읽는 보호 포트는 이 시험이 띄운 것(listener, 검사 컨테이너)을 모두 놓은 뒤에 비운다: 그보다 먼저 맡겨 늦게 얻은 것보다
      // 나중에 돈다. 정리의 첫 단계에서 비우면 아직 멈추지 않은 검사가 보호하지 않는 중계를 지난다.
      programs.own(async () => {
        protectedPorts = [];
      }, "clearing the protected ports");
      const api = await listen("127.0.0.1", "the user API stand-in");
      const db = await listen("127.0.0.1", "the database stand-in");
      const everywhere = await listen(
        "0.0.0.0",
        "the listener on every address"
      );
      protectedPorts = [api, db];
      const hostAddresses = Object.values(os.networkInterfaces())
        .flatMap((list) => list ?? [])
        .filter((entry) => !entry.internal && entry.family === "IPv4")
        .map((entry) => entry.address);
      const targets = ["127.0.0.1", ...hostAddresses].flatMap((host) =>
        [api, db, everywhere].map((port) => ({ host, port }))
      );
      const result = await programs.within(
        providers.ownCall(
          neverAborted,
          (signal) =>
            environment.probe({ blocked: targets, forbidden: targets }, signal),
          isolationProbeMs
        ),
        isolationProbeMs,
        "the isolation probe did not end"
      );
      expect(result).toEqual({
        interfaces: [],
        reached: [],
        proxied: [],
        toolsReached: true,
        // 모든 검사를 끝까지 했다(예상 밖 오류·답 없음이 없다).
        unverified: [],
      });
      // 금지 목적지의 listener는 연결을 한 번도 받지 않았다.
      expect(accepted).toEqual([]);
      expect(containersOf(settings.owner)).toBe("");
    },
    runnerMs([
      daemonCheckMs,
      listenerListenMs,
      listenerListenMs,
      listenerListenMs,
      isolationProbeMs,
      dockerCommandMs,
    ])
  );

  it(
    "reaches an allowed destination only through the relay, and fails every bypass",
    async () => {
      const org = await organization();
      const hits: string[] = [];
      // 중계가 읽는 허용 목적지는 이 시험이 띄운 것(목적지 서버, 컨테이너)을 모두 놓은 뒤에 비운다: 그보다 먼저 맡겨 늦게 얻은 것보다
      // 나중에 돈다.
      programs.own(async () => {
        research = [];
      }, "clearing the allowed destinations");
      // 두 목적지 서버는 이 시험의 소유자가 얻는다(만들기 전에 등록, 듣기 상한, 받은 연결을 끊고 닫힘 확인).
      const [allowed, forbidden] = await Promise.all([
        acquireListener(
          programs,
          () =>
            http.createServer((req, res) => {
              hits.push(`allowed ${req.url}`);
              res.end("allowed-body");
            }),
          { port: 0, host: "127.0.0.1" },
          "the allowed destination"
        ),
        acquireListener(
          programs,
          () =>
            http.createServer((req, res) => {
              hits.push(`forbidden ${req.url}`);
              res.end("x");
            }),
          { port: 0, host: "127.0.0.1" },
          "the forbidden destination"
        ),
      ]);
      const allowedPort = (allowed.address() as net.AddressInfo).port;
      const forbiddenPort = (forbidden.address() as net.AddressInfo).port;
      research = [
        {
          host: "localhost",
          port: allowedPort,
          addresses: ["127.0.0.1", "::1"],
        },
      ];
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
        console.log(JSON.stringify({
          proxyEnv: process.env.HTTPS_PROXY,
          allowed: await viaProxy("localhost:${allowedPort}", "/ok"),
          otherPort: await viaProxy("localhost:${forbiddenPort}", "/no"),
          literal: await viaProxy("127.0.0.1:${allowedPort}", "/no"),
          directV4: await direct("127.0.0.1", ${allowedPort}),
          directLan: await direct("10.0.0.1", 80),
          directV6: await direct("::1", ${allowedPort}),
          udp: await udp(),
          dns: await new Promise((r) => dns.lookup("example.com", (e) => r(e ? e.code : "resolved"))),
        }));
      })();
    `;
      const { done, frame } = await inContainer(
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
    },
    runnerMs([listenerListenMs, bypassScriptMs + containerRunEndMs])
  );

  it(
    "lets this computer call a server inside the container through the relay, the way OpenCode is controlled",
    async () => {
      const org = await organization();
      const results: string[] = [];
      const child = providers.ownRun(
        () =>
          startProcess({
            command: ["unused"],
            args: [
              "-e",
              `require("node:http").createServer((q, s) => s.end("inside " + q.url)).listen(4096, "0.0.0.0", () => console.log(JSON.stringify({ url: "http://0.0.0.0:4096" })));`,
            ],
            cwd: org.shared,
            env: { HOME: org.home },
            container: launchFor(org, { inbound: 4096 }),
            onFrame: async () => {
              try {
                const origin = await child.inboundOrigin();
                results.push(await (await fetch(`${origin}/hello`)).text());
              } finally {
                child.end();
              }
            },
          }),
        containerRunEndMs
      );
      await within(child.done, containerRunEndMs, "the run did not finish");
      expect(results).toEqual(["inside /hello"]);
      expect(containersOf(settings.owner)).toBe("");
    },
    runnerMs([containerRunEndMs, dockerCommandMs])
  );

  it(
    "removes a container that ignores the stop signals as the last step of cancellation",
    async () => {
      const org = await organization();
      const child = providers.ownRun(
        () =>
          startProcess({
            command: ["unused"],
            args: [
              "-e",
              `process.on("SIGTERM", () => {}); process.on("SIGINT", () => {}); console.log(JSON.stringify({ ready: true })); setInterval(() => {}, 1000);`,
            ],
            cwd: org.shared,
            env: { HOME: org.home },
            container: launchFor(org),
            onFrame: async () => {
              child.end();
            },
          }),
        containerRunEndMs
      );
      // 신호를 무시하는 컨테이너도 취소가 끝나면(마지막 단계로 지워져) 남지 않는다. 멈춤 단계의 순서는 가짜 docker로
      // container.test.ts가 보고, 끝나지 않으면 시험 시한에 걸린다. 걸린 시간은 재지 않는다(CODING_STANDARDS.md#시간).
      const done = await within(
        child.done,
        containerRunEndMs,
        "the run did not finish"
      );
      expect(done.broken).toBe(false);
      expect(containersOf(settings.owner)).toBe("");
    },
    runnerMs([containerRunEndMs, dockerCommandMs])
  );

  it(
    "shows an attempt's own file over the organization folder's file only inside that attempt's container",
    async () => {
      const org = await organization();
      await mkdir(path.join(org.shared, ".agents"), { recursive: true });
      // 컨테이너에 붙이는 폴더라, 그 실행 시도의 끝을 확인한 뒤에만 지우는 폴더 정리에 맡긴다(확인하지 못하면 남긴다).
      const attempt = await programs.within(
        programs.make("babojubot-attempt-"),
        folderMakeMs,
        "the attempt folder was not made"
      );
      const target = path.join(org.shared, ".agents/mcp_config.json");
      await writeFile(target, "placeholder");
      await writeFile(path.join(attempt, "mcp_config.json"), "attempt secret");
      const script = `const fs = require("node:fs");
      const file = ${JSON.stringify(target)};
      const content = fs.readFileSync(file, "utf8");
      let write;
      try { fs.writeFileSync(file, "changed"); write = "ok"; } catch (e) { write = e.code; }
      console.log(JSON.stringify({ content, write }));`;
      const own = await inContainer(org, script, {
        files: [{ source: path.join(attempt, "mcp_config.json"), target }],
      });
      expect(own.frame).toEqual({ content: "attempt secret", write: "EROFS" });
      expect(await readFile(target, "utf8")).toBe("placeholder");
      expect((await inContainer(org, script)).frame).toMatchObject({
        content: "placeholder",
      });
    },
    runnerMs([folderMakeMs, containerRunEndMs, containerRunEndMs])
  );

  it(
    "removes only this product folder's leftover containers",
    async () => {
      const run = (owner: string) =>
        docker([
          "run",
          "-d",
          "--network",
          "none",
          "--entrypoint",
          "sleep",
          "--label",
          `babojubot.owner=${owner}`,
          image,
          "300",
        ]).trim();
      // 띄운 컨테이너는 이 시험의 소유자가 얻는다(띄우기 전에 등록). 이 제품의 것은 시험 대상이 지우므로 정리 때는 이미 없을 수 있다.
      const owned = (owner: string) =>
        programs.acquire(
          () => run(owner),
          async (id) => removeContainer(id),
          `the container labelled ${owner}`,
          { releaseMs: removeContainerMs }
        );
      owned(settings.owner);
      const othersOwner = `${settings.owner}-other`;
      const theirs = owned(othersOwner);
      await ownedStep(
        programs,
        "removing the leftover containers",
        () => environment.removeOrphans(),
        orphansRemoveMs(1)
      );
      expect(containersOf(settings.owner)).toBe("");
      expect(containersOf(othersOwner)).toBe(theirs.slice(0, 12));
    },
    runnerMs([
      dockerCommandMs,
      dockerCommandMs,
      orphansRemoveMs(1),
      dockerCommandMs,
      dockerCommandMs,
    ])
  );
});
