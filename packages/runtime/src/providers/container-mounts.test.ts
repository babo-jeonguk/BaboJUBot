import { present, TestEvidenceFailure } from "@babojubot/contracts/testing";
import { createLateWork, realClock } from "@babojubot/process";
import { chmodSync } from "node:fs";
import {
  chmod,
  mkdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { RunRequest } from "@babojubot/contracts";
import { testFolders, needs } from "@babojubot/process/testing";
import { unreadableByMode } from "@babojubot/process/test-support";
import {
  ContainerRefusal,
  dockerRunArgs,
  placeAttempt,
  type ContainerLaunch,
  type ContainerSettings,
} from "./container.ts";
import { connectionFolders, type ProductHome } from "./folders.ts";
import { attachedRelayHub } from "./test-support.ts";
import { removeFolder } from "@babojubot/process/remove-folder";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 마운트 시험 폴더를 만드는 단계. */
    CONTAINER_MOUNTS_FOLDER: Record<string, never>;
    /** 마운트 시험의 파일·권한·경로를 다루는 단계. */
    CONTAINER_MOUNTS_FILES: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });
const fs = <T>(work: () => Promise<T>) =>
  owner.step("CONTAINER_MOUNTS_FILES", work);

const org = "00000000-0000-4000-8000-00000000000a";
const otherOrg = "00000000-0000-4000-8000-0000000000ff";
const agent = "00000000-0000-4000-8000-00000000000b";
const peer = "00000000-0000-4000-8000-00000000000c";
const identity = {
  organizationId: org,
  agentId: agent,
  runId: "00000000-0000-4000-8000-00000000000d",
};
let settings: ContainerSettings;

let root: string;
let data: string;
let home: string;
let login: string;

beforeEach(async () => {
  settings = {
    docker: ["docker"],
    image: "babojubot-runner",
    owner: "test",
    relay: attachedRelayHub(owner),
    lateWork: createLateWork({ clock: realClock }),
  };
  const made = await owner.within(
    owner.make("babojubot-mounts-"),
    "CONTAINER_MOUNTS_FOLDER"
  );
  root = await fs(() => realpath(made));
  data = path.join(root, "data");
  for (const id of [org, otherOrg]) {
    await fs(() =>
      mkdir(path.join(data, "organizations", id, "shared"), {
        recursive: true,
      })
    );
    for (const a of [agent, peer])
      await fs(() =>
        mkdir(path.join(data, "organizations", id, "agents", a), {
          recursive: true,
        })
      );
  }
  home = homes().home(org, "container").path;
  login = path.join(data, "providers", "claude", "login");
  await fs(() => mkdir(home, { recursive: true }));
  await fs(() => mkdir(login, { recursive: true }));
});

const homes = (base = data) => connectionFolders(base, "claude");

const workspace = (organizationId = org, base = data) =>
  ({
    cwd: path.join(base, "organizations", organizationId, "shared"),
    organization: path.join(base, "organizations", organizationId, "shared"),
    personal: path.join(base, "organizations", organizationId, "agents", agent),
    peers: [
      {
        agentId: peer,
        path: path.join(base, "organizations", organizationId, "agents", peer),
        access: "read",
      },
    ],
  }) satisfies NonNullable<RunRequest["workspace"]>;

const containerOf = (
  productHome: ProductHome,
  asked: Parameters<typeof placeAttempt>[2]
) =>
  present(
    placeAttempt(settings, productHome, asked)?.container,
    "the container of the placed attempt"
  );

function launch(
  options: {
    workspace?: RunRequest["workspace"];
    home?: ProductHome;
    cwd?: string;
    attempt?: string;
    files?: { source: string; target: string }[];
  } = {}
): ContainerLaunch {
  const ws = "workspace" in options ? options.workspace : workspace();
  return containerOf(options.home ?? homes().home(org, "container"), {
    workspace: ws,
    identity,
  })({
    cwd: options.cwd ?? ws?.cwd ?? home,
    program: "claude",
    ...(options.attempt ? { attempt: options.attempt } : {}),
    ...(options.files ? { files: options.files } : {}),
  });
}

const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (!(error instanceof ContainerRefusal)) throw error;
    expect(error.message).not.toContain(root);
    return error.code;
  }
  throw new TestEvidenceFailure({
    code: "EXPECTED_FAILURE",
    what: "the refused container",
  });
};

async function attemptDir() {
  // 임시 폴더가 링크 뒤에 있어도(macOS) mount 원본과 같도록 실제 경로로 받는다.
  const made = await owner.within(
    owner.make("babojubot-attempt-"),
    "CONTAINER_MOUNTS_FOLDER"
  );
  return await fs(() => realpath(made));
}

describe("container mount grants", needs("docker-isolation"), () => {
  it("mounts the organization folder and own folder writable, peers read-only and the product folder, nothing else", () => {
    const { mounts } = launch();
    const base = path.join(data, "organizations", org);
    expect([...mounts].sort((a, b) => a.path.localeCompare(b.path))).toEqual(
      [
        {
          source: path.join(base, "agents", agent),
          path: path.join(base, "agents", agent),
          writable: true,
        },
        {
          source: path.join(base, "agents", peer),
          path: path.join(base, "agents", peer),
          writable: false,
        },
        {
          source: path.join(base, "shared"),
          path: path.join(base, "shared"),
          writable: true,
        },
        { source: home, path: home, writable: true },
      ].sort((a, b) => a.path.localeCompare(b.path))
    );
    expect(mounts.map((mount) => mount.source)).not.toContain(login);
  });

  it("refuses a pre-planted link in place of a mount source or one of its folders", async () => {
    const shared = path.join(data, "organizations", org, "shared");
    await fs(() => removeFolder(shared, { clock: realClock }));
    await fs(() =>
      symlink(path.join(data, "organizations", otherOrg, "shared"), shared)
    );
    expect(refusal(() => launch())).toBe("mount_link");

    await fs(() => rm(shared));
    await fs(() => mkdir(shared));
    const personal = path.join(data, "organizations", org, "agents", agent);
    await fs(() => removeFolder(personal, { clock: realClock }));
    await fs(() => symlink(root, personal));
    expect(refusal(() => launch())).toBe("mount_link");
  });

  it("refuses when the organization's own folder is replaced by a link to another organization", async () => {
    const own = path.join(data, "organizations", org);
    await fs(() => removeFolder(own, { clock: realClock }));
    await fs(() => symlink(path.join(data, "organizations", otherOrg), own));
    expect(refusal(() => launch())).toBe("mount_link");
  });

  it("refuses folders of another organization, another agent's folder as its own, or itself as a peer", () => {
    expect(refusal(() => launch({ workspace: workspace(otherOrg) }))).toBe(
      "mount_outside"
    );
    const swapped = workspace();
    swapped.personal = path.join(data, "organizations", org, "agents", peer);
    expect(refusal(() => launch({ workspace: swapped }))).toBe("mount_outside");
    const self = workspace();
    self.peers = [
      ...(self.peers ?? []),
      { agentId: agent, path: self.personal, access: "read" },
    ];
    expect(refusal(() => launch({ workspace: self }))).toBe("mount_overlap");
  });

  it("refuses the product folder of another organization", () => {
    expect(
      refusal(() => launch({ home: homes().home(otherOrg, "container") }))
    ).toBe("mount_outside");
  });

  it("makes no container for the product folder of a run on this computer, nor for the connection folder", () => {
    for (const host of [homes().host(org), homes().withoutLinks()])
      expect(
        placeAttempt(settings, host, { workspace: workspace(), identity })
      ).toEqual({});
  });

  it("does not add a working folder that no granted folder contains", () => {
    expect(
      refusal(() =>
        launch({ cwd: path.join(data, "organizations", otherOrg, "shared") })
      )
    ).toBe("cwd_outside");
  });

  it("refuses missing folders and files where folders belong", async () => {
    const personal = path.join(data, "organizations", org, "agents", agent);
    await fs(() => removeFolder(personal, { clock: realClock }));
    expect(refusal(() => launch())).toBe("mount_missing");
    await fs(() => writeFile(personal, "not a folder"));
    expect(refusal(() => launch())).toBe("mount_type");
  });

  // 없는 폴더와 읽지 못하는 폴더(권한)를 가른다: 읽지 못한 것을 없는 것으로 접지 않는다.
  it(
    "refuses a folder it may not read apart from a missing one",
    needs(unreadableByMode()),
    async () => {
      const agents = path.join(data, "organizations", org, "agents");
      const { mode } = await fs(() => stat(agents));
      owner.restore(() => {
        chmodSync(agents, mode);
      }, "the agents folder's mode");
      await fs(() => chmod(agents, 0o000));
      expect(refusal(() => launch())).toBe("mount_unreadable");
    }
  );

  it("accepts only private attempt folders and plain files inside them", async () => {
    const attempt = await attemptDir();
    const source = path.join(attempt, "mcp.json");
    const target = path.join(workspace().cwd, ".agents", "mcp.json");
    await fs(() => writeFile(source, "{}"));
    const ok = launch({ attempt, files: [{ source, target }] });
    expect(ok.mounts.filter((m) => m.source.startsWith(attempt))).toEqual([
      { source: attempt, path: attempt, writable: false },
      { source, path: target, writable: false },
    ]);

    await fs(() => chmod(attempt, 0o755));
    expect(refusal(() => launch({ attempt }))).toBe("mount_attempt");
    await fs(() => chmod(attempt, 0o700));
    expect(refusal(() => launch({ attempt: root }))).toBe("mount_attempt");

    await fs(() => symlink("/etc/passwd", path.join(attempt, "link.json")));
    expect(
      refusal(() =>
        launch({
          files: [
            {
              source: path.join(attempt, "link.json"),
              target: path.join(workspace().cwd, "x.json"),
            },
          ],
        })
      )
    ).toBe("mount_link");
  });

  it("follows links above the data folder (server-owned) and mounts the real folder at the path the program uses", async () => {
    const alias = path.join(root, "alias");
    await fs(() => symlink(data, alias));
    const { mounts } = launch({
      workspace: workspace(org, alias),
      home: homes(alias).home(org, "container"),
    });
    const shared = mounts.find(
      (m) => m.path === path.join(alias, "organizations", org, "shared")
    );
    expect(shared?.source).toBe(
      path.join(data, "organizations", org, "shared")
    );
  });
});

describe("a data folder behind a link", needs("docker-isolation"), () => {
  it("accepts a working folder opened by its real path and an attempt file placed there (Antigravity)", async () => {
    const alias = path.join(root, "alias");
    await fs(() => symlink(data, alias));
    const attempt = await attemptDir();
    await fs(() => writeFile(path.join(attempt, "mcp_config.json"), "{}"));
    const real = path.join(data, "organizations", org, "shared");
    const { mounts } = launch({
      workspace: workspace(org, alias),
      home: homes(alias).home(org, "container"),
      cwd: real,
      files: [
        {
          source: path.join(attempt, "mcp_config.json"),
          target: path.join(real, ".agents", "mcp_config.json"),
        },
      ],
    });
    const base = path.join(data, "organizations", org);
    const targetHome = homes(alias).home(org, "container").path;
    const targetShared = path.join(alias, "organizations", org, "shared");
    const targetPersonal = path.join(
      alias,
      "organizations",
      org,
      "agents",
      agent
    );
    const targetPeer = path.join(alias, "organizations", org, "agents", peer);
    expect(mounts).toEqual([
      { source: home, path: targetHome, writable: true },
      { source: real, path: targetShared, writable: true },
      {
        source: path.join(base, "agents", agent),
        path: targetPersonal,
        writable: true,
      },
      {
        source: path.join(base, "agents", peer),
        path: targetPeer,
        writable: false,
      },
      { source: real, path: real, writable: true },
      {
        source: path.join(attempt, "mcp_config.json"),
        path: path.join(real, ".agents", "mcp_config.json"),
        writable: false,
      },
    ]);
  });
});

describe(
  "session maintenance (Claude pre-compaction) mounts",
  needs("docker-isolation"),
  () => {
    const maintain = (cwd: string) =>
      containerOf(homes().home(org, "container"), { organizationId: org })({
        cwd,
        program: "claude",
      });

    it("mounts the product folder and the organization's own folder read-only as the working folder", () => {
      const shared = path.join(data, "organizations", org, "shared");
      expect(maintain(shared).mounts).toEqual([
        { source: home, path: home, writable: true },
        { source: shared, path: shared, writable: false },
      ]);
    });

    it("refuses a stored working folder of another organization", () => {
      expect(
        refusal(() =>
          maintain(path.join(data, "organizations", otherOrg, "shared"))
        )
      ).toBe("mount_outside");
    });
  }
);

describe("container command", needs("docker-isolation"), () => {
  const args = (env: NodeJS.ProcessEnv = {}) =>
    dockerRunArgs(launch(), {
      name: "babojubot-x",
      cwd: workspace().cwd,
      env,
      args: ["-p", "hi"],
      relay: "/tmp/babojubot-relay-x",
    });
  const envNames = (argv: string[]) =>
    argv.flatMap((token, i) => (argv[i - 1] === "-e" ? [token] : []));
  const mount = (source: string, target: string, writable: boolean) =>
    `type=bind,source=${source},target=${target}${writable ? "" : ",readonly"}`;
  const expectedArgv = (environment: string[]) => {
    const base = path.join(data, "organizations", org);
    const shared = path.join(base, "shared");
    const personal = path.join(base, "agents", agent);
    const peerPath = path.join(base, "agents", peer);
    return [
      "run",
      "-i",
      "--rm",
      "--init",
      "--pull",
      "never",
      "--name",
      "babojubot-x",
      "--label",
      "babojubot.owner=test",
      "--label",
      `babojubot.run=${identity.runId}`,
      "--label",
      `babojubot.organization=${identity.organizationId}`,
      ...(process.getuid && process.getgid
        ? ["--user", `${process.getuid()}:${process.getgid()}`]
        : []),
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--network",
      "none",
      "--mount",
      mount(home, home, true),
      "--mount",
      mount(shared, shared, true),
      "--mount",
      mount(personal, personal, true),
      "--mount",
      mount(peerPath, peerPath, false),
      "--mount",
      mount("/tmp/babojubot-relay-x", "/run/babojubot", false),
      "--workdir",
      shared,
      ...environment.flatMap((name) => ["-e", name]),
      "babojubot-runner",
      "claude",
      "-p",
      "hi",
    ];
  };

  it("starts with no network, only the relay folder, and no published ports or host aliases", () => {
    const value = args();
    expect(
      value.slice(value.indexOf("--network"), value.indexOf("--network") + 2)
    ).toEqual(["--network", "none"]);
    expect(value).not.toContain("--publish");
    expect(value).not.toContain("--add-host");
    expect(value).toContain(
      "type=bind,source=/tmp/babojubot-relay-x,target=/run/babojubot,readonly"
    );
    expect(envNames(value)).toEqual(["BABOJUBOT_PERSONAL"]);
    expect(value).toEqual(expectedArgv(["BABOJUBOT_PERSONAL"]));
  });

  it("does not activate a shared environment or pass loader settings into the container", () => {
    const value = args({
      LD_PRELOAD: "/x.so",
      NODE_OPTIONS: "--require /x.js",
      PYTHONPATH: "/x",
      BASH_ENV: "/x",
      HOME: home,
    });
    expect(value.join(" ")).not.toMatch(
      /BABOJUBOT_VENV|LD_PRELOAD|NODE_OPTIONS|PYTHONPATH|BASH_ENV/
    );
    expect(value).toContain("HOME");
    expect(value).toContain("BABOJUBOT_PERSONAL");
    expect(envNames(value)).toEqual(["HOME", "BABOJUBOT_PERSONAL"]);
    expect(value).toEqual(expectedArgv(["HOME", "BABOJUBOT_PERSONAL"]));
  });
});
