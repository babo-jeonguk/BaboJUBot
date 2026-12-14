import type { ResourceOwner } from "@babojubot/process/test-cleanup";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  acquireTestDatabase,
  insertLegacyOrganization,
} from "@babojubot/db/testing";
import { expect, it, vi } from "vitest";
import { Workspaces } from "../src/workspace.ts";
import { testFolders } from "@babojubot/process/testing";
import { workspaceFolderMs, workspacePreparationMs } from "./support.ts";

// 조직을 만든 직후의 폴더 준비와 실행 시도 준비가 겹칠 수 있다. 겹쳤다고 표식이 없는 것으로 보면 멀쩡한 실행이 실패한다.
// 첫 준비가 기록을 확인하는 동안 다른 준비가 표식을 쓰고 기록까지 남기는 순간을 만든다.
type OwnedGate = ReturnType<ResourceOwner["gate"]>;
/**
 * 그 시험의 db(`db`)에서 그 조직(`organizationId`)의 기록을 처음 확인하는 호출 하나를 gate에서 붙잡는다.
 * 다른 db·조직의 확인(앞 시험의 늦은 준비 등)은 붙잡지 않는다. 붙잡은 조직은 `heldAt`에 남는다.
 */
type Hold = {
  db: unknown;
  organizationId: string;
  gate: OwnedGate;
  heldAt: string[];
};
const holds = vi.hoisted(() => ({ first: undefined as Hold | undefined }));
vi.mock("@babojubot/db", async (original) => {
  const real = await original<typeof import("@babojubot/db")>();
  return {
    ...real,
    hasWorkspaceIdentity: async (
      ...args: Parameters<typeof real.hasWorkspaceIdentity>
    ) => {
      // 칸은 불린 순간(첫 await를 담은 문장 앞) 모두 읽고 쓴다. 기다림은 잡아 둔 gate만 본다(tests/hoisted-state-at-call).
      const { first } = holds;
      const [db, organizationId] = args;
      const held =
        first?.db === db && first.organizationId === organizationId
          ? first
          : undefined;
      if (held) {
        holds.first = undefined;
        held.heldAt.push(organizationId);
      }
      // 이 호출에는 멈춤 신호가 없어 쓰이지 않는 신호로 기다린다.
      await held?.gate.wait(new AbortController().signal);
      return real.hasWorkspaceIdentity(...args);
    },
  };
});

const owner = testFolders();

// 첫 준비가 기록 확인에 늦게 닿아도 순서는 같다. 두 번째 준비는 첫 준비가 gate에 닿았다는 신호(`arrived`) 뒤에 시작한다.
it("does not mistake a mark just written by another preparation for a missing one", async () => {
  const database = await acquireTestDatabase(owner);
  const root = await owner.within(
    owner.make("identity-race-"),
    workspaceFolderMs,
    "the workspace folder was not made"
  );
  const org = await insertLegacyOrganization(database.db, "겹친 준비");
  const workspaces = new Workspaces(root, database.db);

  const gate = owner.gate();
  const hold: Hold = {
    db: database.db,
    organizationId: org.id,
    gate,
    heldAt: [],
  };
  owner.atClose(() => {
    holds.first = undefined;
  });
  holds.first = hold;
  // 첫 준비는 gate에 붙잡힌 동안 상한 없이 두고, 도착과 gate를 푼 뒤의 끝을 따로 상한 안에서 기다린다.
  const prepare = (what: string) => {
    const preparing = owner.acquire(
      () => workspaces.ensure(org.id),
      "ends by itself",
      what
    );
    return preparing;
  };
  const held = prepare("the held first preparation");
  await gate.arrived(
    workspacePreparationMs,
    "the first preparation was not held",
    held
  );
  await owner.within(
    prepare("the second preparation"),
    workspacePreparationMs,
    "the second preparation while the first is held did not finish"
  );
  gate.open();

  await expect(
    owner.within(
      held,
      workspacePreparationMs,
      "the held first preparation did not finish"
    )
  ).resolves.toBeDefined();
  expect(hold.heldAt).toEqual([org.id]);
  const marker = path.join(
    root,
    "organizations",
    org.id,
    "workspace-identity.json"
  );
  expect(JSON.parse(await readFile(marker, "utf8")).organizationId).toBe(
    org.id
  );
});
