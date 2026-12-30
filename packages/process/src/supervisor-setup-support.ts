import { realClock } from "./clock.ts";
import { TestEvidenceFailure } from "@babojubot/contracts/testing";
import { prepareSupervisor } from "./supervisor.ts";

export async function prepareSupervisorForTests(): Promise<void> {
  const supervisor = await prepareSupervisor({ clock: realClock });
  if (!supervisor.ok)
    throw new TestEvidenceFailure({
      code: "SETUP_FAILED",
      what: `the supervisor for the tests (${supervisor.reason})`,
    });
}
