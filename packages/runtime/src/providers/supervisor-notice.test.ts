import { realClock } from "@babojubot/process";
import { expect, it, vi } from "vitest";
import type { prepareSupervisor, SupervisorProblem } from "@babojubot/process";
import { cleanupList } from "./cleanup-list.ts";
import { prepareRunSupervisor } from "./supervisor-notice.ts";

type Prepared = Awaited<ReturnType<typeof prepareSupervisor>>;
const answers = vi.hoisted(() => [] as unknown[]);
vi.mock("@babojubot/process", async (original) => ({
  ...(await original<typeof import("@babojubot/process")>()),
  prepareSupervisor: async () => answers.shift(),
}));
const unusable = (problem: SupervisorProblem): Prepared => ({
  ok: false,
  reason: "not usable",
  problem,
});

it("tells of a supervisor that cannot be used until it can", async () => {
  answers.push(
    unusable({ code: "NOT_FOUND", file: "/nowhere" }),
    unusable({ code: "TRIAL_THREW", failure: "EACCES" }),
    { ok: true, file: "/built" } satisfies Prepared
  );
  await prepareRunSupervisor(realClock);
  const [told] = cleanupList.notices();
  expect(told).toEqual({
    id: expect.any(String),
    kind: "supervisor",
    problem: "not_built",
  });
  expect(await cleanupList.recheck()).toEqual({ unconfirmed: [] });
  expect(cleanupList.notices()).toEqual([{ ...told, problem: "not_working" }]);
  await cleanupList.recheck();
  expect(cleanupList.notices()).toEqual([]);
});

it("tells nothing of a supervisor that works", async () => {
  answers.push({ ok: true, file: "/built" } satisfies Prepared);
  await prepareRunSupervisor(realClock);
  expect(cleanupList.notices()).toEqual([]);
});
