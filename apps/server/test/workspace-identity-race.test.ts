import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  createTestDatabase,
  insertLegacyOrganization,
} from "@babojubot/db/testing";
import { expect, it, vi } from "vitest";
import { Workspaces } from "../src/workspace.ts";
import { heldOrEnded } from "./support.ts";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { testFolders } from "@babojubot/process/testing";

// 조직을 만든 직후의 폴더 준비와 실행 시도 준비가 겹칠 수 있다. 겹쳤다고 표식이 없는 것으로 보면 멀쩡한 실행이 실패한다.
// 첫 준비가 기록을 확인하는 동안 다른 준비가 표식을 쓰고 기록까지 남기는 순간을 만든다.
/**
 * 붙잡을 기록 확인. 그 시험의 db(`db`, 시험이 만든 객체)에서 그 조직(`organizationId`)의 기록을 처음 확인하는 호출 하나를 gate에서
 * 붙잡는다. 다른 db·조직의 확인(앞 시험의 늦은 준비 등)은 붙잡지 않는다(#286). 붙잡은 조직은 `heldAt`에 남는다.
 */
type Hold = {
  db: unknown;
  organizationId: string;
  /** 첫 호출이 gate에 들어서면 풀린다. 두 번째 준비는 이 신호 뒤에 시작해야 경합 순서가 성립한다. */
  arrived: () => void;
  release: () => void;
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
      const gate = held && Promise.withResolvers<void>();
      if (held && gate) {
        holds.first = undefined;
        held.heldAt.push(organizationId);
        held.release = gate.resolve;
        held.arrived();
      }
      await gate?.promise;
      return real.hasWorkspaceIdentity(...args);
    },
  };
});

/**
 * 시험이 얻는 것(DB, 폴더, 그것을 쓰는 준비)의 소유자. 정리 사슬 하나가 첫 동기 단계에서 붙잡을 칸을 비우고 붙잡은 준비를 풀고,
 * 시작한 준비가 모두 끝난 것을 시한 안에서 확인한 뒤에만 DB를 닫고 폴더를 지운다. 끝나지 않은 준비가 있으면 둘 다 남기고 그 실패를
 * 알린다. 준비의 성공·실패는 시험 본문이 기다려 단언하므로 정리는 끝남만 본다.
 */
const owner = testFolders();

/** 준비 하나가 끝나기를 기다리는 상한. 막힌 준비는 이 안에 끝나지 않으면 무엇을 기다렸는지 밝혀 실패한다. */
const preparationMs = 10_000;

// 첫 준비가 기록 확인에 늦게 닿아도 순서는 같다. 두 번째 준비는 첫 준비가 gate에 닿았다는 신호(`arrived`) 뒤에 시작한다.
it("does not mistake a mark just written by another preparation for a missing one", async () => {
  /** 이 DB를 쓰는 준비(시작한 획득). DB 놓기가 그 끝을 다시 받는다. */
  const preparations: Promise<unknown>[] = [];
  // DB와 폴더는 소유자에 등록한 뒤 만든다(닫힌 정리면 만들지 않고 던진다).
  const database = await owner.acquire(
    () => createTestDatabase(),
    // 이 DB를 쓰는 준비들의 끝을 다시 받은 뒤에만 닫는다(DB 닫기는 DB를 지운다). 끝 받기와 닫기는 소유자가 이 놓기에 준 기한 하나를
    // 나눠 쓰고, 끝을 확인하지 못하면 닫지 않고(DB를 남기고) 실패한다(정리 사슬은 준비의 확인이 실패해도 이 놓기를 부른다).
    async (opened, deadline) => {
      await deadline.within(
        Promise.allSettled(preparations),
        "the preparations using the database to end"
      );
      await deadline.within(opened.close(), "the test database to close");
    },
    "the database the preparations use"
  );
  const root = await owner.make("identity-race-");
  const org = await insertLegacyOrganization(database.db, "겹친 준비");
  const workspaces = new Workspaces(root, database.db);

  const hold: Hold = {
    db: database.db,
    organizationId: org.id,
    arrived: () => {},
    release: () => {},
    heldAt: [],
  };
  const arrived = new Promise<void>((resolve) => {
    hold.arrived = resolve;
  });
  // 붙잡을 칸을 비우고 막아 둔 첫 준비를 푸는 일은 거는 순간 정리의 첫 동기 단계에 맡긴다(그 준비는 gate를 풀어야 끝난다. 이미
  // 풀었으면 다시 풀어도 그대로다).
  owner.atClose(() => {
    holds.first = undefined;
    hold.release();
  });
  holds.first = hold;
  // 준비는 소유자에 등록한 뒤 시작한다. 결과는 소유자가 시작할 때부터 받으므로 gate에 닿기 전에 거절돼도 처리되지 않은 거절로 새지
  // 않고, 아래 대기가 그 실패로 끝난다. 준비를 상한으로 기다리는 곳은 모두 소유자의 `within`이다: 상한이 먼저 끝난 뒤 준비가 실패하면
  // 정리가 그 원인을 알린다. 첫 준비는 gate에 붙잡힌 동안 상한 없이 두고, 도착과 gate를 푼 뒤의 끝을 따로 상한 안에서 기다린다.
  const prepare = (what: string) => {
    const preparing = owner.acquire(
      () => workspaces.ensure(org.id),
      "ends by itself",
      what
    );
    preparations.push(preparing);
    return preparing;
  };
  const held = awaitedLater(prepare("the held first preparation"));
  // gate 도착을 기다리는 동안 첫 준비가 실패하면 그 실패로, gate에 닿지 않고 끝나면 그 사실로 끝난다(시한 실패로 바뀌지 않는다).
  await heldOrEnded(
    arrived,
    held,
    "the first preparation",
    (waited, ms, failure) => owner.within(held, ms, failure, waited)
  );
  await owner.within(
    prepare("the second preparation"),
    preparationMs,
    "the second preparation while the first is held did not finish"
  );
  hold.release();

  await expect(
    owner.within(
      held,
      preparationMs,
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
