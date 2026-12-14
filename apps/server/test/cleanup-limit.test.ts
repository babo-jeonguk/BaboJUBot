import { embeddedReleaseMs } from "@babojubot/db/testing";
import { folderRemoveMs } from "@babojubot/process/test-cleanup";
import { cleanupLimitMs, stageTierMs } from "@babojubot/process/test-support";
import { expect, it } from "vitest";
import { serverStopMs } from "./support.ts";

// 티어 모듈은 서버·DB 상수를 가져올 수 없어 정리 상한을 숫자로 적는다. 그 하한은 저장소에서 아는 가장 긴 정리 길 하나다.
it("leaves the cleanup limit room for a boot acquisition, a server stop, an embedded Postgres release and a folder removal", () => {
  expect(
    stageTierMs.boot + serverStopMs + embeddedReleaseMs(false) + folderRemoveMs
  ).toBeLessThanOrEqual(cleanupLimitMs);
});
