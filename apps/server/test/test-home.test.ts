import { answered } from "@babojubot/contracts/testing";
import path from "node:path";
import { organizationDetailSchema } from "@babojubot/contracts";
import { acquireTestDatabase } from "@babojubot/db/testing";
import { entryState } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { expect, it, vi } from "vitest";
import { goal } from "./scenarios.ts";
import { acquireServer, serverCalls } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 서버의 제품 기본 폴더(BABOJUBOT_HOME)를 만들기까지. */
    TEST_HOME_FOLDER: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

// 데이터 폴더를 넘기지 않은 서버는 제품 기본 폴더(BABOJUBOT_HOME)를 쓴다. 시험은 그 값을 이 시험 소유자의 폴더로 정해, 다른 시험과
// 제품 폴더를 함께 쓰지 않는다.
it("keeps the organizations of a server started without a data folder in BABOJUBOT_HOME", async () => {
  const home = await owner.within(
    owner.make("babojubot-home-"),
    "TEST_HOME_FOLDER"
  );
  const previous = process.env.BABOJUBOT_HOME;
  // 되돌리기를 바꾸기 전에 맡겨, 서버를 끈 뒤에 시작 전 값으로 돌린다.
  owner.restore(() => {
    vi.stubEnv("BABOJUBOT_HOME", previous);
  }, "restoring BABOJUBOT_HOME");
  vi.stubEnv("BABOJUBOT_HOME", home);
  const database = await acquireTestDatabase(owner);
  const server = await owner.within(
    acquireServer(owner, { db: database.db, dataDir: undefined }),
    "SERVER_START"
  );
  const org = answered(
    await serverCalls(owner, () => server.url).request(
      "POST",
      "/api/organizations",
      { name: "임시 폴더 조직", ...goal }
    ),
    201,
    organizationDetailSchema
  );
  expect(entryState(path.join(home, "organizations", org.id))).toBe("present");
});
