import { healthSchema } from "@babojubot/contracts";
import { tieredTest } from "../owner.ts";
import { answered } from "../replies.ts";
import { failOnPurpose, readState } from "./state.ts";

// 공용 서버를 스스로 띄우고 조직을 만들지 않으므로 빈 서버를 확인하지 않는다.
const test = tieredTest("process");

// setup이 적은 공용 서버(setup.ts)에 닿는지 본다. SHARED_SERVER_RUN_FAIL_BODY면 본문이 실패한다.
test("reaches the shared server", async ({ request }) => {
  const { url } = readState();
  await answered(request.get(`${url}/api/health`), 200, healthSchema);
  if (process.env.SHARED_SERVER_RUN_FAIL_BODY)
    throw failOnPurpose("BODY_FAILED");
});
