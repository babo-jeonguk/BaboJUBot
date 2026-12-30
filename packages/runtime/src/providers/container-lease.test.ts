import { present } from "@babojubot/contracts/testing";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { dockerArgsIn } from "../testing.ts";
import { createLateWork, realClock } from "@babojubot/process";
import { failureOf, sameAs, testFolders } from "@babojubot/process/testing";
import { watchDiagnostics } from "@babojubot/process/test-support";
import { runtimeFakes } from "./fake-programs-support.ts";
import {
  ContainerLeaseFailure,
  reserveContainer,
  type ContainerSettings,
} from "./container.ts";
import { neverAborted } from "@babojubot/process/test-cleanup";
import { attachedRelayHub } from "./test-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 임대 시험의 폴더가 만들어지기까지. */
    CONTAINER_LEASE_FOLDER: Record<string, never>;
    /** 임대 시험이 가짜 docker의 기록을 읽고 쓰는 단계. */
    CONTAINER_LEASE_IO: Record<string, never>;
    /** 임대 시험이 컨테이너의 끝(지우기와 확인)을 기다리는 단계. */
    CONTAINER_LEASE_END: Record<string, never>;
  }
}

const folders = testFolders({ tier: "process" });
const fake = runtimeFakes(folders);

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
    docker: [...fake("fake-docker.mjs"), root, "{}"],
    image: "babojubot-runner",
    owner: "owner-test",
    relay: attachedRelayHub(folders),
    lateWork: createLateWork({ clock: realClock }),
  };
  const calls = () =>
    folders.step("CONTAINER_LEASE_IO", async () =>
      dockerArgsIn(await readFile(path.join(root, "calls.jsonl"), "utf8"))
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
  const lease = reserveContainer(settings, realClock);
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
  const lease = reserveContainer(settings, realClock);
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

it("removes a launched container once when several callers end it, and gives them the same promise", async () => {
  const { settings, calls } = await fakeEngine();
  const lease = reserveContainer(settings, realClock);
  const creation = folders.gate();
  lease.launch(
    () => "creating",
    () => creation.wait(neverAborted)
  );
  const first: { end?: Promise<unknown> } = {};
  const removal = folders.acquire(
    () => (first.end = lease.end()),
    "ends by itself",
    "a launched container's end"
  );
  expect(lease.end()).toBe(first.end);
  creation.open();
  await folders.within(removal, "CONTAINER_LEASE_END");
  expect(await calls()).toEqual([
    ["rm", "-f", lease.name],
    ["container", "inspect", lease.name],
  ]);
});

it("removes the container when its creation command throws, since it may have been made", async () => {
  const { settings, calls } = await fakeEngine();
  const lease = reserveContainer(settings, realClock);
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
  watchDiagnostics(folders, "warn");
  const { settings } = await fakeEngine({ "rm-fails": "" });
  const lease = reserveContainer(settings, realClock);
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
    const lease = reserveContainer(settings, realClock);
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

it("fails the end with CREATION_UNCONFIRMED when it is asked while the container is being made and the creation close is rejected", async () => {
  const { settings, calls } = await fakeEngine();
  const lease = reserveContainer(settings, realClock);
  const unconfirmed = new Error("the docker client was not confirmed stopped");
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
    () => Promise.reject(unconfirmed)
  );
  const failure = await folders.rejection(
    present(asked, "the end asked while the container was being made"),
    "CONTAINER_LEASE_END"
  );
  expect(failure).toEqual(
    failureOf(ContainerLeaseFailure, {
      detail: { code: "CREATION_UNCONFIRMED", container: lease.name },
      cause: sameAs(unconfirmed),
    })
  );
  expect(await calls()).toEqual([]);
});
