import type { testFolders } from "@babojubot/process/testing";
import { afterAll, beforeAll, beforeEach, vi } from "vitest";

// 테스트 파일마다 임시 제품 폴더를 쓴다. 데이터 폴더를 넘기지 않은 서버와 자식 서버(main.ts)도 BABOJUBOT_HOME을 따르므로
// 조직 폴더가 저장소(apps/server/.babojubot, 루트 .babojubot)에 쌓이지 않는다. 파일의 hook(beforeAll)도 이 값을 보게 이 파일의
// beforeAll(시험 파일의 hook보다 먼저 돈다)에서 걸고, 시험이 자기 stub을 `vi.unstubAllEnvs()`로 돌려놓으면 이 값도 함께 풀리므로
// 시험마다 다시 건다. 파일이 끝나면 시작 전 값으로 돌려놓고 폴더를 지운다(정리는 나중에 등록한 것부터 돈다).
//
// 이 파일은 시험 준비 파일(setupFiles)이라 시험 파일보다 먼저 돈다. 여기서 바로 불러온 저장소 모듈은 시험 파일의 대역(`vi.mock`)이
// 등록되기 전에 읽혀 그 대역을 받지 못하므로, 폴더의 소유자(@babojubot/process/testing의 testFolders)는 beforeAll 안에서 불러온다
// (packages/process/src/launcher-setup-support.ts와 같다). 소유자의 정리는 파일 하나에 한 번 도는 afterAll이 부른다.

type Owner = ReturnType<typeof testFolders>;
let prepared: { owner: Owner; home: string } | undefined;
let cleanUp: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const { testFolders } = await import("@babojubot/process/testing");
  const owner = testFolders((cleanup) => {
    cleanUp = cleanup;
  });
  const home = await owner.make("babojubot-server-test-");
  prepared = { owner, home };
  vi.stubEnv("BABOJUBOT_HOME", home);
});
beforeEach(() => {
  if (!prepared)
    throw new Error("the product folder of this test file was not prepared");
  vi.stubEnv("BABOJUBOT_HOME", prepared.home);
});

/**
 * 이 제품 폴더를 쓰는 것(데이터 폴더를 넘기지 않은 서버, 자식 서버)의 끝을 맡긴다. 파일이 끝나면 맡긴 끝을 모두 확인한 뒤에만 폴더를
 * 지우고, 하나라도 확인하지 못하면 폴더를 남기고 실패한다(`testFolders`). 맡기는 끝은 여러 번 불러도 같은 결과를 내야 한다(시험의
 * 정리가 먼저 부르고, 여기서 그 결과를 다시 받는다). 시험 파일이 이 파일을 가져와도 setup이 쓴 같은 인스턴스다.
 */
export function ownHome(stop: () => unknown) {
  if (!prepared)
    throw new Error("the product folder of this test file was not prepared");
  prepared.owner.own(async () => {
    await stop();
  }, "a user of the product folder");
}

afterAll(async () => {
  // beforeAll이 소유자를 만들기 전에 실패했으면 얻은 것이 없다(그 실패는 이미 이 파일의 실패로 드러났다).
  if (cleanUp) await cleanUp();
});
afterAll(() => {
  vi.unstubAllEnvs();
});
