import { present } from "@babojubot/contracts/testing";
import { runSuiteSetup } from "@babojubot/process/test-runner-adapter";
import { startSharedServer } from "../../global-setup.ts";
import {
  failedCleanup,
  failOnPurpose,
  recordCleanup,
  writeState,
} from "./state.ts";
import type { SharedServerAfter } from "./state-shape.ts";
import { openClusterUse } from "@babojubot/db/cluster-use";

// 공용 서버가 뜨면 안쪽 시험이 서버에 닿을 주소와 바깥 시험이 볼 폴더를 적고, 정리가 끝나면 그 결과와 그때 본 서버의 끝과 Postgres가 폴더를 놓았는지를 적는다.
// SHARED_SERVER_RUN_FAIL_SETUP이면 준비를 마치기 전에(자원을 얻은 뒤) 실패한다.
export default async function setup() {
  // 상태 파일은 공용 서버가 뜬 뒤에 생기므로 그 전의 실패는 적을 곳이 없다.
  let lookAfter: (() => SharedServerAfter) | undefined;
  let intended: unknown;
  let teardown: () => Promise<void>;
  try {
    teardown = await runSuiteSetup(async (owner) => {
      const { url, folder, dataDir, child } = await startSharedServer(owner, 0);
      // 정리의 판정과 따로 보려고 소유자에 맡기지 않는다. 정리 뒤에 한 번 보고 닫는다.
      const postgres = openClusterUse(dataDir);
      writeState({ url, folder, failures: [] });
      lookAfter = () => {
        const seen = postgres.look().state;
        postgres.close();
        return { serverExit: child.exitCode, postgres: seen };
      };
      if (process.env.SHARED_SERVER_RUN_FAIL_SETUP) {
        intended = failOnPurpose("SETUP_FAILED");
        throw intended;
      }
    });
  } catch (error) {
    // 스위트 준비는 정리가 끝나면 setup의 실패를 그대로, 정리도 실패하면 둘을 묶어 거절한다.
    if (lookAfter)
      recordCleanup(
        error === intended ? { ended: true } : failedCleanup(error, intended),
        lookAfter()
      );
    throw error;
  }
  const look = () => present(lookAfter, "what sees the server's end")();
  return async () => {
    try {
      await teardown();
    } catch (error) {
      recordCleanup(failedCleanup(error), look());
      throw error;
    }
    recordCleanup({ ended: true }, look());
  };
}
