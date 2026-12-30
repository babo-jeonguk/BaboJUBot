import { only } from "@babojubot/contracts/testing";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { realClock } from "@babojubot/process";
import { callArming } from "@babojubot/process/call-arming";
import { acquireLifelines } from "@babojubot/process/lifelines";
import { removeFolder } from "@babojubot/process/remove-folder";
import { supervisorBoot } from "@babojubot/process/recovery";
import { lifelineHolder } from "@babojubot/process/test-cleanup";
import {
  entryState,
  lineMatching,
  watchDiagnostics,
  OutputLines,
  stageTierMs,
} from "@babojubot/process/test-support";
import { failureOf, needs, testFolders } from "@babojubot/process/testing";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { makeFolder } from "./owned-folder.ts";
import {
  collectRunFolders,
  runsLeft,
  recoverProviderProcesses,
  runRecord,
} from "./recovery.ts";
import { RuntimeFailure } from "./runtime-failure.ts";
import { recoveryMs } from "./end-limits-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 제품 폴더가 만들어지기까지. */
    RUN_FOLDERS_ROOT: Record<string, never>;
    /** 시험이 제 폴더 하나를 지우기까지. */
    RUN_FOLDERS_REMOVE: Record<string, never>;
    /** 거두기가 끝나기까지. */
    RUN_FOLDERS_COLLECT: Record<string, never>;
    /** 지난 서버의 프로그램이 돌기까지. */
    RUN_FOLDERS_SERVER_READY: Record<string, never>;
    /** 지난 실행의 기록을 판정하기까지. */
    RUN_FOLDERS_RECOVER: Record<string, never>;
  }
}

// 이름은 무작위라 이미 있는 이름을 고르게 할 수 없다.
const names = callArming<{ name: string }>();
vi.mock("node:crypto", async (original) => {
  const real = await original<typeof import("node:crypto")>();
  return {
    ...real,
    randomBytes: (size: number) => {
      const taken = names.current();
      return taken ? Buffer.from(taken.name, "hex") : real.randomBytes(size);
    },
  };
});

const folders = testFolders({ tier: "process" });

async function connection() {
  const root = await folders.within(
    folders.make("babojubot-run-folders-"),
    "RUN_FOLDERS_ROOT"
  );
  const home = path.join(root, "providers", "claude");
  const records = path.join(home, "processes");
  mkdirSync(records, { recursive: true });
  return {
    root,
    home,
    records,
    make: (container = false) =>
      makeFolder({
        home,
        parent: root,
        name: "babojubot-attempt",
        container,
        clock: realClock,
      }),
  };
}
const collecting = (
  root: string,
  containers: Parameters<typeof collectRunFolders>[1]
) =>
  folders.step("RUN_FOLDERS_COLLECT", () =>
    collectRunFolders(root, containers, realClock)
  );
const collect = (root: string) => collecting(root, "confirmed");
const quietWarnings = () => {
  const warn = watchDiagnostics(folders, "warn");
  return () => warn.seen();
};
const recordOf = (records: string, record: string) =>
  path.join(records, `${record}.folder`);
const earlierRun = (used: readonly string[]) => ({
  pid: process.pid,
  lease: randomUUID(),
  start: "1",
  boot: supervisorBoot(),
  folders: used,
});

it("writes where the folder is before it makes it, and takes the record away with the folder", async () => {
  const { home, records, make } = await connection();
  const folder = make(true);
  expect(entryState(folder.path)).toBe("present");
  expect(
    JSON.parse(readFileSync(recordOf(records, folder.record), "utf8"))
  ).toEqual({ path: folder.path, container: true });
  await folders.step("RUN_FOLDERS_COLLECT", () => folder.remove());
  expect(entryState(folder.path)).toBe("absent");
  expect(readdirSync(records)).toEqual([]);

  await folders.step("RUN_FOLDERS_REMOVE", () =>
    removeFolder(records, { clock: realClock })
  );
  writeFileSync(records, "");
  expect(() => make()).toThrow(expect.objectContaining({ code: "EEXIST" }));
  expect(readdirSync(path.dirname(path.dirname(home)))).toEqual(["providers"]);
});

it("does not take a folder that is already there for its own", async () => {
  const { root, records, make } = await connection();
  const name = "0123456789ab";
  const there = path.join(root, `babojubot-attempt-${name}`);
  mkdirSync(there);
  expect(() => names.run({ name }, () => make(), folders)).toThrow(
    failureOf(RuntimeFailure, { code: "FOLDER_NAME_TAKEN" })
  );
  expect(entryState(there)).toBe("present");
  expect(readdirSync(records)).toEqual([]);
});

it("collects a folder only once this server let go of it and no run record names it", async () => {
  const { root, home, records, make } = await connection();
  const folder = make();
  await collect(root);
  expect(entryState(folder.path)).toBe("present");

  const record = runRecord(home, [folder], realClock);
  const run = earlierRun([]);
  record.save(run);
  folder.abandon();
  await collect(root);
  expect(entryState(folder.path)).toBe("present");

  record.forget();
  await collect(root);
  expect(entryState(folder.path)).toBe("absent");
  expect(readdirSync(records)).toEqual([]);
});

it("keeps every folder of a connection with a run record it cannot read, and collects the others'", async () => {
  const logged = quietWarnings();
  const { root, records, make } = await connection();
  const kept = make();
  const other = makeFolder({
    home: path.join(root, "providers", "codex"),
    parent: root,
    name: "babojubot-attempt",
    container: false,
    clock: realClock,
  });
  kept.abandon();
  other.abandon();
  writeFileSync(path.join(records, "123.json"), "{");
  await collect(root);
  expect(entryState(kept.path)).toBe("present");
  expect(entryState(other.path)).toBe("absent");
  expect(logged()).toEqual([
    {
      event: "recovery.folders-kept",
      fields: { provider: "claude" },
      cause: "RECORD_UNREADABLE",
    },
  ]);
});

it.each(["unchecked", "failed"] as const)(
  "keeps only the folders a container was given when its containers were %s",
  async (containers) => {
    const logged = quietWarnings();
    const { root, make } = await connection();
    const mounted = make(true);
    const own = make(false);
    mounted.abandon();
    own.abandon();
    await collecting(root, containers);
    expect(entryState(mounted.path)).toBe("present");
    expect(entryState(own.path)).toBe("absent");
    expect(logged()).toEqual([
      {
        event: "recovery.folder-kept",
        fields: {
          provider: "claude",
          record: mounted.record,
          why: "containers",
          containers,
        },
      },
    ]);
    await collect(root);
    expect(entryState(mounted.path)).toBe("absent");
  }
);

it("drops the record of a folder that is already gone", async () => {
  const { root, records, make } = await connection();
  const folder = make();
  await folders.step("RUN_FOLDERS_REMOVE", () =>
    removeFolder(folder.path, { clock: realClock })
  );
  folder.abandon();
  await collect(root);
  expect(readdirSync(records)).toEqual([]);
});

type Named = { root: string; made: string };
it.each<[string, (named: Named) => unknown]>([
  ["is not in this product's form", () => ({ path: 3 })],
  [
    "has a path that is not absolute",
    () => ({ path: "attempt-0123456789ab", container: false }),
  ],
  [
    "names a folder of another shape",
    ({ root }) => ({ path: root, container: false }),
  ],
  [
    "names a file",
    ({ root }) => {
      const file = path.join(root, "attempt-0123456789ab");
      writeFileSync(file, "");
      return { path: file, container: false };
    },
  ],
  [
    "names a link to a folder",
    ({ root, made }) => {
      const link = path.join(root, "attempt-0123456789ab");
      symlinkSync(made, link, "junction");
      return { path: link, container: false };
    },
  ],
])("removes nothing for a folder record that %s", async (_what, written) => {
  const logged = quietWarnings();
  const { root, records } = await connection();
  const made = path.join(root, "not-ours");
  mkdirSync(made);
  const record = randomUUID();
  const file = recordOf(records, record);
  writeFileSync(file, JSON.stringify(written({ root, made })));
  const before = readdirSync(root);
  await collect(root);
  expect(readdirSync(root)).toEqual(before);
  expect(lstatSync(made).isDirectory()).toBe(true);
  expect(entryState(file)).toBe("present");
  expect(logged()).toEqual([
    {
      event: "recovery.folder-kept",
      fields: {
        provider: "claude",
        record,
        why: "failed",
        containers: "confirmed",
      },
      cause: "RECORD_UNREADABLE",
    },
  ]);
});

it("does not read a folder record as a run's", async () => {
  const { root, make } = await connection();
  const folder = make();
  expect(runsLeft(root)).toEqual({ state: "left", pids: [], folders: 1 });
  await folders.step("RUN_FOLDERS_RECOVER", () =>
    recoverProviderProcesses(root, realClock)
  );
  expect(entryState(folder.path)).toBe("present");
});

// 서버를 잃은 실행기는 제 실행 기록을 지운다. 폴더를 기억하는 것은 폴더 기록뿐이다.
it(
  "collects the folder of a run whose server was killed, at the next start",
  needs("posix-tree-cleanup"),
  async () => {
    const { root, home, records } = await connection();
    const lifelines = await acquireLifelines(folders);
    const program = "run-folders-program";
    const held = lifelineHolder(lifelines, program, 'console.log("{}");');
    folders.own(held.end, program);
    const module = (name: string) =>
      JSON.stringify(new URL(name, import.meta.url).href);
    const serverFile = path.join(root, "server.mjs");
    writeFileSync(
      serverFile,
      `import { prepareSupervisor, realClock } from ${JSON.stringify(import.meta.resolve("@babojubot/process"))};
       import { makeFolder } from ${module("./owned-folder.ts")};
       import { startProcess } from ${module("./start-process.ts")};
       const supervisor = await prepareSupervisor({ clock: realClock });
       if (!supervisor.ok) throw supervisor;
       const home = ${JSON.stringify(home)};
       const folder = makeFolder({ home, parent: ${JSON.stringify(root)}, name: "babojubot-attempt", container: false, clock: realClock });
       startProcess({
         clock: realClock,
         record: { home, folders: [folder] },
         command: [process.execPath, "-e", ${JSON.stringify(`${held.code} setInterval(() => {}, 1000);`)}],
         args: [],
         cwd: folder.path,
         env: { PATH: process.env.PATH },
         onFrame: async () => console.log("ready " + folder.path),
       });`
    );
    const server = folders.ownChild(() =>
      spawn(process.execPath, [serverFile], {
        stdio: ["ignore", "pipe", "inherit"],
        env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
      })
    );
    const lines = new OutputLines(server);
    await folders.wait(
      folders.observe(lines, "line", { until: lineMatching(/^ready /) }),
      "RUN_FOLDERS_SERVER_READY",
      { unless: folders.observe(lines, "end"), cap: stageTierMs.boot }
    );
    lines.close();
    await lifelines.connected(program);
    const kept = readdirSync(records);
    expect(kept).toHaveLength(2);
    const folderRecord = only(
      kept.filter((name) => name.endsWith(".folder")),
      "the folder's record"
    );
    const run = only(
      kept.filter((name) => name.endsWith(".json")),
      "the run's record"
    );
    expect(
      JSON.parse(readFileSync(path.join(records, run), "utf8"))
    ).toMatchObject({ folders: [path.basename(folderRecord, ".folder")] });
    const { path: made } = z
      .object({ path: z.string() })
      .parse(
        JSON.parse(readFileSync(path.join(records, folderRecord), "utf8"))
      );

    server.kill("SIGKILL");
    await folders.step(
      "RUN_FOLDERS_RECOVER",
      () => recoverProviderProcesses(root, realClock),
      { cap: recoveryMs }
    );
    await lifelines.closed(program);
    expect(readdirSync(records)).toEqual([folderRecord]);
    expect(entryState(made)).toBe("present");
    await collecting(root, "unchecked");
    expect(readdirSync(records)).toEqual([]);
    expect(entryState(made)).toBe("absent");
  }
);
