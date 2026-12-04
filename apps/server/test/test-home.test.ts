import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { organizationDetailSchema } from "@babojubot/contracts";
import {
  acquireTestDatabase,
  testDatabaseStartMs,
} from "@babojubot/db/testing";
import { outerMarginMs } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { expect, it, vi } from "vitest";
import { goal } from "./scenarios.ts";
import {
  acquireServer,
  eventuallyMs,
  serverStartMs,
  within,
  workspaceFolderMs,
} from "./support.ts";

/** 이 파일의 시험 자원(제품 폴더·DB·서버) 소유자. */
const owner = testFolders();

// 이 파일의 제품 폴더(test/product-home.ts)는 저장소 밖 임시 폴더다. 데이터 폴더 없이 뜨는 옛 입구의 서버가 쓴다(#270 PR 5c-2가 지운다).
it("keeps the product folder of this test file outside the repository", async () => {
  const home = process.env.BABOJUBOT_HOME;
  expect(home).toBeDefined();
  const relative = path.relative(
    await realpath(tmpdir()),
    await realpath(home!)
  );
  expect(relative.startsWith("..") || path.isAbsolute(relative)).toBe(false);
});

// 데이터 폴더를 넘기지 않은 서버는 제품 기본 폴더(BABOJUBOT_HOME)를 쓴다. 시험은 그 값을 이 시험 소유자의 폴더로 정해, 다른 시험과
// 제품 폴더를 함께 쓰지 않는다. 폴더는 그 서버의 끝을 확인한 뒤에만 지운다.
it(
  "keeps the organizations of a server started without a data folder in BABOJUBOT_HOME",
  async () => {
    const home = await owner.within(
      owner.make("babojubot-home-"),
      workspaceFolderMs,
      "the product folder was not made"
    );
    // 되돌리기는 바꾸기 전에 맡긴다. 먼저 맡긴 것은 나중에 돌므로 서버를 끈 뒤에 시작 전 값으로 돌린다.
    const previous = process.env.BABOJUBOT_HOME;
    owner.own(async () => {
      vi.stubEnv("BABOJUBOT_HOME", previous);
    }, "restoring BABOJUBOT_HOME");
    vi.stubEnv("BABOJUBOT_HOME", home);
    const database = await acquireTestDatabase(owner);
    const server = await owner.within(
      acquireServer(owner, { db: database.db, dataDir: undefined }),
      serverStartMs,
      "the server did not start"
    );
    const res = await within(
      fetch(`${server.url}/api/organizations`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "임시 폴더 조직", ...goal }),
      }),
      eventuallyMs,
      "creating the organization did not answer"
    );
    const org = organizationDetailSchema.parse(
      await within(res.json(), eventuallyMs, "the answer was not read")
    );
    expect(existsSync(path.join(home, "organizations", org.id))).toBe(true);
  },
  workspaceFolderMs +
    testDatabaseStartMs +
    serverStartMs +
    2 * eventuallyMs +
    outerMarginMs
);
