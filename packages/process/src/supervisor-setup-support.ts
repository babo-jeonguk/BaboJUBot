import { prepareSupervisor } from "./supervisor.ts";

export async function prepareSupervisorForTests(): Promise<void> {
  const supervisor = await prepareSupervisor();
  if (!supervisor.ok)
    throw new Error(
      `the supervisor could not be prepared for the tests: ${supervisor.reason}`
    );
}
