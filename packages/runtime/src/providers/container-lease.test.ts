import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  failureOf,
  ownedSpy,
  sameAs,
  testFolders,
} from "@babojubot/process/testing";
import {
  ContainerLeaseFailure,
  reserveContainer,
  runDocker,
  type ContainerSettings,
} from "./container.ts";
import { awaitedLater, neverAborted } from "@babojubot/process/test-cleanup";
import { attachedRelayHub } from "./test-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 임대 시험의 폴더가 만들어지기까지. */
    CONTAINER_LEASE_FOLDER: Record<string, never>;
    /** 임대 시험이 가짜 docker의 기록을 읽고 쓰는 단계. */
    CONTAINER_LEASE_IO: Record<string, never>;
    /** 임대 시험이 docker 명령 하나의 끝을 기다리는 단계. */
    CONTAINER_LEASE_DOCKER: Record<string, never>;
    /** 임대 시험이 컨테이너의 끝(지우기와 확인)을 기다리는 단계. */
    CONTAINER_LEASE_END: Record<string, never>;
  }
}

const folders = testFolders({ tier: "process" });
const fakeDocker = path.resolve("test-fixtures", "fake-docker.mjs");

/** 가짜 docker는 부른 명령을 모두 기록한다. `rm-fails`가 있으면 지우기가 실패하고 컨테이너가 남는다. */
async function fakeEngine(files: Record<string, string> = {}) {
  const root = await folders.within(
    folders.make("babojubot-lease-"),
    "CONTAINER_LEASE_FOLDER"
  );
  await folders.step("CONTAINER_LEASE_IO", async () => {
    await writeFile(path.join(root, "calls.jsonl"), "");
    for (const [name, content] of Object.entries(files))
      await writeFile(path.join(root, name), content);
  });
  const settings: ContainerSettings = {
    docker: [process.execPath, fakeDocker, root, "{}"],
    image: "babojubot-runner",
    owner: "owner-test",
    relay: attachedRelayHub(folders),
  };
  const calls = () =>
    folders.step("CONTAINER_LEASE_IO", async () =>
      (await readFile(path.join(root, "calls.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => (JSON.parse(line) as { args: string[] }).args)
    );
  return { settings, calls };
}

/** 가짜 docker의 지우기와 확인은 곧 끝나므로(실패하는 길도 시도 셋과 쉼 셋) 단계 상한 안에서 기다린다. */
const ending = (end: () => Promise<void>) =>
  folders.acquire(() => end(), "ends by itself", "the container's end");
const ended = (end: () => Promise<void>) =>
  folders.within(ending(end), "CONTAINER_LEASE_END");

it("ends a container that was never launched without a docker command, and refuses to launch it afterwards", async () => {
  const { settings, calls } = await fakeEngine();
  const lease = reserveContainer(settings);
  await ended(() => lease.end());
  const create = vi.fn(() => "created");
  expect(() => lease.launch(create, async () => undefined)).toThrow(
    failureOf(ContainerLeaseFailure, {
      detail: { code: "LEASE_ENDED", container: lease.name },
    })
  );
  expect(create).not.toHaveBeenCalled();
  expect(await calls()).toEqual([]);
});

it("launches a container once", async () => {
  const { settings } = await fakeEngine();
  const lease = reserveContainer(settings);
  expect(
    lease.launch(
      (name) => name,
      async () => undefined
    )
  ).toBe(lease.name);
  const create = vi.fn(() => "again");
  expect(() => lease.launch(create, async () => undefined)).toThrow(
    failureOf(ContainerLeaseFailure, {
      detail: { code: "LEASE_LAUNCHED", container: lease.name },
    })
  );
  expect(create).not.toHaveBeenCalled();
  await ended(() => lease.end());
});

it("removes a launched container only after its creation command has closed, once for every caller", async () => {
  const { settings, calls } = await fakeEngine();
  const lease = reserveContainer(settings);
  const creation = folders.gate();
  lease.launch(
    () => "creating",
    () => creation.wait(neverAborted)
  );
  const removal = awaitedLater(
    folders.acquire(
      () => lease.end(),
      "ends by itself",
      "a launched container's end"
    )
  );
  expect(lease.end()).toBe(removal);
  // 다른 docker 명령 하나가 끝날 때까지도 지우기는 시작하지 않는다.
  await folders.within(
    folders.acquire(
      () => runDocker(settings, ["info"]),
      "ends by itself",
      "a docker command"
    ),
    "CONTAINER_LEASE_DOCKER"
  );
  expect(await calls()).toEqual([["info"]]);
  creation.open();
  await folders.within(removal, "CONTAINER_LEASE_END");
  expect(await calls()).toEqual([
    ["info"],
    ["rm", "-f", lease.name],
    ["container", "inspect", lease.name],
  ]);
});

it("removes the container when its creation command throws, since it may have been made", async () => {
  const { settings, calls } = await fakeEngine();
  const lease = reserveContainer(settings);
  const refused = new Error("the docker client did not start");
  expect(() =>
    lease.launch(
      () => {
        throw refused;
      },
      async () => undefined
    )
  ).toThrow(sameAs(refused));
  await ended(() => lease.end());
  expect(await calls()).toEqual([
    ["rm", "-f", lease.name],
    ["container", "inspect", lease.name],
  ]);
});

it("fails with the container's name when its removal is not confirmed, and gives every caller that failure", async () => {
  const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
  warned.mockImplementation(() => {});
  const { settings } = await fakeEngine({ "rm-fails": "" });
  const lease = reserveContainer(settings);
  lease.launch(
    () => "created",
    async () => undefined
  );
  const failure = await folders.rejection(
    ending(() => lease.end()),
    "CONTAINER_LEASE_END"
  );
  expect(failure).toEqual(
    failureOf(ContainerLeaseFailure, {
      detail: { code: "REMOVE_UNCONFIRMED", container: lease.name },
    })
  );
  await expect(lease.end()).rejects.toBe(failure);
});

// 닫힘 확인이 약속을 주기 전에 던져도 거절과 같은 길로 간다: 그렇지 않으면 끝이 닫힘을 영영 기다린다.
it.each([
  ["rejects", (cause: Error) => () => Promise.reject(cause)],
  [
    "throws before giving its promise",
    (cause: Error) => (): Promise<void> => {
      throw cause;
    },
  ],
])(
  "does not remove a container whose creation close check %s, and fails with that cause",
  async (_, closedBy) => {
    const { settings, calls } = await fakeEngine();
    const lease = reserveContainer(settings);
    const unconfirmed = new Error(
      "the docker client was not confirmed stopped"
    );
    lease.launch(() => "created", closedBy(unconfirmed));
    const failure = await folders.rejection(
      ending(() => lease.end()),
      "CONTAINER_LEASE_END"
    );
    expect(failure).toEqual(
      failureOf(ContainerLeaseFailure, {
        detail: { code: "CREATION_UNCONFIRMED", container: lease.name },
        cause: sameAs(unconfirmed),
      })
    );
    expect(await calls()).toEqual([]);
  }
);

it("waits for the creation command's close when its end is asked while it is being made", async () => {
  const { settings, calls } = await fakeEngine();
  const lease = reserveContainer(settings);
  const creation = folders.gate();
  const endAsked = () =>
    folders.acquire(
      () => lease.end(),
      "ends by itself",
      "an end asked while the container is being made"
    );
  let asked: ReturnType<typeof endAsked> | undefined;
  lease.launch(
    () => {
      asked = endAsked();
      return "creating";
    },
    () => creation.wait(neverAborted)
  );
  expect(await calls()).toEqual([]);
  creation.open();
  await folders.within(asked!, "CONTAINER_LEASE_END");
  expect(await calls()).toEqual([
    ["rm", "-f", lease.name],
    ["container", "inspect", lease.name],
  ]);
});
