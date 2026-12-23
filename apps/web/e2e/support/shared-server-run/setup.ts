import { runSuiteSetup } from "@babojubot/process/test-runner-adapter";
import { startSharedServer } from "../../global-setup.ts";
import {
  failedCleanup,
  failOnPurpose,
  recordCleanup,
  writeState,
} from "./state.ts";

// 공용 서버가 뜨면 바깥 시험이 정리를 확인하고 안쪽 시험이 서버에 닿을 수 있게 주소·서버·Postgres·폴더를 적고, 정리가 끝나면 그 결과를 적는다.
// SHARED_SERVER_RUN_FAIL_SETUP이면 준비를 마치기 전에(자원을 얻은 뒤) 실패한다.
export default async function setup() {
  // 상태 파일은 공용 서버가 뜬 뒤에 생기므로 그 전의 실패는 적을 곳이 없다.
  let started = false;
  let intended: unknown;
  let teardown: () => Promise<void>;
  try {
    teardown = await runSuiteSetup(async (owner) => {
      const { url, pid, postgresPid, folder } = await startSharedServer(
        owner,
        0
      );
      writeState({ url, pid, postgresPid, folder, failures: [] });
      started = true;
      if (process.env.SHARED_SERVER_RUN_FAIL_SETUP) {
        intended = failOnPurpose("SETUP_FAILED");
        throw intended;
      }
    });
  } catch (error) {
    // 스위트 준비는 정리가 끝나면 setup의 실패를 그대로, 정리도 실패하면 둘을 묶어 거절한다.
    if (started)
      recordCleanup(
        error === intended ? { ended: true } : failedCleanup(error, intended)
      );
    throw error;
  }
  return async () => {
    try {
      await teardown();
    } catch (error) {
      recordCleanup(failedCleanup(error));
      throw error;
    }
    recordCleanup({ ended: true });
  };
}
