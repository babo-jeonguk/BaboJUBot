import { realClock } from "@babojubot/process";
import { present, answered } from "@babojubot/contracts/testing";
import {
  chmod,
  cp,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { hasErrorCode, runSummaryListSchema } from "@babojubot/contracts";
import { insertLegacyOrganization } from "@babojubot/db/testing";
import { expect, it } from "vitest";
import { z } from "zod";
import { idle, scriptedAgents, serverHelpers } from "./scenarios.ts";
import { serveTest } from "./support.ts";
import { removeFolder } from "@babojubot/process/remove-folder";
import { testFolders, needs } from "@babojubot/process/testing";
import { unreadableByMode } from "@babojubot/process/test-support";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 조직의 폴더와 표식, 파일을 준비하기까지. */
    IDENTITY_PREPARE: Record<string, never>;
    /** 표식이나 그 자리의 파일 상태를 읽어 확인하기까지. */
    IDENTITY_READ_CHECK: Record<string, never>;
    /** 조직 폴더의 쓰기 권한을 되돌리기까지. */
    IDENTITY_RESTORE: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

// 조직 폴더는 자기 조직 ID를 안다. 경로 이름만으로는 다른 조직의 폴더를 구별할 수 없기 때문이다.
async function server() {
  const root = await owner.within(
    owner.make("identity-test-"),
    "SERVER_WORKSPACE"
  );
  const agents = scriptedAgents();
  const t = await serveTest(owner, { runtime: agents.runtime, dataDir: root });
  const helpers = serverHelpers(() => t);
  const folder = (id: string) => path.join(root, "organizations", id);
  const marker = (id: string) =>
    path.join(folder(id), "workspace-identity.json");
  const markerText = (id: string) =>
    owner.step("IDENTITY_READ_CHECK", () => readFile(marker(id), "utf8"));
  const claimed = async (id: string) =>
    z
      .object({ organizationId: z.string() })
      .parse(JSON.parse(await markerText(id))).organizationId;
  const latestRun = async (id: string) => {
    return present(
      answered(
        await t.request("GET", `/api/organizations/${id}/runs`),
        200,
        runSummaryListSchema
      )[0],
      "the newest run"
    );
  };
  return {
    agents,
    t,
    ...helpers,
    folder,
    marker,
    markerText,
    claimed,
    latestRun,
  };
}

it("writes the organization's own ID into its folder, outside what agents work in", async () => {
  const { agents, researching, claimed } = await server();
  const org = await researching(agents, "표식 조직");
  expect(await claimed(org.id)).toBe(org.id);
});

it("fails the run with the reason when another organization's folder sits in its place, and others go on", async () => {
  const { agents, researching, say, folder, marker, claimed, latestRun, t } =
    await server();
  const one = await researching(agents, "하나");
  const two = await researching(agents, "둘");
  const three = await researching(agents, "셋");
  await owner.step("IDENTITY_PREPARE", async () => {
    await rename(folder(one.id), `${folder(one.id)}-kept`);
    await rename(folder(two.id), folder(one.id));
  });

  await say(one.id, "실행");
  await t.drain();
  const failed = await latestRun(one.id);
  expect(failed.status).toBe("failed");
  expect(failed.error).toBe(
    `조직 폴더의 표식이 이 조직과 다릅니다. 다른 조직의 폴더가 옮겨졌는지 ${marker(one.id)}을 확인해 주세요.`
  );
  expect(await claimed(one.id)).toBe(two.id);

  agents.queue(three.lead.id, idle);
  await say(three.id, "실행");
  await t.drain();
  expect((await latestRun(three.id)).status).toBe("completed");
});

it("does not write the mark again when it disappears from a folder that has been marked", async () => {
  const { agents, researching, say, marker, latestRun, t } = await server();
  const org = await researching(agents, "표식 없어진 조직");
  await owner.step("IDENTITY_PREPARE", () => rm(marker(org.id)));
  await say(org.id, "실행");
  await t.drain();
  const failed = await latestRun(org.id);
  expect(failed.status).toBe("failed");
  expect(failed.error).toBe(
    `조직 폴더에 표식이 없습니다. 이 조직의 폴더가 맞는지 확인하고 ${marker(org.id)}을 복원해 주세요.`
  );
  const missing = await owner.step("IDENTITY_READ_CHECK", () =>
    readFile(marker(org.id)).then(
      () => undefined,
      (error: unknown) => error
    )
  );
  expect(missing).toSatisfy(hasErrorCode("ENOENT"));
});

it("does not mark a folder that already says it belongs to someone else", async () => {
  const { agents, say, folder, marker, claimed, latestRun, t } = await server();
  const org = await owner.step("IDENTITY_PREPARE", async () => {
    const inserted = await insertLegacyOrganization(t.db, "남의 표식");
    await mkdir(folder(inserted.id), { recursive: true });
    await writeFile(
      marker(inserted.id),
      JSON.stringify({ organizationId: "other" })
    );
    return inserted;
  });
  agents.queue(org.lead.id, idle);
  await say(org.id, "실행");
  await t.drain();
  const failed = await latestRun(org.id);
  expect(failed.status).toBe("failed");
  expect(failed.error).toBe(
    `조직 폴더의 표식이 이 조직과 다릅니다. 다른 조직의 폴더가 옮겨졌는지 ${marker(org.id)}을 확인해 주세요.`
  );
  expect(await claimed(org.id)).toBe("other");
});

it.each([
  ["unreadable", "{broken"],
  ["empty", ""],
  ["incomplete", JSON.stringify({ version: 1 })],
])("refuses a folder with an %s mark", async (_name, content) => {
  const { agents, researching, say, marker, markerText, latestRun, t } =
    await server();
  const org = await researching(agents, "깨진 표식");
  agents.queue(org.lead.id, idle);
  await owner.step("IDENTITY_PREPARE", () =>
    writeFile(marker(org.id), content)
  );
  await say(org.id, "실행");
  await t.drain();
  const failed = await latestRun(org.id);
  expect(failed.status).toBe("failed");
  expect(failed.error).toBe(
    `조직 폴더의 표식을 알아볼 수 없습니다. ${marker(org.id)}이 올바른 표식 파일인지 확인하고 복원해 주세요.`
  );
  expect(await markerText(org.id)).toBe(content);
});

it("marks the existing folder of an organization from before the mark, once, keeping its files", async () => {
  const { agents, say, folder, marker, claimed, latestRun, t } = await server();
  const { org, shared } = await owner.step("IDENTITY_PREPARE", async () => {
    const inserted = await insertLegacyOrganization(t.db, "예전 조직");
    const dir = path.join(folder(inserted.id), "shared");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "기존.md"), "기존 파일");
    return { org: inserted, shared: dir };
  });

  agents.queue(org.lead.id, idle);
  await say(org.id, "실행");
  await t.drain();
  expect((await latestRun(org.id)).status).toBe("completed");
  expect(await claimed(org.id)).toBe(org.id);
  const kept = await owner.step("IDENTITY_READ_CHECK", () =>
    readFile(path.join(shared, "기존.md"), "utf8")
  );
  expect(kept).toBe("기존 파일");

  // 표식을 남긴 뒤로는 다시 만들지 않는다.
  await owner.step("IDENTITY_PREPARE", () => rm(marker(org.id)));
  await say(org.id, "다시 실행");
  await t.drain();
  const failed = await latestRun(org.id);
  expect(failed.status).toBe("failed");
  expect(failed.error).toBe(
    `조직 폴더에 표식이 없습니다. 이 조직의 폴더가 맞는지 확인하고 ${marker(org.id)}을 복원해 주세요.`
  );
});

it("repairs a folder that is gone altogether, since nothing can be mistaken", async () => {
  const { agents, researching, say, folder, claimed, latestRun, t } =
    await server();
  const org = await researching(agents, "폴더 없어진 조직");
  await owner.step("IDENTITY_PREPARE", () =>
    removeFolder(folder(org.id), { clock: realClock })
  );
  agents.queue(org.lead.id, idle);
  await say(org.id, "실행");
  await t.drain();
  expect((await latestRun(org.id)).status).toBe("completed");
  expect(await claimed(org.id)).toBe(org.id);
});

it("accepts a folder restored by copying, whose file numbers all changed", async () => {
  const { agents, researching, say, folder, latestRun, t } = await server();
  const org = await researching(agents, "복원 조직");
  const backup = `${folder(org.id)}-backup`;
  await owner.step("IDENTITY_PREPARE", async () => {
    await cp(folder(org.id), backup, { recursive: true });
    await removeFolder(folder(org.id), { clock: realClock });
    await rename(backup, folder(org.id));
  });
  agents.queue(org.lead.id, idle);
  await say(org.id, "실행");
  await t.drain();
  expect((await latestRun(org.id)).status).toBe("completed");
});

// 표식을 읽거나 쓰지 못하는 원인도 어디를 봐야 하는지 알려야 한다. 일반 오류 문구로는 찾을 수 없다.
it("names the mark when the file system stops it being read", async () => {
  const { agents, researching, say, folder, marker, latestRun, t } =
    await server();
  const org = await researching(agents, "읽을 수 없는 표식");
  await owner.step("IDENTITY_PREPARE", async () => {
    await removeFolder(folder(org.id), { clock: realClock });
    await writeFile(folder(org.id), "폴더 자리에 놓인 파일");
  });
  await say(org.id, "실행");
  await t.drain();
  const failed = await latestRun(org.id);
  expect(failed.status).toBe("failed");
  expect(failed.error).toBe(
    `조직 폴더의 표식을 읽을 수 없습니다(ENOTDIR). ${marker(org.id)}의 경로와 권한을 확인해 주세요.`
  );
});

// root는 권한을 넘어 쓰고, Windows는 POSIX 권한 비트로 쓰기를 막지 않는다. CI는 BABOJUBOT_REQUIRE_PERMISSION_DENIAL=1로 필수로 정한다.
it(
  "names the mark when the file system stops it being written",
  needs(unreadableByMode()),
  async () => {
    const { agents, say, folder, marker, latestRun, t } = await server();
    const org = await owner.step("IDENTITY_PREPARE", async () => {
      const inserted = await insertLegacyOrganization(t.db, "쓸 수 없는 표식");
      await mkdir(folder(inserted.id), { recursive: true });
      return inserted;
    });
    // 되돌리기를 바꾸기 전에 맡겨, 서버를 끈 뒤·폴더를 지우기 전에 돈다.
    owner.own(
      (deadline) =>
        deadline.within(chmod(folder(org.id), 0o755), "IDENTITY_RESTORE"),
      "restoring the folder's write permission"
    );
    await owner.step("IDENTITY_PREPARE", () => chmod(folder(org.id), 0o555));
    agents.queue(org.lead.id, idle);
    await say(org.id, "실행");
    await t.drain();
    const failed = await latestRun(org.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(
      `조직 폴더의 표식을 쓸 수 없습니다(EACCES). ${marker(org.id)}의 경로와 권한을 확인해 주세요.`
    );
  }
);
